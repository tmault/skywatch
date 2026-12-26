//! Scoped MCP client for linked T3 devices. One session and its pooled HTTP
//! connections are reused between polls. Credentials are never logged, and
//! scheduled-task prompts and webhook secrets are dropped before leaving here.
use super::remote::Peer;
use futures_util::{future, stream, StreamExt, TryStreamExt};
use reqwest::{StatusCode, Url};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{sync::Mutex, time::timeout};

const PROTOCOL: &str = "2025-06-18";
/// Requests in flight per device while listing scheduled tasks.
const TASK_CONCURRENCY: usize = 4;
/// Longest time for each half of one device's poll: its threads, then its scheduled
/// tasks. Requests time out on their own, but a device that keeps answering slowly
/// could otherwise hold up the others, and look online on old data, for good.
const DEVICE_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 30 });

#[derive(Debug)]
enum Error {
    /// Refused before any tool ran: an unknown session or expired token.
    Refused(StatusCode),
    Failed(String),
}
type Result<T> = std::result::Result<T, Error>;

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(status) => {
                write!(f, "HTTP {}; re-run scripts/pair_t3.py if the token expired", status.as_u16())
            }
            Self::Failed(reason) => f.write_str(reason),
        }
    }
}
fn failed(reason: impl Into<String>) -> Error {
    Error::Failed(reason.into())
}

/// Where to connect and with what. Re-read on every poll so a re-paired token or
/// a T3 restart on another port takes effect without restarting Skywatch.
#[derive(Clone, PartialEq)]
struct Settings {
    endpoint: Url,
    token: String,
}
impl Settings {
    fn load() -> Result<Self> {
        let endpoint = match std::env::var("SKYWATCH_T3_MCP_URL").ok().filter(|v| !v.is_empty()) {
            Some(url) => url,
            None => {
                #[derive(Deserialize)]
                struct Runtime {
                    origin: String,
                }
                let path = crate::platform::t3_home()
                    .ok_or_else(|| failed("no home directory"))?
                    .join("userdata")
                    .join("server-runtime.json");
                let raw = std::fs::read_to_string(&path)
                    .map_err(|e| failed(format!("cannot read {} ({e}); is T3 running?", path.display())))?;
                let runtime: Runtime = serde_json::from_str(&raw)
                    .map_err(|_| failed(format!("{} names no origin", path.display())))?;
                format!("{}/mcp", runtime.origin.trim_end_matches('/'))
            }
        };
        let path = match std::env::var_os("SKYWATCH_T3_TOKEN_FILE") {
            Some(path) if path.is_empty() => {
                return Err(failed("SKYWATCH_T3_TOKEN_FILE must name a paired MCP client credential"))
            }
            Some(path) => path.into(),
            None => crate::platform::home_dir()
                .ok_or_else(|| failed("no home directory"))?
                .join(".config")
                .join("skywatch")
                .join("t3-mcp-token"),
        };
        let token = std::fs::read_to_string(&path).map_err(|e| {
            failed(format!("cannot read {} ({e}); run scripts/pair_t3.py or set SKYWATCH_T3_TOKEN_FILE", path.display()))
        })?;
        Ok(Self { endpoint: local_url(&endpoint)?, token: token.trim().to_owned() })
    }
}

/// Point an origin that names a wildcard bind address at loopback: a wildcard
/// works as a destination on Linux but not on Windows.
fn local_url(raw: &str) -> Result<Url> {
    let mut url = Url::parse(raw).map_err(|_| failed("invalid T3 MCP URL"))?;
    let loopback = match url.host_str() {
        Some("0.0.0.0") => Some("127.0.0.1"),
        Some("[::]") => Some("[::1]"),
        _ => None,
    };
    if let Some(host) = loopback {
        url.set_host(Some(host)).map_err(|_| failed("invalid T3 MCP URL"))?;
    }
    Ok(url)
}

/// The JSON-RPC response in a plain JSON or server-sent-events body.
fn decode(text: &str) -> Result<Value> {
    if text.trim_start().starts_with('{') {
        return serde_json::from_str(text).map_err(|_| failed("malformed MCP response"));
    }
    text.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|data| serde_json::from_str::<Value>(data.trim()).ok())
        .find(|value| value.get("result").is_some() || value.get("error").is_some())
        .ok_or_else(|| failed("MCP response contains no result"))
}

