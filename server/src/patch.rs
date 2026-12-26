//! Patch frames: after one full snapshot, a client receives only what changed.
//!
//! Every subscriber shares one baseline, the state after the last patch, so each
//! tick is compared and serialised once however many clients listen. Callers hold
//! the world lock across `publish` and `subscribe`, which keeps patches in order
//! and leaves no gap between a client's snapshot and its first patch.
use std::collections::BTreeMap;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::value::{to_raw_value, RawValue};
use tokio::sync::broadcast;

use crate::world::WorldSnapshot;

type Fields<'a> = BTreeMap<&'a str, &'a RawValue>;

#[derive(Default)]
struct Baseline {
    sim_time: f64,
    /// JSON of everything except aircraft and `sim_time`.
    rest: Box<RawValue>,
    /// JSON of each aircraft, in display order.
    aircraft: Vec<(u64, Box<RawValue>)>,
}

#[derive(Serialize)]
struct Snapshot<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    snapshot: Full<'a>,
}

#[derive(Serialize)]
struct Full<'a> {
    sim_time: f64,
    aircraft: Vec<&'a RawValue>,
    #[serde(flatten)]
    rest: Fields<'a>,
}

#[derive(Serialize)]
struct Patch<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    sim_time: f64,
    /// Changed fields other than `aircraft`.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    world: Fields<'a>,
    /// Changed fields of each changed aircraft; a new aircraft carries them all.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    aircraft: Vec<AircraftPatch<'a>>,
    /// Every aircraft id in order, sent only when that list changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    order: Option<Vec<u64>>,
}

#[derive(Serialize)]
struct AircraftPatch<'a> {
    id: u64,
    #[serde(skip_serializing_if = "Fields::is_empty")]
    set: Fields<'a>,
    /// Fields that are now absent, as opposed to set to null.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unset: Vec<&'a str>,
}

fn raw(value: &impl Serialize) -> Box<RawValue> {
    to_raw_value(value).expect("snapshots always serialize")
}

fn fields(object: &RawValue) -> Fields<'_> {
    serde_json::from_str(object.get()).expect("snapshot parts are objects with plain keys")
}

/// Fields of `new` that `old` lacks or holds with a different value.
fn changed<'a>(old: &Fields<'_>, new: &Fields<'a>) -> Fields<'a> {
    new.iter()
        .filter(|(key, value)| old.get(*key).map(|v| v.get()) != Some(value.get()))
        .map(|(key, value)| (*key, *value))
        .collect()
}

impl Baseline {
    fn capture(world: WorldSnapshot<'_>) -> Self {
        // Without the clock, an unchanged world is byte-for-byte the same.
        let rest = WorldSnapshot { sim_time: 0.0, aircraft: &[], ..world };
        Self {
            sim_time: world.sim_time,
            rest: raw(&rest),
            aircraft: world.aircraft.iter().map(|a| (a.id, raw(a))).collect(),
        }
    }

    fn rest(&self) -> Fields<'_> {
        let mut rest = fields(&self.rest);
        rest.retain(|key, _| !matches!(*key, "sim_time" | "aircraft"));
        rest
    }

    fn snapshot(&self) -> String {
        let snapshot = Full {
            sim_time: self.sim_time,
            aircraft: self.aircraft.iter().map(|(_, json)| &**json).collect(),
            rest: self.rest(),
        };
        serde_json::to_string(&Snapshot { kind: "snapshot", snapshot }).expect("snapshots always serialize")
    }

    /// The patch that turns `self` into `next`.
    fn patch_to(&self, next: &Self) -> String {
        let same_rest = self.rest.get() == next.rest.get();
        let known: BTreeMap<u64, &RawValue> = self.aircraft.iter().map(|(id, json)| (*id, &**json)).collect();
        let aircraft = next
            .aircraft
            .iter()
            .filter_map(|(id, json)| {
                let old = known.get(id).copied();
                if old.is_some_and(|old| old.get() == json.get()) {
                    return None;
                }
                let old = old.map(fields).unwrap_or_default();
                let new = fields(json);
                let unset = old.keys().copied().filter(|key| !new.contains_key(key)).collect();
                Some(AircraftPatch { id: *id, set: changed(&old, &new), unset })
            })
            .collect();
        let ids = |b: &Self| b.aircraft.iter().map(|(id, _)| *id).collect::<Vec<_>>();
        let order = Some(ids(next)).filter(|order| *order != ids(self));
        let world = if same_rest { Fields::new() } else { changed(&self.rest(), &next.rest()) };
        serde_json::to_string(&Patch { kind: "patch", sim_time: next.sim_time, world, aircraft, order })
            .expect("patches always serialize")
    }
}

pub struct PatchFeed {
    baseline: Mutex<Baseline>,
    frames: broadcast::Sender<String>,
}

impl PatchFeed {
    pub fn new(capacity: usize) -> Self {
        Self { baseline: Mutex::default(), frames: broadcast::channel(capacity).0 }
    }

    /// Send what changed since the last patch. Free when nobody listens.
    pub fn publish(&self, world: WorldSnapshot<'_>) {
        if self.frames.receiver_count() == 0 {
            return;
        }
        let mut baseline = self.baseline.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = Baseline::capture(world);
        // Fails only if the last client just left.
        let _ = self.frames.send(baseline.patch_to(&next));
        *baseline = next;
    }

