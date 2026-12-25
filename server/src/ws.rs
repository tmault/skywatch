use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, Mutex};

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
    /// Broadcast channel of delta frames; the sim ticker publishes here.
    pub deltas: broadcast::Sender<String>,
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

/// Advance the world one step. Returns the delta frame to broadcast, or `None`
/// when no client is connected to receive one.
pub async fn tick(world: &SharedWorld, deltas: &broadcast::Sender<String>, dt: f32) -> Option<String> {
    let mut world = world.lock().await;
    world.tick(dt);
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

pub async fn ws_handler(ws: WebSocketUpgrade, State(state): State<HubState>) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: HubState) {
    let (mut tx, mut rx) = socket.split();
    tracing::info!("ws client connected");

    // First frame: full snapshot of the current world.
    let (first, mut delta_rx) = {
        let world = state.world.lock().await;
        // Subscribe under the lock so no tick falls between the snapshot and the deltas.
        (frame_json("snapshot", world.snapshot()), state.deltas.subscribe())
    };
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
            delta = delta_rx.recv() => {
                match delta {
                    Ok(frame) => {
                        if tx.send(Message::Text(frame)).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(lagged = n, "ws client lagging behind deltas");
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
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
        assert!(tick(&world, &deltas, 0.05).await.is_none());
        assert!((world.lock().await.snapshot().sim_time - 0.05).abs() < 1e-6);

        let _client = deltas.subscribe();
        let frame = tick(&world, &deltas, 0.05).await.unwrap();
        let frame: serde_json::Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(frame["type"], "delta");
        assert_eq!(frame["snapshot"]["aircraft"][0]["callsign"], "SKY1");
        assert!(frame["snapshot"]["airports"].is_array());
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
