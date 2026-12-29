//! Last-known peer snapshots: a failed or partial poll is never a deletion.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

fn is_settled(thread: &Value) -> bool {
    thread.get("settled").and_then(Value::as_bool) == Some(true)
        || thread.get("settledAt").is_some_and(|v| !v.is_null())
        || thread.get("settled_at").is_some_and(|v| !v.is_null())
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct Peer {
    pub environment_id: String,
    pub label: String,
    pub online: bool,
    pub threads: Option<Vec<Value>>,
    /// Safe scheduled-task summaries (`None` when the peer could not be listed).
    #[serde(default)]
    pub scheduled_tasks: Option<Vec<Value>>,
}
#[derive(Default)]
pub struct Cache {
    peers: BTreeMap<String, Peer>,
    pub local: Option<Value>,
    /// Local threads that may own an aircraft: active in the last poll, or still landing.
    pub seen: HashSet<String>,
    /// Threads whose aircraft was landing when this poll began.
    pub landing: HashSet<String>,
}
impl Cache {
    pub fn knows(&self, environment: &str) -> bool {
        self.peers.contains_key(environment)
    }
    pub fn merge(&mut self, updates: Vec<Peer>) -> Vec<Peer> {
        for peer in self.peers.values_mut() { peer.online = false; }
        for mut update in updates {
            let previous_peer = self.peers.get(&update.environment_id);
            let fresh_threads = update.threads.is_some();
            if !fresh_threads {
                update.online = false;
                update.threads = previous_peer.and_then(|p| p.threads.clone());
            }
            // A failed task listing keeps the last known jobs; a successful one is authoritative.
            if update.scheduled_tasks.is_none() {
                update.scheduled_tasks = previous_peer.and_then(|p| p.scheduled_tasks.clone());
            }
            if fresh_threads {
                if let (Some(previous), Some(current)) = (
                    previous_peer.and_then(|p| p.threads.as_ref()),
                    update.threads.as_mut(),
                ) {
                    let mut seen: HashSet<String> = current
                        .iter()
                        .filter_map(|t| t.get("threadId").and_then(Value::as_str).map(str::to_owned))
                        .collect();
                    for old in previous {
                        // Settled threads already triggered departure on the poll that settled them;
                        // drop them once they age out of the latest settled page so memory stays bounded.
                        if is_settled(old) {
                            continue;
                        }
                        match old.get("threadId").and_then(Value::as_str) {
                            Some(id) => {
                                if seen.insert(id.to_owned()) {
                                    current.push(old.clone());
                                }
                            }
                            None => {
                                if !current.iter().any(|new| new.get("threadId") == old.get("threadId")) {
                                    current.push(old.clone());
                                }
                            }
                        }
                    }
                }
            }
            self.peers.insert(update.environment_id.clone(), update);
        }
        self.known()
    }
    /// Every peer as last reported.
    pub fn known(&self) -> Vec<Peer> {
        self.peers.values().cloned().collect()
    }
}
pub fn key(environment: &str, thread: &str) -> String {
    serde_json::to_string(&(environment, thread)).expect("strings serialize")
}
pub fn owner(key: &str) -> Option<(String, String)> {
    if !key.starts_with('[') || !key.ends_with(']') {
        return None;
    }
    serde_json::from_str(key).ok()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_job_listing_keeps_jobs_and_authoritative_empty_removes_them() {
        let mut cache = Cache::default();
        let peer = |jobs| Peer { environment_id: "anon-device".into(), label: "Anon".into(),
            online: true, threads: Some(vec![]), scheduled_tasks: jobs };
        cache.merge(vec![peer(Some(vec![serde_json::json!({"scheduledTaskId":"anon-job"})]))]);
        let failed = cache.merge(vec![peer(None)]);
        assert_eq!(failed[0].scheduled_tasks.as_ref().unwrap().len(), 1);
        let empty = cache.merge(vec![peer(Some(vec![]))]);
        assert!(empty[0].scheduled_tasks.as_ref().unwrap().is_empty());
    }

    #[test]
    fn partial_peer_polls_preserve_last_known_threads_and_identity() {
        let mut cache = Cache::default();
        let peer = |online, threads| Peer { environment_id: "mac".into(), label: "Mac".into(), online, threads, scheduled_tasks: None };
        cache.merge(vec![peer(true, Some(vec![serde_json::json!({"threadId":"one"})]))]);
        let failed = cache.merge(vec![peer(false, None)]);
        assert_eq!(failed[0].threads.as_ref().unwrap().len(), 1);
        assert!(!failed[0].online);
        let recovered = cache.merge(vec![peer(true, Some(vec![]))]);
        assert_eq!(recovered[0].threads.as_ref().unwrap().len(), 1, "absence is not authoritative deletion");
        assert_ne!(key("mac", "one"), key("pc", "one"));
        assert_eq!(owner(&key("mac", "one")), Some(("mac".into(), "one".into())));
        assert_eq!(owner("plain-local-thread-id"), None);
    }

    #[test]
    fn settled_threads_are_not_retained_indefinitely_after_leaving_poll_window() {
        let mut cache = Cache::default();
        let peer = |threads| Peer {
            environment_id: "mac".into(),
            label: "Mac".into(),
            online: true,
            threads: Some(threads),
            scheduled_tasks: None,
        };
        let first = cache.merge(vec![peer(vec![
            serde_json::json!({"threadId": "open"}),
            serde_json::json!({"threadId": "done-bool", "settled": true}),
            serde_json::json!({"threadId": "done-ts", "settledAt": "2026-12-29T10:00:00Z"}),
        ])]);
        assert_eq!(first[0].threads.as_ref().unwrap().len(), 3);

        // Next fresh poll omits them (e.g. aged off the 50-item settled page):
        // unsettled thread is preserved, already-settled threads are pruned.
        let next = cache.merge(vec![peer(vec![])]);
        let ids: Vec<&str> = next[0]
            .threads
            .as_ref()
            .unwrap()
            .iter()
            .filter_map(|t| t["threadId"].as_str())
            .collect();
        assert_eq!(ids, vec!["open"]);
    }
}
