//! The loopback server against a fake upstream: the security refusals (wrong Host, no or wrong
//! session cookie, foreign Origin / Sec-Fetch-Site, a used launch token, a callback with the wrong
//! state), the proxy's header rewriting, the media cache, the WebSocket tunnel, browser sign-in,
//! sign out, downloads and a revoked key.

use super::*;
use crate::secret::pkce_challenge;
use crate::settings::{load_credentials, CredentialSource};
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper::header::HeaderMap;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::time::Duration;

const KEY: &str = "ocl_testkeytestkeytestkeytestkeytestkey00";
const NEW_KEY: &str = "ocl_minted0minted0minted0minted0minted00";
const MID: &str = "11111111-2222-3333-4444-555555555555";

fn media_bytes() -> Vec<u8> {
    (0..200_000u32).map(|i| (i % 251) as u8).collect()
}

// ---------------------------------------------------------------- fake upstream

#[derive(Default)]
struct Fake {
    seen: Mutex<Vec<(String, String, HeaderMap)>>,
    media_gone: AtomicBool,
    key_revoked: AtomicBool,
    self_revoked: AtomicBool,
    media_gets: AtomicUsize,
    challenge: Mutex<Option<(String, String)>>,
}

fn fresp(status: u16, body: impl Into<Bytes>, ct: &str) -> Response<Body> {
    let mut r = Response::new(full(body.into()));
    *r.status_mut() = StatusCode::from_u16(status).unwrap();
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_str(ct).unwrap());
    r
}

