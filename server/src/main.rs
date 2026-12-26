mod adapters;
mod patch;
mod gzip;
mod platform;
mod seed;
mod time;
mod theme;
mod usage;
mod viewers;
mod world;
mod ws;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::header::{ACCEPT_RANGES, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, VARY};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::{any, get, MethodRouter, Router};
use tokio::sync::{broadcast, mpsc, Mutex};
use tower::ServiceExt;
use tower_http::services::ServeDir;

use crate::gzip::Gzipped;
use crate::world::World;
use crate::ws::{HubState, SharedWorld};

const TICK_INTERVAL: Duration = Duration::from_millis(50);
const BROADCAST_CAPACITY: usize = 64;
const ADAPTER_CHANNEL_BUFFER: usize = 64;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt::init();

    let boot_config = theme::BootConfig::parse(std::env::var("SKYWATCH_THEME").ok().as_deref())
        .unwrap_or_else(|error| panic!("{error}"));

    let world: SharedWorld = Arc::new(Mutex::new(World::new()));
    // Keep no receiver here: the ticker skips building frames while none exist.
    let (deltas, _) = broadcast::channel::<String>(BROADCAST_CAPACITY);
    let patches = Arc::new(patch::PatchFeed::new(BROADCAST_CAPACITY));
    let (results, _) = broadcast::channel::<String>(BROADCAST_CAPACITY);
    let viewers = Arc::new(viewers::Viewers::default());
    let (adapter_tx, mut adapter_rx) = mpsc::channel(ADAPTER_CHANNEL_BUFFER);

    // Demo mode: seed a fixed cast and run the scripted state machine.
    // SKYWATCH_DEMO=0 disables; unset or any other value enables it for now.
    let demo_mode = match std::env::var("SKYWATCH_DEMO").as_deref() {
        Ok("0") | Ok("false") => false,
        _ => true,
    };

    // T3 adapter: mirror recent T3 threads as aircraft. SKYWATCH_T3=0
    // disables; when enabled it takes the adapter channel and the demo
    // seed is skipped so the world shows real traffic only.
    let driver = adapters::config::select(
        std::env::var("SKYWATCH_DRIVER").ok().as_deref(),
        std::env::var("SKYWATCH_T3").ok().as_deref(),
    )
    .expect("invalid driver configuration");
    let live_mode = driver != adapters::config::Driver::Disabled;
    if driver == adapters::config::Driver::OpenCode {
        let config =
            adapters::opencode::Config::from_env().unwrap_or_else(|error| panic!("{error}"));
        tokio::spawn(adapters::opencode::run(
            Arc::clone(&world),
            adapter_rx,
            config,
            results.clone(),
            Arc::clone(&viewers),
        ));
        tracing::info!("OpenCode adapter enabled");
    } else if driver == adapters::config::Driver::T3 {
        tokio::spawn(adapters::t3::run(Arc::clone(&world), adapter_rx, Arc::clone(&viewers)));
        tracing::info!("t3 adapter enabled");
    } else if demo_mode {
        {
            let mut w = world.lock().await;
            seed::seed(&mut w);
            tracing::info!(count = w.iter().count(), "demo world seeded");
        }
        {
            let world = Arc::clone(&world);
            tokio::spawn(seed::run_script(world));
        }
        // Drain client frames so the channel keeps working; the ws layer has
        // already applied world effects (e.g. approve releases the aircraft).
        tokio::spawn(async move {
            while let Some(frame) = adapter_rx.recv().await {
                tracing::debug!(?frame, "demo adapter: frame dropped");
            }
        });
    } else {
        // Neither adapter nor demo: drain the channel.
        tokio::spawn(async move { while adapter_rx.recv().await.is_some() {} });
    }

    // Sim ticker: advance the world at 20 Hz and broadcast frames to any clients.
    {
        let world = Arc::clone(&world);
        let deltas = deltas.clone();
        let patches = Arc::clone(&patches);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(TICK_INTERVAL);
            loop {
                interval.tick().await;
                if let Some(frame) = ws::tick(&world, &deltas, &patches, TICK_INTERVAL.as_secs_f32()).await {
                    // Fails only if the last client just left.
                    let _ = deltas.send(frame);
                }
            }
        });
    }

    // T3 adapter relays messages via `t3 thread send` when enabled.

    let web_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("web");

    let app = Router::new()
        .route("/config.json", get(move || { let config = boot_config.clone(); async move { axum::Json(config) } }))
        .route("/health", get(|| async { "ok" }))
        .route("/ws", get(ws::ws_handler))
        .with_state(HubState {
            world,
            demo: !live_mode && demo_mode,
            deltas,
            patches,
            results,
            adapter_tx,
            viewers,
        })
        .fallback(static_files(&web_dir));

    let port = std::env::var("SKYWATCH_PORT").unwrap_or_else(|_| "8422".to_string());
    let host = std::env::var("SKYWATCH_HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    let addr = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    tracing::info!("listening on {addr}");
    axum::serve(listener, app).await.unwrap();
}