struct Client {
    settings: Settings,
    http: reqwest::Client,
    session: Option<String>,
    next_id: AtomicU64,
}
impl Client {
    async fn connect(settings: Settings) -> Result<Self> {
        let mut http = reqwest::Client::builder().timeout(Duration::from_secs(8));
        // Corporate proxies often don't exempt loopback, so it always goes direct.
        if matches!(settings.endpoint.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) {
            http = http.no_proxy();
        }
        let mut client = Self {
            settings,
            http: http.build().map_err(|_| failed("cannot initialize HTTP client"))?,
            session: None,
            next_id: AtomicU64::new(1),
        };
        let hello = json!({"protocolVersion": PROTOCOL, "capabilities": {},
            "clientInfo": {"name": "skywatch", "version": "1"}});
        let response = client.post("initialize", hello, true).await?;
        client.session = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        client.result(response).await?;
        client.post("notifications/initialized", json!({}), false).await?;
        Ok(client)
    }

    async fn post(&self, method: &str, params: Value, expects_reply: bool) -> Result<reqwest::Response> {
        let mut body = json!({"jsonrpc": "2.0", "method": method, "params": params});
        if expects_reply {
            body["id"] = self.next_id.fetch_add(1, Ordering::Relaxed).into();
        }
        let mut request = self
            .http
            .post(self.settings.endpoint.clone())
            .bearer_auth(&self.settings.token)
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", PROTOCOL)
            .json(&body);
        if let Some(session) = &self.session {
            request = request.header("Mcp-Session-Id", session);
        }
        let response = request.send().await.map_err(|e| {
            failed(if e.is_timeout() { "request timed out" } else { "connection failed" })
        })?;
        match response.status() {
            status if status.is_success() => Ok(response),
            status @ (StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND) => {
                Err(Error::Refused(status))
            }
            status => Err(failed(format!("HTTP {}", status.as_u16()))),
        }
    }

    async fn result(&self, response: reqwest::Response) -> Result<Value> {
        let text = response.text().await.map_err(|_| failed("response interrupted"))?;
        let mut value = decode(&text)?;
        value.get_mut("result").map(Value::take).ok_or_else(|| failed("MCP request rejected"))
    }

    async fn call(&self, name: &str, arguments: Value) -> Result<Value> {
        let response = self.post("tools/call", json!({"name": name, "arguments": arguments}), true).await?;
        let mut result = self.result(response).await?;
        if result["isError"] == true {
            return Err(failed("T3 tool rejected request"));
        }
        if let Some(structured) = result.get_mut("structuredContent") {
            return Ok(structured.take());
        }
        result["content"]
            .as_array()
            .and_then(|parts| parts.iter().find(|part| part["type"] == "text"))
            .and_then(|part| serde_json::from_str(part["text"].as_str()?).ok())
            .ok_or_else(|| failed("T3 tool returned no content"))
    }

    /// Every page of a cursor-paginated listing. A repeated cursor is an error, so
    /// a faulty server cannot hold a poll open forever.
    async fn pages(&self, tool: &str, mut args: Value, rows: &str) -> Result<Vec<Value>> {
        let mut all = Vec::new();
        let mut followed = Vec::new();
        loop {
            let mut page = self.call(tool, args.clone()).await?;
            if let Some(Value::Array(found)) = page.get_mut(rows).map(Value::take) {
                all.extend(found);
            }
            match page.get("nextCursor") {
                None | Some(Value::Null) => return Ok(all),
                Some(cursor) if followed.contains(cursor) => {
                    return Err(failed("T3 repeated a pagination cursor"));
                }
                Some(cursor) => {
                    args["cursor"] = cursor.clone();
                    followed.push(cursor.clone());
                }
            }
        }
    }

