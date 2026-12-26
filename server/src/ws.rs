use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio::time::{sleep_until, Instant};

use crate::patch::PatchFeed;
use crate::viewers::Viewers;
use crate::world::{State as AircraftState, World, WorldSnapshot};

/// Shared world state behind an async mutex.
pub type SharedWorld = Arc<Mutex<World>>;

/// Channel that carries client frames to the adapters (future task).
pub type AdapterTx = mpsc::Sender<ClientFrame>;

/// A client→server frame, parsed and ready for the adapter layer.
#[derive(Debug, Clone)]
pub enum ClientFrame {
    /// Chat message from a pilot/agent.
    Message { aircraft_id: u64, text: String },
    /// ATC approval to leave holding.
    Approve {
        aircraft_id: u64,
        request_id: Option<String>,
    },
    Reject {
        aircraft_id: u64,
        request_id: Option<String>,
    },
}

/// Wire format of client→server frames.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMsg {
    Message {
        aircraft_id: u64,
        #[serde(default)]
        text: String,
    },
    Approve {
        aircraft_id: u64,
        #[serde(default)]
        request_id: Option<String>,
    },
    Reject {
        aircraft_id: u64,
        #[serde(default)]
        request_id: Option<String>,
    },
}

/// State shared with all WS connections.
#[derive(Clone)]
pub struct HubState {
    pub world: SharedWorld,
    pub demo: bool,
    /// Full `delta` frames for plain `/ws` clients; the sim ticker publishes here.
    pub deltas: broadcast::Sender<String>,
    /// `patch` frames for `/ws?patch=1` clients.
    pub patches: Arc<PatchFeed>,
    /// Command results from the adapters, for every client.
    pub results: broadcast::Sender<String>,
    /// mpsc channel consumed by the adapter layer (Task 4).
    pub adapter_tx: AdapterTx,
    /// Lets adapters poll less while no browser is connected.
    pub viewers: Arc<Viewers>,
}

#[derive(Serialize)]
struct Frame<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    snapshot: WorldSnapshot<'a>,
}

fn frame_json(kind: &'static str, snapshot: WorldSnapshot<'_>) -> String {
    serde_json::to_string(&Frame { kind, snapshot }).expect("snapshots always serialize")
}

/// Advance the world one step and publish its patch. Returns the full delta frame
/// to broadcast, or `None` when no client is connected to receive one.
pub async fn tick(
    world: &SharedWorld,
    deltas: &broadcast::Sender<String>,
    patches: &PatchFeed,
    dt: f32,
) -> Option<String> {
    let mut world = world.lock().await;
    world.tick(dt);
    patches.publish(world.snapshot());
    (deltas.receiver_count() > 0).then(|| frame_json("delta", world.snapshot()))
}

/// Handle a parsed client frame: log it, apply immediate world effects,
/// forward it to the adapter channel.
async fn handle_frame(state: &HubState, frame: ClientFrame) {
    let aircraft_id = match &frame {
        ClientFrame::Message { aircraft_id, .. }
        | ClientFrame::Approve { aircraft_id, .. }
        | ClientFrame::Reject { aircraft_id, .. } => *aircraft_id,
    };
    if state
        .world
        .lock()
        .await
        .aircraft
        .iter()
        .any(|a| a.id == aircraft_id && a.scheduled_job.is_some())
    {
        return;
    }
    match &frame {
        ClientFrame::Message { aircraft_id, text } => {
            tracing::info!(aircraft_id, "client message");
            let _ = text;
        }
        ClientFrame::Approve { aircraft_id, .. } => {
            tracing::info!(aircraft_id, "client approve");
            // Interactive demo effect: release a holding aircraft immediately.
            let mut world = state.world.lock().await;
            if let Some(a) = world
                .aircraft
                .iter_mut()
                // Scheduled-job Reapers are read-only: approval never touches them.
                .find(|a| {
                    state.demo
                        && a.id == *aircraft_id
                        && a.state == AircraftState::Holding
                        && a.scheduled_job.is_none()
                })
            {
                tracing::info!(aircraft_id, callsign = %a.callsign, "releasing holding aircraft");
                a.release();
            }
        }
        ClientFrame::Reject { .. } => {}
    }
    if state.adapter_tx.send(frame).await.is_err() {
        tracing::warn!("adapter channel closed; frame dropped");
    }
}