async fn fake_handle(f: Arc<Fake>, mut req: Request<Incoming>) -> Response<Body> {
    let path = req.uri().path().to_string();
    f.seen
        .lock()
        .unwrap()
        .push((req.method().to_string(), req.uri().to_string(), req.headers().clone()));
    let authed = |key: &str| req.headers().get("authorization").map(|v| v == &format!("Bearer {key}")[..]).unwrap_or(false);
    let good = (authed(KEY) || authed(NEW_KEY)) && !f.key_revoked.load(Ordering::SeqCst);
    if path == "/api/desktop/exchange" {
        let body = req.into_body().collect().await.unwrap().to_bytes();
        let v: Value = serde_json::from_slice(&body).unwrap();
        let want = f.challenge.lock().unwrap().clone();
        let ok = match want {
            Some((state, challenge)) => {
                v["code"].as_str().map(|c| c.len() == 43).unwrap_or(false)
                    && v["state"] == state
                    && pkce_challenge(v["verifier"].as_str().unwrap_or("")) == challenge
            }
            None => false,
        };
        if !ok {
            return fresp(
                400,
                r#"{"detail":"This sign-in code is not valid any more.","code":"invalid_code"}"#,
                "application/json",
            );
        }
        let out = json!({"secret": NEW_KEY, "email": "new@exowatt.com", "name": "New Person", "key": {"id": "k-1", "name": "Orb Cut Lite for Mac (Test Mac)"}});
        return fresp(201, out.to_string(), "application/json");
    }
    if path == "/collab" {
        // the platform edge: no Bearer past SSO here
        let mut r = fresp(302, "", "text/plain");
        r.headers_mut()
            .insert(header::LOCATION, HeaderValue::from_static("https://auth.apps.exowatt.com/oauth2/start?rd=x"));
        return r;
    }
    if !good {
        return fresp(401, r#"{"detail":"Sign in.","code":"unauthenticated"}"#, "application/json");
    }
    if path == "/api/collab" {
        let key = req.headers().get("sec-websocket-key").cloned();
        let up = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            if let Ok(io) = up.await {
                use futures_util::{SinkExt, StreamExt};
                let mut ws =
                    tokio_tungstenite::WebSocketStream::from_raw_socket(TokioIo::new(io), tokio_tungstenite::tungstenite::protocol::Role::Server, None).await;
                while let Some(Ok(m)) = ws.next().await {
                    if m.is_text() {
                        let _ = ws
                            .send(tokio_tungstenite::tungstenite::Message::text(format!("echo:{}", m.to_text().unwrap())))
                            .await;
                    }
                }
            }
        });
        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.unwrap().as_bytes());
        let mut r = Response::new(empty());
        *r.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
        r.headers_mut().insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        r.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        r.headers_mut().insert("sec-websocket-accept", HeaderValue::from_str(&accept).unwrap());
        return r;
    }
    match (req.method().clone(), path.as_str()) {
        (Method::GET, "/api/me") => fresp(
            200,
            r#"{"email":"farce@exowatt.com","name":"Felipe","auth":"key","dev":false}"#,
            "application/json",
        ),
        (Method::GET, "/api/echo") => {
            let h: serde_json::Map<String, Value> = req.headers().iter().map(|(k, v)| (k.to_string(), json!(v.to_str().unwrap_or("")))).collect();
            let mut r = fresp(200, Value::Object(h).to_string(), "application/json");
            r.headers_mut().insert(header::SET_COOKIE, HeaderValue::from_static("upstream=1"));
            r.headers_mut().insert("strict-transport-security", HeaderValue::from_static("max-age=1"));
            r
        }
        (Method::GET, "/api/sso") => {
            let mut r = fresp(302, "", "text/plain");
            r.headers_mut()
                .insert(header::LOCATION, HeaderValue::from_static("https://auth.apps.exowatt.com/oauth2/start?rd=x"));
            r
        }
        (Method::DELETE, "/api/keys/self") => {
            f.self_revoked.store(true, Ordering::SeqCst);
            let mut r = Response::new(empty());
            *r.status_mut() = StatusCode::NO_CONTENT;
            r
        }
        (Method::GET, p) if p == format!("/api/media/{MID}/proxy") || p == format!("/api/renders/{MID}/content") => {
            if f.media_gone.load(Ordering::SeqCst) {
                return fresp(404, r#"{"detail":"No such media.","code":"not_found"}"#, "application/json");
            }
            f.media_gets.fetch_add(1, Ordering::SeqCst);
            let bytes = media_bytes();
            let size = bytes.len() as u64;
            let range = req.headers().get("range").and_then(|v| v.to_str().ok()).map(str::to_string);
            let (status, slice, cr) = match cache::parse_range(range.as_deref(), size) {
                Ok(Some((s, e))) => (206, bytes[s as usize..=e as usize].to_vec(), Some(format!("bytes {s}-{e}/{size}"))),
                _ => (200, bytes.clone(), None),
            };
            let mut r = fresp(status, slice, "video/mp4");
            let h = r.headers_mut();
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"));
            h.insert(header::ETAG, HeaderValue::from_static("\"v1\""));
            h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            h.insert("content-security-policy", HeaderValue::from_static("sandbox"));
            if let Some(cr) = cr {
                h.insert(header::CONTENT_RANGE, HeaderValue::from_str(&cr).unwrap());
            }
            r
        }
        _ => fresp(404, r#"{"detail":"No route.","code":"no_route"}"#, "application/json"),
    }
}

async fn start_fake() -> (String, Arc<Fake>) {
    let f = Arc::new(Fake::default());
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let f2 = f.clone();
    tokio::spawn(async move {
        loop {
            let (s, _) = listener.accept().await.unwrap();
            let f = f2.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req| {
                    let f = f.clone();
                    async move { Ok::<_, Infallible>(fake_handle(f, req).await) }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(s), svc).with_upgrades().await;
            });
        }
    });
    (format!("http://127.0.0.1:{}", addr.port()), f)
}

// ---------------------------------------------------------------- test host

#[derive(Default)]
struct TestHost {
    opened: Mutex<Vec<String>>,
    revealed: Mutex<Vec<PathBuf>>,
    signed_in: AtomicUsize,
    signed_out: AtomicUsize,
    fake: Mutex<Option<Arc<Fake>>>,
}