/// Serves the browser client, gzipped for clients that accept it. Unknown paths fall
/// back to index.html with 200.
fn static_files(web_dir: &Path) -> MethodRouter {
    let serve_dir = ServeDir::new(web_dir);
    let gzipped = Arc::new(Gzipped::new(web_dir));
    let index = Bytes::from(std::fs::read(web_dir.join("index.html")).expect("web/index.html"));
    let index_gzipped = gzip::gzip(&index);
    // Not `get`, which empties a HEAD body too early and reports a length of zero.
    // ServeDir turns away other methods.
    any(move |mut req: Request| {
        // Answer HEAD as GET so both send the same headers. The HTTP server never
        // sends a body for HEAD.
        if req.method() == Method::HEAD {
            *req.method_mut() = Method::GET;
        }
        let (serve_dir, gzipped) = (serve_dir.clone(), Arc::clone(&gzipped));
        let (index, index_gzipped) = (index.clone(), index_gzipped.clone());
        async move {
            let accepts_gzip = gzip::accepted(req.headers());
            let path = req.uri().path().to_owned();
            let mut res = serve_dir.oneshot(req).await.unwrap().map(Body::new);
            let mut smaller = None;
            if res.status() == StatusCode::NOT_FOUND {
                res = Response::new(Body::from(index));
                res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/html"));
                smaller = accepts_gzip.then_some(index_gzipped);
            } else if res.status() == StatusCode::OK && accepts_gzip {
                smaller = gzipped.get(&path).await;
            }
            if let Some(bytes) = smaller {
                *res.body_mut() = Body::from(bytes);
                let headers = res.headers_mut();
                headers.remove(ACCEPT_RANGES);
                headers.remove(CONTENT_LENGTH); // set again from the new body
                headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
            }
            // On every response, 304s and byte ranges included, so caches keep both forms apart.
            res.headers_mut().insert(VARY, HeaderValue::from_static("accept-encoding"));
            res.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            res
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::header::{ACCEPT_ENCODING, DATE, IF_MODIFIED_SINCE, LAST_MODIFIED, RANGE};
    use axum::http::{HeaderMap, HeaderName};

    const GZIP: (HeaderName, &str) = (ACCEPT_ENCODING, "gzip");

    /// The real static route, served over HTTP from a throwaway web directory.
    struct Site {
        url: String,
        server: tokio::task::JoinHandle<()>,
        _dir: tempfile::TempDir,
    }

    impl Site {
        async fn start() -> Self {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join("index.html"), "<p>hello</p>\n".repeat(1000)).unwrap();
            std::fs::write(dir.path().join("large.js"), "const a = 1;\n".repeat(1000)).unwrap();
            std::fs::write(dir.path().join("tiny.js"), "const a = 1;\n").unwrap();
            let app: Router = Router::new().fallback(static_files(dir.path()));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Self { url, server, _dir: dir }
        }

        async fn send(&self, method: Method, path: &str, headers: &[(HeaderName, &str)]) -> (StatusCode, HeaderMap, usize) {
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let mut req = client.request(method, format!("{}{path}", self.url));
            for (name, value) in headers {
                req = req.header(name, *value);
            }
            let res = req.send().await.unwrap();
            let (status, mut headers) = (res.status(), res.headers().clone());
            headers.remove(DATE);
            (status, headers, res.bytes().await.unwrap().len())
        }

        async fn get(&self, path: &str, headers: &[(HeaderName, &str)]) -> (StatusCode, HeaderMap, usize) {
            self.send(Method::GET, path, headers).await
        }
    }

    impl Drop for Site {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    fn vary(headers: &HeaderMap) -> Vec<&str> {
        headers.get_all(VARY).iter().map(|value| value.to_str().unwrap()).collect()
    }

    #[tokio::test]
    async fn static_files_are_gzipped_without_breaking_revalidation_or_ranges() {
        let site = Site::start().await;
        let (_, plain_headers, plain) = site.get("/large.js", &[]).await;
        assert!(!plain_headers.contains_key(CONTENT_ENCODING), "only when the client accepts it");
        assert_eq!(vary(&plain_headers), ["accept-encoding"]);

        let (status, headers, small) = site.get("/large.js", &[GZIP]).await;
        assert_eq!((status, headers[CONTENT_ENCODING].as_bytes()), (StatusCode::OK, &b"gzip"[..]));
        assert_eq!(vary(&headers), ["accept-encoding"]);
        assert!(small * 2 < plain, "{small} of {plain} bytes");
        assert_eq!(headers[CONTENT_LENGTH], small.to_string());

        let modified = headers[LAST_MODIFIED].to_str().unwrap();
        let (status, headers, body) = site.get("/large.js", &[GZIP, (IF_MODIFIED_SINCE, modified)]).await;
        assert_eq!((status, body), (StatusCode::NOT_MODIFIED, 0));
        assert_eq!(vary(&headers), ["accept-encoding"], "a 304 varies like its 200");

        let (_, headers, _) = site.get("/tiny.js", &[GZIP]).await;
        assert!(!headers.contains_key(CONTENT_ENCODING), "tiny files are sent as they are");
    }

    #[tokio::test]
    async fn byte_ranges_are_uncompressed_and_vary_like_the_full_file() {
        let (status, headers, body) = Site::start().await.get("/large.js", &[GZIP, (RANGE, "bytes=0-1999")]).await;
        assert_eq!((status, body), (StatusCode::PARTIAL_CONTENT, 2000));
        assert!(!headers.contains_key(CONTENT_ENCODING), "a byte range is not a gzip stream");
        assert_eq!(vary(&headers), ["accept-encoding"]);
    }

    #[tokio::test]
    async fn head_reports_the_same_headers_as_get() {
        let site = Site::start().await;
        for path in ["/large.js", "/tiny.js", "/", "/no/such/page"] {
            for accept in [&[GZIP][..], &[]] {
                let (status, headers, _) = site.get(path, accept).await;
                let head = site.send(Method::HEAD, path, accept).await;
                assert_eq!(head, (status, headers, 0), "{path} {accept:?}");
            }
        }
        let (_, headers, _) = site.send(Method::HEAD, "/large.js", &[]).await;
        assert_eq!(headers[CONTENT_LENGTH], "13000");
    }

    #[tokio::test]
    async fn other_methods_are_refused() {
        let (status, _, _) = Site::start().await.send(Method::POST, "/large.js", &[]).await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    }
}