#[derive(Deserialize)]
pub struct Options {
    /// `?patch=1`: send changes after the first snapshot instead of full frames.
    patch: Option<String>,
}

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(options): Query<Options>,
    State(state): State<HubState>,
) -> Response {
    let patch = options.patch.as_deref() == Some("1");
    ws.on_upgrade(move |socket| handle_socket(socket, state, patch))
}

/// Patch clients get a full snapshot this often, so a page that has gone wrong for
/// any reason puts itself right.
const RESYNC: Duration = Duration::from_secs(60);

/// The world frames for one client, starting with a full snapshot.
struct Feed {
    patch: bool,
    frames: broadcast::Receiver<String>,
    resync_at: Instant,
    /// A frame was missed, so only a snapshot can come next. Kept here so that
    /// cancelling `next` cannot lose it.
    stale: bool,
}

impl Feed {
    async fn start(state: &HubState, patch: bool) -> (String, Self) {
        let (first, frames) = subscribe(state, patch).await;
        (first, Self { patch, frames, resync_at: Instant::now() + RESYNC, stale: false })
    }

    /// The next frame to send, or `None` once the server is shutting down. Safe to cancel.
    async fn next(&mut self, state: &HubState) -> Option<String> {
        while !self.stale {
            tokio::select! {
                frame = self.frames.recv() => match frame {
                    Ok(frame) => return Some(frame),
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(lagged = n, "ws client lagging behind");
                        // The next full frame catches up, but a patch cannot be skipped.
                        self.stale = self.patch;
                    }
                    Err(broadcast::error::RecvError::Closed) => return None,
                },
                _ = sleep_until(self.resync_at), if self.patch => self.stale = true,
            }
        }
        let snapshot;
        (snapshot, *self) = Self::start(state, self.patch).await;
        Some(snapshot)
    }
}

/// A full snapshot frame and the receiver for every frame after it.
async fn subscribe(state: &HubState, patch: bool) -> (String, broadcast::Receiver<String>) {
    // Subscribe under the lock so no tick falls between the snapshot and the rest.
    let world = state.world.lock().await;
    if patch {
        state.patches.subscribe(world.snapshot())
    } else {
        (frame_json("snapshot", world.snapshot()), state.deltas.subscribe())
    }
}