    /// Project id to title; an error if the listing is incomplete.
    async fn projects(&self, environment: &str) -> Result<HashMap<String, String>> {
        let rows = self
            .pages("t3_project_list", json!({"environmentId": environment, "limit": 100}), "projects")
            .await?;
        Ok(rows
            .iter()
            .filter_map(|p| Some((p["id"].as_str()?.to_owned(), p["title"].as_str().unwrap_or("").trim().to_owned())))
            .collect())
    }

    /// Unsettled threads (including active subagents), then the latest settled page
    /// so freshly finished threads trigger their departure.
    async fn threads(&self, environment: &str) -> Result<Vec<Value>> {
        let unsettled = json!({"environmentId": environment, "allProjects": true, "settled": false,
            "includeSubagents": true, "limit": 100, "cursor": 0});
        let settled = json!({"environmentId": environment, "allProjects": true, "settled": true,
            "includeSubagents": false, "limit": 50, "cursor": 0});
        let (mut threads, mut settled) = future::try_join(
            self.pages("t3_thread_list", unsettled, "threads"),
            self.call("t3_thread_list", settled),
        )
        .await?;
        if let Some(Value::Array(found)) = settled.get_mut("threads").map(Value::take) {
            threads.extend(found);
        }
        let mut seen = HashSet::new();
        threads.retain(|t| t["threadId"].as_str().is_some_and(|id| !id.is_empty() && seen.insert(id.to_owned())));
        Ok(threads)
    }

    /// Every project's scheduled tasks. Fails if any project could not be listed:
    /// a partial list must not look like deletions.
    async fn scheduled_tasks(&self, environment: &str, projects: &HashMap<String, String>) -> Result<Vec<Value>> {
        let pages: Vec<Vec<Value>> = stream::iter(projects)
            .map(|(id, title)| async move {
                let page = self
                    .call("list_scheduled_tasks", json!({"environmentId": environment, "projectId": id}))
                    .await?;
                Ok(page["tasks"].as_array().into_iter().flatten().filter_map(|t| safe_task(t, title)).collect())
            })
            .buffer_unordered(TASK_CONCURRENCY)
            .try_collect()
            .await?;
        Ok(pages.into_iter().flatten().collect())
    }

    async fn peer(&self, link: &Value, with_tasks: bool) -> Option<Peer> {
        let id = link["environmentId"].as_str()?;
        let mut peer = Peer {
            environment_id: id.to_owned(),
            label: link["label"].as_str()?.to_owned(),
            online: link["status"] == "reachable",
            threads: None,
            scheduled_tasks: None,
        };
        if !peer.online {
            return Some(peer);
        }
        let listing = timeout(DEVICE_LIMIT, future::join(self.projects(id), self.threads(id))).await;
        let Ok((projects, Ok(mut threads))) = listing else {
            peer.online = false;
            return Some(peer);
        };
        if let Ok(projects) = projects {
            for thread in &mut threads {
                let title = thread["projectId"].as_str().and_then(|id| projects.get(id));
                if let Some(title) = title.filter(|title| !title.is_empty()) {
                    if thread["project"].as_str().unwrap_or("").is_empty() {
                        thread["project"] = title.clone().into();
                    }
                }
            }
            if with_tasks {
                let tasks = timeout(DEVICE_LIMIT, self.scheduled_tasks(id, &projects)).await;
                peer.scheduled_tasks = tasks.ok().and_then(Result::ok);
            }
        }
        peer.threads = Some(threads);
        Some(peer)
    }

    async fn poll(&self, with_tasks: bool) -> Result<Vec<Peer>> {
        let links = self.call("t3_environment_links", json!({})).await?;
        let links = links["links"].as_array().map(Vec::as_slice).unwrap_or_default();
        let peers = future::join_all(links.iter().map(|link| self.peer(link, with_tasks))).await;
        Ok(peers.into_iter().flatten().collect())
    }
}