    /// A full snapshot frame and the patches that follow it.
    pub fn subscribe(&self, world: WorldSnapshot<'_>) -> (String, broadcast::Receiver<String>) {
        let mut baseline = self.baseline.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.frames.receiver_count() == 0 {
            *baseline = Baseline::capture(world); // not kept up to date without listeners
        }
        (baseline.snapshot(), self.frames.subscribe())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::{Aircraft, Kind, World};
    use serde_json::Value;

    /// The client's merge rule (`web/world-patch.js`), for checking round trips.
    fn apply(state: &mut Value, frame: &str) {
        let frame: Value = serde_json::from_str(frame).unwrap();
        if frame["type"] == "snapshot" {
            *state = frame["snapshot"].clone();
            return;
        }
        assert_eq!(frame["type"], "patch");
        state["sim_time"] = frame["sim_time"].clone();
        for (key, value) in frame["world"].as_object().into_iter().flatten() {
            state[key] = value.clone();
        }
        let list = state["aircraft"].as_array_mut().unwrap();
        for change in frame["aircraft"].as_array().into_iter().flatten() {
            let at = list.iter().position(|a| a["id"] == change["id"]).unwrap_or_else(|| {
                list.push(serde_json::json!({}));
                list.len() - 1
            });
            let target = list[at].as_object_mut().unwrap();
            target.extend(change["set"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.clone())));
            for key in change["unset"].as_array().into_iter().flatten() {
                target.remove(key.as_str().unwrap());
            }
        }
        if let Some(order) = frame["order"].as_array() {
            *list = order.iter().map(|id| list.iter().find(|a| a["id"] == *id).unwrap().clone()).collect();
        }
    }

    fn full(world: &World) -> Value {
        serde_json::from_str(&serde_json::to_string(&world.snapshot()).unwrap()).unwrap()
    }

    /// Mutations a poll can make between ticks: add, remove, reorder, and fields
    /// that become null, become absent and come back.
    fn disturb(world: &mut World, tick: usize) {
        match tick {
            40 => world.add(Aircraft::new("NEW1", Kind::Agent)),
            80 => world.aircraft.reverse(),
            120 => world.remove_by_callsign("NEW1"),
            160 => {
                world.aircraft[0].hold_reason = Some("why".into());
                world.aircraft[0].model = None;
                world.aircraft[1].landing_pitch = Some(0.1);
            }
            161 => {
                world.aircraft[0].hold_reason = None;
                world.aircraft[0].model = Some("claude".into());
                world.aircraft[1].landing_pitch = None;
            }
            200 => {
                world.airports[1].online = false;
                world.omitted_threads = 7;
            }
            240 => {
                // Leaves and rejoins within one tick, at the end of the list.
                let moved = world.aircraft.remove(0);
                world.aircraft.push(moved);
            }
            280 => world.aircraft.clear(),
            _ => {}
        }
    }

    #[test]
    fn patches_rebuild_every_full_snapshot() {
        let mut world = World::new();
        crate::seed::seed(&mut world);
        let feed = PatchFeed::new(8);
        let (first, mut frames) = feed.subscribe(world.snapshot());
        let mut state = Value::Null;
        apply(&mut state, &first);
        assert_eq!(state, full(&world));

        let (mut patched, mut whole) = (0, 0);
        for tick in 0..300 {
            disturb(&mut world, tick);
            // A client joining mid-tick gets the shared baseline, not the newer world.
            let late = (tick % 50 == 0).then(|| feed.subscribe(world.snapshot()));
            world.tick(0.05);
            feed.publish(world.snapshot());
            let patch = frames.try_recv().unwrap();
            apply(&mut state, &patch);
            assert_eq!(state, full(&world), "tick {tick}");
            patched += patch.len();
            whole += serde_json::to_string(&world.snapshot()).unwrap().len();
            if let Some((snapshot, mut frames)) = late {
                let mut joined = Value::Null;
                apply(&mut joined, &snapshot);
                apply(&mut joined, &frames.try_recv().unwrap());
                assert_eq!(joined, state, "joined at tick {tick}");
            }
        }
        assert!(patched * 4 < whole, "{patched} of {whole} bytes");
    }

    #[test]
    fn an_idle_world_costs_almost_nothing() {
        let mut world = World::new();
        let feed = PatchFeed::new(8);
        let (_, mut frames) = feed.subscribe(world.snapshot());
        world.tick(0.05);
        feed.publish(world.snapshot());
        let patch: Value = serde_json::from_str(&frames.try_recv().unwrap()).unwrap();
        assert_eq!(patch, serde_json::json!({"type": "patch", "sim_time": world.snapshot().sim_time}));
    }

    #[test]
    fn a_client_after_an_unwatched_gap_starts_from_the_current_world() {
        let mut world = World::new();
        crate::seed::seed(&mut world);
        let feed = PatchFeed::new(8);
        drop(feed.subscribe(world.snapshot()));
        for _ in 0..20 {
            world.tick(0.05);
            feed.publish(world.snapshot());
        }
        let mut state = Value::Null;
        apply(&mut state, &feed.subscribe(world.snapshot()).0);
        assert_eq!(state, full(&world));
    }
}