impl Host for TestHost {
    fn open_url(&self, url: &str) -> Result<(), String> {
        self.opened.lock().unwrap().push(url.to_string());
        // what the fake server's connect page would bind the code to
        if let (Some(f), Ok(u)) = (self.fake.lock().unwrap().clone(), url::Url::parse(url)) {
            let q: std::collections::HashMap<String, String> = u.query_pairs().into_owned().collect();
            if let (Some(s), Some(c)) = (q.get("state"), q.get("challenge")) {
                *f.challenge.lock().unwrap() = Some((s.clone(), c.clone()));
            }
        }
        Ok(())
    }
    fn reveal(&self, path: &Path) -> Result<(), String> {
        self.revealed.lock().unwrap().push(path.to_path_buf());
        Ok(())
    }
    fn signed_in(&self) {
        self.signed_in.fetch_add(1, Ordering::SeqCst);
    }
    fn signed_out(&self) {
        self.signed_out.fetch_add(1, Ordering::SeqCst);
    }
    fn device_name(&self) -> String {
        "Test Mac".into()
    }
}

// ---------------------------------------------------------------- harness

struct T {
    srv: LoopbackServer,
    fake: Arc<Fake>,
    host: Arc<TestHost>,
    _dir: tempfile::TempDir,
    data_dir: PathBuf,
    downloads: PathBuf,
    cookie: String,
    client: Client<HttpConnector, Full<Bytes>>,
}

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    body: Bytes,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

async fn setup(signed_in: bool) -> T {
    let (server, fake) = start_fake().await;
    let dir = tempfile::tempdir().unwrap();
    let web = dir.path().join("web");
    std::fs::create_dir_all(web.join("assets")).unwrap();
    std::fs::write(web.join("index.html"), "<!doctype html><title>OCL</title>").unwrap();
    std::fs::write(web.join("assets/app-123.js"), "console.log(1)").unwrap();
    let data_dir = dir.path().join("data");
    let downloads = dir.path().join("Downloads");
    std::fs::create_dir_all(&downloads).unwrap();
    let creds = signed_in.then(|| Credentials {
        server: server.clone(),
        email: "farce@exowatt.com".into(),
        name: "Felipe".into(),
        key_id: "k0".into(),
        key_name: "Orb Cut Lite for Mac (Test Mac)".into(),
        secret: KEY.into(),
        source: CredentialSource::SignedIn,
    });
    if let Some(c) = &creds {
        crate::settings::save_credentials(&data_dir, c).unwrap();
    }
    let cfg = Config {
        server,
        web_dir: web,
        data_dir: data_dir.clone(),
        cache_dir: dir.path().join("cache"),
        downloads_dir: downloads.clone(),
        cache_max_bytes: 10 * 1024 * 1024,
        app_version: "0.0.0-test".into(),
        credentials: creds,
        debug_dir: None,
    };
    let host = Arc::new(TestHost::default());
    *host.fake.lock().unwrap() = Some(fake.clone());
    let srv = start(cfg, host.clone()).await.unwrap();
    let client = Client::builder(TokioExecutor::new()).build_http();
    let mut t = T {
        srv,
        fake,
        host,
        _dir: dir,
        data_dir,
        downloads,
        cookie: String::new(),
        client,
    };
    // the webview's first request
    let launch = t.srv.launch_url();
    let pq = launch.split_once(&t.srv.state.origin).unwrap().1.to_string();
    let a = t.get_with(&pq, &[], false).await;
    assert_eq!(a.status, StatusCode::FOUND);
    let set = a.headers.get(header::SET_COOKIE).unwrap().to_str().unwrap().to_string();
    assert!(set.contains("HttpOnly") && set.contains("SameSite=Strict"), "{set}");
    t.cookie = set.split(';').next().unwrap().to_string();
    t
}

impl T {
    fn host_header(&self) -> String {
        self.srv.state.host_header.clone()
    }