/// The task fields Skywatch may show. Prompts, webhook filters, signatures,
/// secrets and dedupe keys are dropped here.
fn safe_task(task: &Value, project: &str) -> Option<Value> {
    const TASK: [&str; 8] = ["scheduledTaskId", "title", "enabled", "boundThreadId", "nextRunAt",
        "lastRunAt", "lastRunStatus", "runCount"];
    const SCHEDULE: [&str; 5] = ["type", "everyMs", "timeOfDay", "weekdays", "runAt"];
    let pick = |from: &Value, keys: &[&str]| -> Map<String, Value> {
        keys.iter().filter_map(|k| Some(((*k).to_owned(), from.get(k)?.clone()))).collect()
    };
    task["scheduledTaskId"].as_str().filter(|id| !id.is_empty())?;
    let mut row = pick(task, &TASK);
    row.insert("schedule".into(), pick(&task["schedule"], &SCHEDULE).into());
    if !project.is_empty() {
        row.insert("project".into(), project.into());
    }
    Some(row.into())
}

/// A connection slot: at most one live session, replaced when it stops working.
#[derive(Default)]
struct Link(Mutex<Option<Arc<Client>>>);
impl Link {
    /// The live client and whether it was already open before this call.
    async fn client(&self, settings: Settings) -> Result<(Arc<Client>, bool)> {
        let mut slot = self.0.lock().await;
        if let Some(client) = slot.as_ref().filter(|c| c.settings == settings) {
            return Ok((Arc::clone(client), true));
        }
        let client = Arc::new(Client::connect(settings).await?);
        *slot = Some(Arc::clone(&client));
        Ok((client, false))
    }
    async fn forget(&self, broken: &Arc<Client>) {
        let mut slot = self.0.lock().await;
        if slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, broken)) {
            *slot = None;
        }
    }

    /// Reads are safe to repeat, so any failure on a reused session gets one fresh try.
    async fn poll(&self, settings: Settings, with_tasks: bool) -> Result<Vec<Peer>> {
        let (client, reused) = self.client(settings.clone()).await?;
        let result = client.poll(with_tasks).await;
        if result.is_ok() {
            return result;
        }
        self.forget(&client).await;
        if !reused {
            return result;
        }
        let (client, _) = self.client(settings).await?;
        let result = client.poll(with_tasks).await;
        if result.is_err() {
            self.forget(&client).await;
        }
        result
    }

    /// A message is repeated only if T3 refused it outright, never after an
    /// uncertain failure that may already have delivered it.
    async fn send(&self, settings: Settings, arguments: Value) -> Result<Value> {
        let (client, reused) = self.client(settings.clone()).await?;
        match client.call("t3_thread_send", arguments.clone()).await {
            Err(Error::Refused(_)) if reused => {
                self.forget(&client).await;
                self.client(settings).await?.0.call("t3_thread_send", arguments).await
            }
            result => {
                if result.is_err() {
                    self.forget(&client).await;
                }
                result
            }
        }
    }
}

static LINK: std::sync::LazyLock<Link> = std::sync::LazyLock::new(Link::default);

/// Threads (and optionally scheduled tasks) of every linked device.
pub(super) async fn poll(with_tasks: bool) -> Option<Vec<Peer>> {
    report(async { LINK.poll(Settings::load()?, with_tasks).await }.await)
}

/// Send a radio message to a thread on a linked device.
pub(super) async fn send(environment: &str, thread: &str, message: &str) -> Option<Value> {
    let arguments = json!({"environmentId": environment, "threadId": thread, "message": message});
    report(async { LINK.send(Settings::load()?, arguments).await }.await)
}