async fn handle_socket(socket: WebSocket, state: HubState, patch: bool) {
    let (mut tx, mut rx) = socket.split();
    tracing::info!("ws client connected");

    let mut results = state.results.subscribe();
    // First frame: full snapshot of the current world.
    let (first, mut feed) = Feed::start(&state, patch).await;
    let _viewer = state.viewers.join();
    if tx.send(Message::Text(first)).await.is_err() {
        return;
    }

    loop {
        tokio::select! {
            msg = rx.next() => {
                let msg = match msg {
                    Some(Ok(m)) => m,
                    _ => break,
                };
                let text = match msg {
                    Message::Text(t) => t,
                    Message::Close(_) => break,
                    _ => continue,
                };
                match serde_json::from_str::<ClientMsg>(&text) {
                    Ok(ClientMsg::Message { aircraft_id, text }) => {
                        handle_frame(&state, ClientFrame::Message { aircraft_id, text }).await;
                    }
                    Ok(ClientMsg::Approve { aircraft_id, request_id }) => {
                        handle_frame(&state, ClientFrame::Approve { aircraft_id, request_id }).await;
                    }
                    Ok(ClientMsg::Reject { aircraft_id, request_id }) => {
                        handle_frame(&state, ClientFrame::Reject { aircraft_id, request_id }).await;
                    }
                    Err(_) => {
                        tracing::debug!("ignoring unknown client frame");
                    }
                }
            }
            frame = feed.next(&state) => {
                let Some(frame) = frame else { break };
                if tx.send(Message::Text(frame)).await.is_err() {
                    break;
                }
            }
            Ok(result) = results.recv() => {
                if tx.send(Message::Text(result)).await.is_err() {
                    break;
                }
            }
        }
    }
    tracing::info!("ws client disconnected");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::{Aircraft, Kind};

    #[tokio::test]
    async fn ticks_always_simulate_but_only_serialize_for_connected_clients() {
        let world: SharedWorld = Arc::new(Mutex::new(World::new()));
        world.lock().await.add(Aircraft::new("SKY1", Kind::Agent));
        let (deltas, receiver) = broadcast::channel(8);
        drop(receiver);
        let patches = PatchFeed::new(8);
        assert!(tick(&world, &deltas, &patches, 0.05).await.is_none());
        assert!((world.lock().await.snapshot().sim_time - 0.05).abs() < 1e-6);

        let _client = deltas.subscribe();
        let frame = tick(&world, &deltas, &patches, 0.05).await.unwrap();
        let frame: serde_json::Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(frame["type"], "delta");
        assert_eq!(frame["snapshot"]["aircraft"][0]["callsign"], "SKY1");
        assert!(frame["snapshot"]["airports"].is_array());
    }

    fn hub() -> HubState {
        HubState {
            viewers: Arc::default(),
            world: Arc::new(Mutex::new(World::new())),
            demo: false,
            deltas: broadcast::channel(8).0,
            patches: Arc::new(PatchFeed::new(8)),
            results: broadcast::channel(8).0,
            adapter_tx: mpsc::channel(8).0,
        }
    }

    async fn ticks(state: &HubState, count: usize) {
        for _ in 0..count {
            if let Some(frame) = tick(&state.world, &state.deltas, &state.patches, 0.05).await {
                let _ = state.deltas.send(frame);
            }
        }
    }

    fn parse(frame: Option<String>) -> serde_json::Value {
        serde_json::from_str(&frame.unwrap()).unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_misses_patches_starts_over_from_a_snapshot() {
        let state = hub();
        let (_, mut feed) = Feed::start(&state, true).await;
        state.world.lock().await.add(Aircraft::new("SKY1", Kind::Agent));
        ticks(&state, 20).await; // more than the channel holds

        // Interrupted while it waits for the world: the gap must not be forgotten.
        let world = state.world.lock().await;
        assert!(tokio::time::timeout(Duration::from_secs(1), feed.next(&state)).await.is_err());
        drop(world);
        let frame = parse(feed.next(&state).await);
        assert_eq!(frame["type"], "snapshot");
        assert_eq!(frame["snapshot"]["aircraft"][0]["callsign"], "SKY1");
        ticks(&state, 1).await;
        assert_eq!(parse(feed.next(&state).await)["type"], "patch");
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_misses_full_frames_continues_with_the_next() {
        let state = hub();
        let (_, mut feed) = Feed::start(&state, false).await;
        ticks(&state, 20).await;
        assert_eq!(parse(feed.next(&state).await)["type"], "delta");
    }

    #[tokio::test(start_paused = true)]
    async fn patch_clients_get_a_full_snapshot_every_minute() {
        let state = hub();
        let (_, mut feed) = Feed::start(&state, true).await;
        let mut kinds = Vec::new();
        for _ in 0..150 {
            ticks(&state, 1).await;
            kinds.push(parse(feed.next(&state).await)["type"].as_str().unwrap().to_owned());
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        assert_eq!(kinds.iter().filter(|kind| *kind == "snapshot").count(), 2);
        assert_eq!(kinds.last().unwrap(), "patch");
    }

    #[tokio::test]
    async fn scheduled_jobs_ignore_messages_and_approvals_before_forwarding() {
        let mut w = World::new();
        let mut a = Aircraft::new("REAP1", Kind::Drone);
        a.hold("last scheduled run failed");
        a.scheduled_job = Some(crate::world::ScheduledJob::default());
        let id = a.id;
        w.add(a);
        let world = Arc::new(Mutex::new(w));
        let (deltas, _) = broadcast::channel(8);
        let (adapter_tx, mut adapter_rx) = mpsc::channel(8);
        let state = HubState {
            demo: false,
            world: Arc::clone(&world),
            deltas,
            patches: Arc::new(PatchFeed::new(8)),
            results: broadcast::channel(8).0,
            adapter_tx,
            viewers: Arc::default(),
        };
        handle_frame(
            &state,
            ClientFrame::Approve {
                aircraft_id: id,
                request_id: None,
            },
        )
        .await;
        handle_frame(
            &state,
            ClientFrame::Message {
                aircraft_id: id,
                text: "Anon message".into(),
            },
        )
        .await;
        assert!(adapter_rx.try_recv().is_err());
        let w = world.lock().await;
        assert_eq!(w.aircraft[0].state, AircraftState::Holding);
        assert_eq!(
            w.aircraft[0].hold_reason.as_deref(),
            Some("last scheduled run failed")
        );
    }

    #[tokio::test]
    async fn approve_releases_holding_aircraft_and_forwards_frame() {
        let world: SharedWorld = Arc::new(Mutex::new(World::new()));
        let mut a = Aircraft::new("SKY1", Kind::Agent);
        a.hold("awaiting approval");
        let id = a.id;
        world.lock().await.add(a);

        let (deltas, _dr) = broadcast::channel(64);
        let (adapter_tx, mut adapter_rx) = mpsc::channel(64);
        let state = HubState {
            demo: true,
            world: Arc::clone(&world),
            deltas,
            patches: Arc::new(PatchFeed::new(8)),
            results: broadcast::channel(8).0,
            adapter_tx,
            viewers: Arc::default(),
        };

        handle_frame(
            &state,
            ClientFrame::Approve {
                aircraft_id: id,
                request_id: None,
            },
        )
        .await;

        let world = state.world.lock().await;
        let a = world.aircraft.iter().find(|a| a.id == id).unwrap();
        assert!(matches!(a.state, crate::world::State::Takeoff));
        assert!(a.hold_reason.is_none());
        drop(world);

        match adapter_rx.recv().await.unwrap() {
            ClientFrame::Approve { aircraft_id, .. } => assert_eq!(aircraft_id, id),
            other => panic!("unexpected frame: {other:?}"),
        }
    }

    #[tokio::test]
    async fn live_approval_does_not_release_before_backend_acceptance() {
        let world: SharedWorld = Arc::new(Mutex::new(World::new()));
        let mut a = Aircraft::new("SKY1", Kind::Agent);
        a.hold("permission");
        let id = a.id;
        world.lock().await.add(a);
        let (deltas, _) = broadcast::channel(8);
        let (adapter_tx, mut rx) = mpsc::channel(8);
        let state = HubState {
            world: world.clone(),
            demo: false,
            deltas,
            patches: Arc::new(PatchFeed::new(8)),
            results: broadcast::channel(8).0,
            adapter_tx,
            viewers: Arc::default(),
        };
        handle_frame(
            &state,
            ClientFrame::Approve {
                aircraft_id: id,
                request_id: Some("per1".into()),
            },
        )
        .await;
        assert_eq!(world.lock().await.aircraft[0].state, AircraftState::Holding);
        assert!(matches!(rx.recv().await, Some(ClientFrame::Approve { .. })));
    }
    #[tokio::test]
    async fn approve_non_holding_aircraft_is_noop() {
        let world: SharedWorld = Arc::new(Mutex::new(World::new()));
        let mut a = Aircraft::new("SKY2", Kind::Agent);
        a.state = crate::world::State::Cruising;
        let id = a.id;
        world.lock().await.add(a);

        let (deltas, _dr) = broadcast::channel(64);
        let (adapter_tx, _adapter_rx) = mpsc::channel(64);
        let state = HubState {
            demo: true,
            world: Arc::clone(&world),
            deltas,
            patches: Arc::new(PatchFeed::new(8)),
            results: broadcast::channel(8).0,
            adapter_tx,
            viewers: Arc::default(),
        };

        handle_frame(
            &state,
            ClientFrame::Approve {
                aircraft_id: id,
                request_id: None,
            },
        )
        .await;

        let world = state.world.lock().await;
        let a = world.aircraft.iter().find(|a| a.id == id).unwrap();
        assert!(matches!(a.state, crate::world::State::Cruising));
    }
}