    async fn send(&self, method: Method, pq: &str, headers: &[(&str, &str)], with_cookie: bool, body: Option<&str>) -> Answer {
        let mut req = Request::new(Full::new(Bytes::from(body.unwrap_or("").to_string())));
        *req.method_mut() = method;
        *req.uri_mut() = format!("http://127.0.0.1:{}{pq}", self.srv.port()).parse().unwrap();
        let h = req.headers_mut();
        let mut host_set = false;
        for (k, v) in headers {
            if k.eq_ignore_ascii_case("host") {
                host_set = true;
            }
            h.append(header::HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
        }
        if !host_set {
            h.insert(header::HOST, HeaderValue::from_str(&self.host_header()).unwrap());
        }
        if with_cookie {
            h.insert(header::COOKIE, HeaderValue::from_str(&self.cookie).unwrap());
        }
        if body.is_some() {
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        let resp = self.client.request(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        Answer { status, headers, body }
    }

    async fn get(&self, pq: &str) -> Answer {
        self.send(Method::GET, pq, &[], true, None).await
    }

    async fn get_with(&self, pq: &str, headers: &[(&str, &str)], with_cookie: bool) -> Answer {
        self.send(Method::GET, pq, headers, with_cookie, None).await
    }

    async fn post(&self, pq: &str, body: &str) -> Answer {
        let origin = self.srv.state.origin.clone();
        self.send(Method::POST, pq, &[("origin", &origin)], true, Some(body)).await
    }

    fn upstream_saw(&self, path: &str) -> Vec<HeaderMap> {
        self.fake
            .seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, u, _)| u.split('?').next() == Some(path))
            .map(|(_, _, h)| h.clone())
            .collect()
    }
}

async fn eventually(mut f: impl FnMut() -> bool) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("condition not reached in time");
}

// ---------------------------------------------------------------- the refusals

#[tokio::test]
async fn refuses_a_wrong_host_header() {
    let t = setup(true).await;
    let port = t.srv.port();
    for host in [
        format!("localhost:{port}"),
        format!("evil.example:{port}"),
        "127.0.0.1".to_string(),
        format!("127.0.0.1:{}", port + 1),
    ] {
        let a = t.get_with("/api/me", &[("host", &host)], true).await;
        assert_eq!(a.status, StatusCode::MISDIRECTED_REQUEST, "{host}");
        assert_eq!(a.json()["code"], "bad_host");
    }
    // the callback and the launch URL check the Host too
    let a = t
        .get_with("/auth/callback?code=x&state=y", &[("host", &format!("evil.example:{port}"))], false)
        .await;
    assert_eq!(a.status, StatusCode::MISDIRECTED_REQUEST);
    assert!(t.upstream_saw("/api/me").is_empty(), "nothing reached the server");
}

#[tokio::test]
async fn refuses_requests_without_the_session_cookie() {
    let t = setup(true).await;
    for p in [
        "/api/me",
        "/desktop.json",
        "/",
        "/c/abc",
        "/assets/app-123.js",
        "/collab",
        "/mcp",
        "/transfer/download/x/y",
    ] {
        let a = t.get_with(p, &[], false).await;
        assert_eq!(a.status, StatusCode::FORBIDDEN, "{p}");
        assert_eq!(a.json()["code"], "no_session", "{p}");
    }
    let wrong = format!("{}=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", t.srv.state.cookie_name);
    let a = t.get_with("/api/me", &[("cookie", &wrong)], false).await;
    assert_eq!(a.status, StatusCode::FORBIDDEN);
    let a = t.send(Method::POST, "/desktop/signout", &[], false, Some("{}")).await;
    assert_eq!(a.status, StatusCode::FORBIDDEN);
    assert!(t.upstream_saw("/api/me").is_empty());
    assert!(!t.fake.self_revoked.load(Ordering::SeqCst));
}

#[tokio::test]
async fn the_launch_token_works_once() {
    let t = setup(true).await;
    // setup() used it: a second use (another process that learned it) gets nothing
    let launch = t.srv.launch_url();
    assert!(launch.ends_with("t="), "the token is gone: {launch}");
    let a = t.get_with("/desktop/launch?t=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", &[], false).await;
    assert_eq!(a.status, StatusCode::FORBIDDEN);
    assert!(a.headers.get(header::SET_COOKIE).is_none());
    let a = t.get_with("/desktop/launch?t=", &[], false).await;
    assert_eq!(a.status, StatusCode::FORBIDDEN);
    // the webview reloading its first URL keeps working
    let a = t.get_with("/desktop/launch?t=whatever", &[], true).await;
    assert_eq!(a.status, StatusCode::FOUND);
}