/// Log failures once per distinct reason rather than every poll.
fn report<T>(result: Result<T>) -> Option<T> {
    static LAST: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
    let reason = result.as_ref().err().map(ToString::to_string).unwrap_or_default();
    if let Ok(mut last) = LAST.lock() {
        if *last != reason {
            if reason.is_empty() {
                tracing::info!("T3 MCP connection recovered");
            } else {
                tracing::warn!("linked T3 devices unavailable: {reason}");
            }
            *last = reason;
        }
    }
    result.ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::State, http::HeaderMap, response::IntoResponse, routing::post, Json};
    use std::sync::Mutex as StdMutex;

    /// A stand-in T3 server that records calls and can drop its sessions.
    #[derive(Default)]
    struct Fake {
        calls: Vec<String>,
        session: u32,
        fail_tasks: bool,
        drop_send: bool,
        stuck_cursor: bool,
        /// Adds a second reachable device that never answers this tool.
        hangs_on: &'static str,
    }
    type Shared = Arc<StdMutex<Fake>>;

    async fn serve(State(fake): State<Shared>, headers: HeaderMap, Json(body): Json<Value>) -> axum::response::Response {
        let hangs_on = fake.lock().unwrap().hangs_on;
        let call = &body["params"];
        if call["arguments"]["environmentId"] == "anon-slow" && call["name"] == hangs_on {
            std::future::pending::<()>().await;
        }
        let mut fake = fake.lock().unwrap();
        let method = body["method"].as_str().unwrap().to_owned();
        assert_eq!(headers["authorization"], "Bearer anon-token");
        if method == "initialize" {
            fake.session += 1;
            fake.calls.push(method);
            let id = format!("session-{}", fake.session);
            return ([("mcp-session-id", id)], Json(json!({"id": body["id"], "result": {}}))).into_response();
        }
        if headers.get("mcp-session-id").and_then(|v| v.to_str().ok()) != Some(&format!("session-{}", fake.session)) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if method.starts_with("notifications/") {
            return StatusCode::ACCEPTED.into_response();
        }
        let (tool, args) = (body["params"]["name"].as_str().unwrap(), &body["params"]["arguments"]);
        fake.calls.push(tool.to_owned());
        let content = match tool {
            "t3_environment_links" if !fake.hangs_on.is_empty() => json!({"links": [
                {"environmentId": "anon-slow", "label": "Slow", "status": "reachable"},
                {"environmentId": "anon-env", "label": "Anon", "status": "reachable"}]}),
            "t3_environment_links" => json!({"links": [
                {"environmentId": "anon-env", "label": "Anon", "status": "reachable"},
                {"environmentId": "anon-off", "label": "Asleep", "status": "offline"}]}),
            "t3_project_list" if fake.stuck_cursor => json!({"projects": [], "nextCursor": "same"}),
            "t3_project_list" if args["cursor"].is_null() =>
                json!({"projects": [{"id": "p1", "title": " Anon project "}], "nextCursor": "more"}),
            "t3_project_list" => json!({"projects": [{"id": "p2", "title": ""}], "nextCursor": null}),
            "t3_thread_list" if args["settled"] == true =>
                json!({"threads": [{"threadId": "t2", "settled": true}, {"threadId": "t1", "settled": true}]}),
            "t3_thread_list" => json!({"threads": [{"threadId": "t1", "projectId": "p1"}, {"title": "no id"}]}),
            "list_scheduled_tasks" if fake.fail_tasks && args["projectId"] == "p2" => {
                return Json(json!({"id": body["id"], "result": {"isError": true, "content": []}})).into_response();
            }
            "list_scheduled_tasks" if args["projectId"] == "p1" => json!({"tasks": [{
                "scheduledTaskId": "anon-task", "title": "Anon job", "enabled": true,
                "prompt": "PRIVATE-PROMPT", "webhookUrl": "PRIVATE-TOKEN", "webhookSecret": "PRIVATE-SECRET",
                "schedule": {"type": "webhook", "signature": {"secret": "PRIVATE-SIGNATURE"}, "filters": ["PRIVATE-FILTER"]}}]}),
            "list_scheduled_tasks" => json!({"tasks": []}),
            "t3_thread_send" if fake.drop_send => return StatusCode::BAD_GATEWAY.into_response(),
            "t3_thread_send" => json!({"ok": true}),
            other => panic!("unexpected tool {other}"),
        };
        // Alternate between the two body formats MCP allows.
        let reply = json!({"id": body["id"], "result": {"structuredContent": content}});
        if tool == "t3_thread_list" {
            return format!("event: message\ndata: {reply}\n\n").into_response();
        }
        Json(reply).into_response()
    }

    async fn fake_t3() -> (Shared, Settings) {
        let fake = Shared::default();
        let app = axum::Router::new().route("/mcp", post(serve)).with_state(fake.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/mcp", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (fake, Settings { endpoint: local_url(&endpoint).unwrap(), token: "anon-token".into() })
    }
    fn count(fake: &Shared, call: &str) -> usize {
        fake.lock().unwrap().calls.iter().filter(|c| *c == call).count()
    }

    #[tokio::test]
    async fn polls_reuse_one_session_and_return_only_safe_fields() {
        let (fake, settings) = fake_t3().await;
        let link = Link::default();
        let peers = link.poll(settings.clone(), true).await.unwrap();
        assert_eq!(peers.len(), 2);
        let threads = peers[0].threads.as_ref().unwrap();
        assert_eq!(threads.len(), 2, "duplicates and rows without an id are dropped");
        assert_eq!(threads[0], json!({"threadId": "t1", "projectId": "p1", "project": "Anon project"}));
        assert_eq!(peers[0].scheduled_tasks.as_ref().unwrap(), &[json!({"scheduledTaskId": "anon-task",
            "title": "Anon job", "enabled": true, "schedule": {"type": "webhook"}, "project": "Anon project"})]);
        assert!(!serde_json::to_string(&peers).unwrap().contains("PRIVATE"));
        assert!(!peers[1].online && peers[1].threads.is_none());

        let again = link.poll(settings, false).await.unwrap();
        assert!(again[0].scheduled_tasks.is_none());
        assert_eq!(count(&fake, "initialize"), 1);
    }

    #[tokio::test]
    async fn a_partial_task_listing_is_reported_as_unknown_not_as_deletions() {
        let (fake, settings) = fake_t3().await;
        fake.lock().unwrap().fail_tasks = true;
        let peers = Link::default().poll(settings, true).await.unwrap();
        assert!(peers[0].online && peers[0].threads.is_some());
        assert!(peers[0].scheduled_tasks.is_none());
    }

    #[tokio::test]
    async fn a_device_that_never_finishes_affects_only_itself() {
        let (fake, settings) = fake_t3().await;
        for (hangs_on, online) in [("t3_project_list", false), ("list_scheduled_tasks", true)] {
            fake.lock().unwrap().hangs_on = hangs_on;
            let peers = Link::default().poll(settings.clone(), true).await.unwrap();
            assert_eq!((peers[0].online, peers[0].threads.is_some()), (online, online), "{hangs_on}");
            assert!(peers[0].scheduled_tasks.is_none(), "unknown, not deleted");
            assert!(peers[1].online && peers[1].threads.is_some() && peers[1].scheduled_tasks.is_some());
        }
    }

    #[tokio::test]
    async fn a_cursor_that_never_advances_ends_the_listing_as_incomplete() {
        let (fake, settings) = fake_t3().await;
        fake.lock().unwrap().stuck_cursor = true;
        let peers = Link::default().poll(settings, true).await.unwrap();
        assert_eq!(count(&fake, "t3_project_list"), 2);
        assert!(peers[0].threads.is_some() && peers[0].scheduled_tasks.is_none());
    }

    #[tokio::test]
    async fn expired_sessions_reconnect_and_uncertain_sends_are_never_repeated() {
        let (fake, settings) = fake_t3().await;
        let link = Link::default();
        link.poll(settings.clone(), false).await.unwrap();
        fake.lock().unwrap().session += 1; // T3 restarted and forgot the session
        assert_eq!(link.poll(settings.clone(), false).await.unwrap().len(), 2);
        assert_eq!(count(&fake, "initialize"), 2);

        fake.lock().unwrap().session += 1;
        link.send(settings.clone(), json!({})).await.unwrap();
        assert_eq!(count(&fake, "t3_thread_send"), 1, "refused before delivery, then sent once");

        fake.lock().unwrap().drop_send = true;
        assert!(link.send(settings, json!({})).await.is_err());
        assert_eq!(count(&fake, "t3_thread_send"), 2, "may have been delivered: not retried");
    }

    #[test]
    fn wildcard_bind_addresses_become_loopback() {
        assert_eq!(local_url("http://0.0.0.0:3773/mcp").unwrap().as_str(), "http://127.0.0.1:3773/mcp");
        assert_eq!(local_url("http://[::]:3773/mcp").unwrap().as_str(), "http://[::1]:3773/mcp");
        assert_eq!(local_url("https://t3.example/mcp").unwrap().as_str(), "https://t3.example/mcp");
    }
}