#[tokio::test]
async fn refuses_foreign_origins_and_cross_site_fetches() {
    let t = setup(true).await;
    let other = format!("http://127.0.0.1:{}", t.srv.port() + 1);
    for (k, v) in [
        ("origin", "https://evil.example"),
        ("origin", "null"),
        ("origin", other.as_str()),
        ("origin", "http://localhost:1"),
        ("sec-fetch-site", "cross-site"),
        ("sec-fetch-site", "same-site"),
    ] {
        let a = t.get_with("/api/me", &[(k, v)], true).await;
        assert_eq!(a.status, StatusCode::FORBIDDEN, "{k}: {v}");
        assert_eq!(a.json()["code"], "cross_site");
        let a = t.send(Method::POST, "/desktop/signout", &[(k, v)], true, Some("{}")).await;
        assert_eq!(a.status, StatusCode::FORBIDDEN, "POST {k}: {v}");
    }
    assert!(t.upstream_saw("/api/me").is_empty());
    assert!(!t.fake.self_revoked.load(Ordering::SeqCst));
    // our own origin is fine
    let origin = t.srv.state.origin.clone();
    let a = t.get_with("/api/me", &[("origin", &origin), ("sec-fetch-site", "same-origin")], true).await;
    assert_eq!(a.status, StatusCode::OK);
}

#[tokio::test]
async fn desktop_posts_need_json() {
    let t = setup(true).await;
    let origin = t.srv.state.origin.clone();
    let mut req_headers = vec![("origin", origin.as_str()), ("content-type", "text/plain")];
    let a = t.send(Method::POST, "/desktop/open", &req_headers, true, None).await;
    assert_eq!(a.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    req_headers.pop();
    let a = t.post("/desktop/open", r#"{"url":"file:///etc/passwd"}"#).await;
    assert_eq!(a.status, StatusCode::BAD_REQUEST);
    let a = t.post("/desktop/open", r#"{"url":"https://orb-cut-lite.docs.exowatt.com/desktop/"}"#).await;
    assert_eq!(a.status, StatusCode::NO_CONTENT);
    assert_eq!(t.host.opened.lock().unwrap().as_slice(), ["https://orb-cut-lite.docs.exowatt.com/desktop/"]);
}

// ---------------------------------------------------------------- proxy

#[tokio::test]
async fn proxies_with_the_key_and_nothing_from_the_browser() {
    let t = setup(true).await;
    let origin = t.srv.state.origin.clone();
    let a = t
        .get_with(
            "/api/echo?x=1",
            &[
                ("origin", &origin),
                ("authorization", "Bearer forged"),
                ("x-dev-user", "mallory@exowatt.com"),
                ("x-auth-request-email", "mallory@exowatt.com"),
                ("referer", "http://127.0.0.1/"),
            ],
            true,
        )
        .await;
    assert_eq!(a.status, StatusCode::OK);
    let saw = a.json();
    assert_eq!(saw["authorization"], format!("Bearer {KEY}"));
    for gone in ["cookie", "origin", "x-dev-user", "x-auth-request-email", "referer"] {
        assert!(saw.get(gone).is_none(), "{gone} leaked upstream");
    }
    assert!(a.headers.get(header::SET_COOKIE).is_none(), "upstream cookies never reach the loopback origin");
    assert!(a.headers.get("strict-transport-security").is_none());
    // the platform's SSO redirect is a 401, not a navigation away
    let a = t.get("/api/sso").await;
    assert_eq!(a.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn serves_the_web_app_with_history_fallback() {
    let t = setup(true).await;
    let a = t.get("/c/3a696c5c-3570-4d71-b3b2-13cb727c5289").await;
    assert_eq!(a.status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&a.body).contains("<title>OCL</title>"));
    let a = t.get("/assets/app-123.js").await;
    assert_eq!(a.headers.get(header::CACHE_CONTROL).unwrap(), "public, max-age=31536000, immutable");
    let a = t.get("/assets/missing.js").await;
    assert_eq!(a.status, StatusCode::NOT_FOUND);
    let a = t.get("/pwa/register.js").await;
    assert!(!String::from_utf8_lossy(&a.body).contains("serviceWorker"));
    let a = t.get("/%2e%2e/%2e%2e/etc/passwd").await;
    assert_ne!(a.status, StatusCode::OK);
    let a = t.get("/desktop.json").await;
    assert_eq!(a.json()["desktop"], true);
    assert_eq!(a.json()["account"]["email"], "farce@exowatt.com");
    assert!(!String::from_utf8_lossy(&a.body).contains(KEY), "the key never reaches the webview");
}

#[tokio::test]
async fn signed_out_pages_go_to_sign_in_and_the_api_is_closed() {
    let t = setup(false).await;
    let a = t.get("/").await;
    assert_eq!(a.status, StatusCode::FOUND);
    assert_eq!(a.headers.get(header::LOCATION).unwrap(), "/desktop/signin");
    let a = t.get("/api/me").await;
    assert_eq!(a.status, StatusCode::UNAUTHORIZED);
    assert_eq!(a.json()["code"], "signed_out");
    let a = t.get("/desktop/signin").await;
    assert_eq!(a.status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&a.body).contains("Sign in with Exowatt"));
    assert!(t.fake.seen.lock().unwrap().is_empty());
}

// ---------------------------------------------------------------- cache

#[tokio::test]
async fn media_fills_the_disk_cache_then_plays_from_it() {
    let t = setup(true).await;
    let p = format!("/api/media/{MID}/proxy");
    let all = media_bytes();
    let a = t.get_with(&p, &[("range", "bytes=0-99")], true).await;
    assert_eq!(a.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(a.headers.get("x-ocl-cache").unwrap(), "miss");
    assert_eq!(&a.body[..], &all[..100]);
    // the background fill fetched the whole file once
    eventually(|| t.srv.state.cache.len() == 1).await;
    let gets = t.fake.media_gets.load(Ordering::SeqCst);
    let a = t.get_with(&p, &[("range", "bytes=1000-1999")], true).await;
    assert_eq!(a.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(a.headers.get("x-ocl-cache").unwrap(), "hit");
    assert_eq!(a.headers.get(header::CONTENT_RANGE).unwrap(), &format!("bytes 1000-1999/{}", all.len())[..]);
    assert_eq!(&a.body[..], &all[1000..2000]);
    assert_eq!(a.headers.get("content-security-policy").unwrap(), "sandbox");
    let a = t.get(&p).await;
    assert_eq!(a.status, StatusCode::OK);
    assert_eq!(a.body.len(), all.len());
    assert_eq!(t.fake.media_gets.load(Ordering::SeqCst), gets, "hits read no media bytes from the server");
    // the access check went upstream once (one byte), as the account
    let checks = t
        .upstream_saw(&p)
        .iter()
        .filter(|h| h.get("range").map(|v| v == "bytes=0-0").unwrap_or(false))
        .count();
    assert!(checks <= 1, "re-checked at most once a minute");
}

#[tokio::test]
async fn a_cached_file_the_account_lost_is_never_served() {
    let t = setup(true).await;
    let p = format!("/api/media/{MID}/proxy");
    t.get(&p).await;
    eventually(|| t.srv.state.cache.len() == 1).await;
    // force a re-check: the server says 404 now (media deleted, or access removed)
    t.srv.state.cache.forget_verifications();
    t.fake.media_gone.store(true, Ordering::SeqCst);
    let a = t.get(&p).await;
    assert_eq!(a.status, StatusCode::NOT_FOUND);
    assert_eq!(t.srv.state.cache.len(), 0, "evicted");
}

// ---------------------------------------------------------------- websocket

async fn ws_connect(t: &T, path: &str, headers: &[(&str, &str)]) -> Option<tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req = format!("ws://127.0.0.1:{}{path}", t.srv.port()).into_client_request().unwrap();
    for (k, v) in headers {
        req.headers_mut()
            .insert(header::HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
    }
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", t.srv.port())).await.unwrap();
    tokio_tungstenite::client_async(req, tcp).await.ok().map(|(ws, _)| ws)
}

#[tokio::test]
async fn the_collab_socket_is_tunnelled_to_api_collab_with_the_key() {
    use futures_util::{SinkExt, StreamExt};
    let t = setup(true).await;
    let origin = t.srv.state.origin.clone();
    let cookie = t.cookie.clone();
    let mut ws = ws_connect(&t, "/collab?doc=x", &[("cookie", &cookie), ("origin", &origin)])
        .await
        .expect("upgrade");
    ws.send(tokio_tungstenite::tungstenite::Message::text("hello")).await.unwrap();
    let m = ws.next().await.unwrap().unwrap();
    assert_eq!(m.to_text().unwrap(), "echo:hello");
    let saw = t.upstream_saw("/api/collab");
    assert_eq!(saw.len(), 1);
    assert_eq!(saw[0].get("authorization").unwrap(), &format!("Bearer {KEY}")[..]);
    assert!(saw[0].get("cookie").is_none() && saw[0].get("origin").is_none());
    // no cookie, or a foreign page: refused before anything goes upstream
    assert!(ws_connect(&t, "/collab", &[("origin", &origin)]).await.is_none());
    assert!(ws_connect(&t, "/collab", &[("cookie", &cookie), ("origin", "https://evil.example")])
        .await
        .is_none());
    assert_eq!(t.upstream_saw("/api/collab").len(), 1);
}

// ---------------------------------------------------------------- sign in / out

#[tokio::test]
async fn browser_sign_in_end_to_end() {
    let t = setup(false).await;
    let a = t.post("/desktop/signin/start", "{}").await;
    assert_eq!(a.status, StatusCode::OK);
    let connect = t.host.opened.lock().unwrap().last().cloned().unwrap();
    let u = url::Url::parse(&connect).unwrap();
    assert_eq!(u.path(), "/desktop/connect");
    let q: std::collections::HashMap<String, String> = u.query_pairs().into_owned().collect();
    assert_eq!(q["port"], t.srv.port().to_string());
    assert_eq!(q["device"], "Test Mac");
    assert_eq!(q["challenge"].len(), 43);
    assert_eq!(t.get("/desktop/signin/status").await.json()["state"], "waiting");
    let code = "C".repeat(43);
    // a callback with another state (a page trying to sign the app in as someone else): refused,
    // and the real sign-in stays pending
    let a = t
        .get_with(
            &format!("/auth/callback?code={code}&state=wrongwrongwrongwrong"),
            &[("sec-fetch-site", "cross-site")],
            false,
        )
        .await;
    assert_eq!(a.status, StatusCode::BAD_REQUEST);
    assert!(t.upstream_saw("/api/desktop/exchange").is_empty());
    // the browser comes back (no cookie: it is the system browser)
    let a = t
        .get_with(
            &format!("/auth/callback?code={code}&state={}", q["state"]),
            &[("sec-fetch-site", "cross-site")],
            false,
        )
        .await;
    assert_eq!(a.status, StatusCode::OK, "{}", String::from_utf8_lossy(&a.body));
    assert!(String::from_utf8_lossy(&a.body).contains("Signed in as New Person"));
    assert!(!String::from_utf8_lossy(&a.body).contains(NEW_KEY));
    assert_eq!(t.host.signed_in.load(Ordering::SeqCst), 1);
    let saved = load_credentials(&t.data_dir, &t.srv.state.cfg.server).unwrap();
    assert_eq!(saved.secret, NEW_KEY);
    assert_eq!(saved.email, "new@exowatt.com");
    assert_eq!(saved.key_name, "Orb Cut Lite for Mac (Test Mac)");
    assert_eq!(t.get("/desktop/signin/status").await.json()["state"], "signed_in");
    // the state was single use
    let a = t.get_with(&format!("/auth/callback?code={code}&state={}", q["state"]), &[], false).await;
    assert_eq!(a.status, StatusCode::BAD_REQUEST);
    // the new key is what goes upstream now
    let a = t.get("/api/echo").await;
    assert_eq!(a.json()["authorization"], format!("Bearer {NEW_KEY}"));

    // sign out: revoked on the server, forgotten here
    let a = t.post("/desktop/signout", "{}").await;
    assert_eq!(a.json()["revoked"], true);
    assert!(t.fake.self_revoked.load(Ordering::SeqCst));
    assert!(load_credentials(&t.data_dir, &t.srv.state.cfg.server).is_none());
    assert!(!crate::settings::credentials_path(&t.data_dir).exists());
    assert_eq!(t.get("/api/me").await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_cancelled_or_failed_exchange_leaves_the_app_signed_out() {
    let t = setup(false).await;
    t.post("/desktop/signin/start", "{}").await;
    let state = t.fake.challenge.lock().unwrap().clone().unwrap().0;
    let a = t.get_with(&format!("/auth/callback?error=cancelled&state={state}"), &[], false).await;
    assert_eq!(a.status, StatusCode::OK);
    let s = t.get("/desktop/signin/status").await.json();
    assert_eq!(s["state"], "error");
    // a new attempt, but the server refuses the code (expired)
    t.post("/desktop/signin/start", "{}").await;
    let state = t.fake.challenge.lock().unwrap().clone().unwrap().0;
    *t.fake.challenge.lock().unwrap() = Some((state.clone(), "nope".into()));
    let a = t.get_with(&format!("/auth/callback?code={}&state={state}", "C".repeat(43)), &[], false).await;
    assert_eq!(a.status, StatusCode::BAD_GATEWAY);
    assert!(!t.srv.state.signed_in());
    assert_eq!(t.get("/desktop/signin/status").await.json()["state"], "error");
}

#[tokio::test]
async fn a_key_revoked_elsewhere_signs_the_app_out() {
    let t = setup(true).await;
    t.fake.key_revoked.store(true, Ordering::SeqCst);
    let a = t.get("/api/cuts").await;
    assert_eq!(a.status, StatusCode::UNAUTHORIZED);
    eventually(|| t.host.signed_out.load(Ordering::SeqCst) == 1).await;
    assert!(!t.srv.state.signed_in());
    assert!(!crate::settings::credentials_path(&t.data_dir).exists());
}

// ---------------------------------------------------------------- downloads

#[tokio::test]
async fn downloads_land_in_downloads_and_reveal() {
    let t = setup(true).await;
    let a = t
        .post("/desktop/downloads", &json!({"url": "https://evil.example/x", "name": "x.mp4"}).to_string())
        .await;
    assert_eq!(a.status, StatusCode::BAD_REQUEST);
    let body = json!({"url": format!("/api/renders/{MID}/content"), "name": "../My cut.mp4"}).to_string();
    let a = t.post("/desktop/downloads", &body).await;
    assert_eq!(a.status, StatusCode::CREATED);
    let id = a.json()["id"].as_str().unwrap().to_string();
    let mut last = Value::Null;
    for _ in 0..200 {
        last = t.get(&format!("/desktop/downloads/{id}")).await.json();
        if last["state"] != "running" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(last["state"], "done", "{last}");
    assert_eq!(last["file_name"], "My cut.mp4");
    assert_eq!(std::fs::read(t.downloads.join("My cut.mp4")).unwrap(), media_bytes());
    let a = t.post(&format!("/desktop/downloads/{id}/reveal"), "{}").await;
    assert_eq!(a.status, StatusCode::NO_CONTENT);
    assert_eq!(t.host.revealed.lock().unwrap().as_slice(), [t.downloads.join("My cut.mp4")]);
    // the same name again does not overwrite
    let id2 = t.post("/desktop/downloads", &body).await.json()["id"].as_str().unwrap().to_string();
    eventually(|| t.downloads.join("My cut (2).mp4").exists()).await;
    let _ = id2;
}
