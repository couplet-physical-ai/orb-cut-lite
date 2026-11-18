//! The authenticating loopback server: the only thing the app's webview talks to.
//!
//! It listens on 127.0.0.1 (a random port), serves the bundled web app (`dist/web`), the sign-in
//! page and a few `/desktop/*` endpoints, and reverse-proxies `/api/*`, `/collab` (WebSocket),
//! `/mcp` and `/transfer/*` to the configured server, adding the Mac's personal key
//! (`Authorization: Bearer ocl_…`). The web app therefore runs unchanged, same-origin: `<video>`
//! Range requests, the collab WebSocket and uploads need no CORS, and the platform edge sees a
//! Bearer key on every request.
//!
//! Security (the server must never let another local process, another macOS user, or a web page
//! in the person's browser act as them):
//! - it binds 127.0.0.1 only;
//! - every request's Host must be exactly `127.0.0.1:<port>` (DNS rebinding: a page at
//!   `evil.example` resolving to 127.0.0.1 sends `Host: evil.example:<port>`) -> 421;
//! - every request must carry the per-launch session cookie (256 random bits, HttpOnly,
//!   SameSite=Strict), which the webview gets from its first URL `/desktop/launch?t=<one-time
//!   token>`; nothing else ever learns either value -> 403 `no_session`;
//! - a request with an `Origin` other than `http://127.0.0.1:<port>`, or a `Sec-Fetch-Site` other
//!   than `same-origin` / `none`, is refused -> 403 `cross_site`;
//! - only two paths work without the cookie: `/desktop/launch` (the one-time token) and
//!   `/auth/callback` (opened by the system browser at the end of sign-in; it needs the random
//!   `state` of the sign-in in progress, single use, and only finishes the app's own sign-in);
//! - the key is only ever sent to the server origin it was minted on, never to the webview.
//!
//! Same-user code (it could read the 0600 key file anyway) is outside this model.

pub mod cache;
#[cfg(debug_assertions)]
pub mod debug;
pub mod downloads;
pub mod pages;
pub mod proxy;
pub mod signin;
pub mod static_files;

use crate::secret::{ct_eq, random_token};
use crate::settings::{CredentialSource, Credentials};
use http_body_util::{combinators::BoxBody, BodyExt, Empty, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::net::TcpListener;

pub type Body = BoxBody<Bytes, std::io::Error>;

pub fn full(b: impl Into<Bytes>) -> Body {
    Full::new(b.into()).map_err(|never| match never {}).boxed()
}

pub fn empty() -> Body {
    Empty::new().map_err(|never| match never {}).boxed()
}

/// What the loopback server needs from the platform (the Tauri shell, or a test double).
pub trait Host: Send + Sync + 'static {
    /// open an http(s) URL in the default browser
    fn open_url(&self, url: &str) -> Result<(), String>;
    /// select a file in Finder
    fn reveal(&self, path: &Path) -> Result<(), String>;
    /// the sign-in finished: bring the app forward and load the web app
    fn signed_in(&self);
    /// the app is signed out (sign out, or the server stopped accepting the key): show sign-in
    fn signed_out(&self);
    /// this computer's name, for the key name ("Orb Cut Lite for Mac (<device>)")
    fn device_name(&self) -> String;
}

/// How the server is set up (paths come from the shell: the bundle's resources and the
/// per-user folders under the bundle id).
#[derive(Clone)]
pub struct Config {
    /// the server origin, e.g. https://orb-cut-lite.apps.exowatt.com
    pub server: String,
    /// the built web app (Contents/Resources/web)
    pub web_dir: PathBuf,
    /// ~/Library/Application Support/com.exowatt.orbcutlite
    pub data_dir: PathBuf,
    /// ~/Library/Caches/com.exowatt.orbcutlite
    pub cache_dir: PathBuf,
    /// ~/Downloads
    pub downloads_dir: PathBuf,
    pub cache_max_bytes: u64,
    pub app_version: String,
    /// stored (or debug) credentials for `server`
    pub credentials: Option<Credentials>,
    /// debug builds only (OCL_DESKTOP_DEBUG_DIR): the test harness's folder (`server::debug`);
    /// always None in release builds
    pub debug_dir: Option<PathBuf>,
}

pub struct State {
    pub cfg: Config,
    pub port: u16,
    /// `http://127.0.0.1:<port>`
    pub origin: String,
    /// `127.0.0.1:<port>`
    pub host_header: String,
    pub cookie_name: String,
    session: String,
    launch_token: Mutex<Option<String>>,
    /// debug builds with a debug dir: a one-time launch token for a test browser (`server::debug`)
    #[cfg(debug_assertions)]
    pub(crate) debug_launch_token: Mutex<Option<String>>,
    pub creds: RwLock<Option<Credentials>>,
    pub signin: Mutex<signin::SigninState>,
    pub upstream: proxy::Upstream,
    pub cache: cache::MediaCache,
    pub downloads: downloads::Downloads,
    pub host: Arc<dyn Host>,
    key_check_running: AtomicBool,
}

impl State {
    pub fn credentials(&self) -> Option<Credentials> {
        self.creds.read().unwrap().clone()
    }

    pub fn signed_in(&self) -> bool {
        self.creds.read().unwrap().is_some()
    }

    /// the webview's first URL (one use)
    pub fn launch_url(&self) -> String {
        let t = self.launch_token.lock().unwrap().clone().unwrap_or_default();
        format!("{}/desktop/launch?t={t}", self.origin)
    }

    /// forget the account locally (credentials file, this account's media cache) and show sign-in
    pub fn forget_account(&self, why: &str) {
        let old = self.creds.write().unwrap().take();
        if let Some(c) = old {
            crate::log(&format!("signed out ({why}): {}", c.email));
            if c.source == CredentialSource::SignedIn {
                if let Err(e) = crate::settings::delete_credentials(&self.cfg.data_dir) {
                    crate::log(&format!("could not delete the credentials file: {e}"));
                }
            }
            self.cache.purge_account(&c.server, &c.email);
        }
        self.host.signed_out();
    }

    /// An upstream /api request answered 401 with our key: if `GET /api/me` says so too, the key
    /// was revoked (in the browser's Keys page): sign out here. One check at a time.
    pub fn check_key_after_401(self: &Arc<Self>) {
        let Some(c) = self.credentials() else { return };
        if c.source != CredentialSource::SignedIn || self.key_check_running.swap(true, Ordering::SeqCst) {
            return;
        }
        let st = self.clone();
        tokio::spawn(async move {
            let status = st.upstream.get_status("/api/me", &c).await;
            if status == Some(StatusCode::UNAUTHORIZED) && st.credentials().as_ref() == Some(&c) {
                st.forget_account("the server no longer accepts this Mac's key");
            }
            st.key_check_running.store(false, Ordering::SeqCst);
        });
    }
}

/// A running loopback server.
pub struct LoopbackServer {
    pub state: Arc<State>,
}

impl LoopbackServer {
    pub fn port(&self) -> u16 {
        self.state.port
    }
    pub fn launch_url(&self) -> String {
        self.state.launch_url()
    }
}

/// Bind 127.0.0.1:0 and serve until the process ends.
pub async fn start(cfg: Config, host: Arc<dyn Host>) -> std::io::Result<LoopbackServer> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let upstream = proxy::Upstream::new(&cfg.server).map_err(std::io::Error::other)?;
    let cache = cache::MediaCache::open(cfg.cache_dir.join("media"), cfg.cache_max_bytes);
    let creds = cfg.credentials.clone();
    let state = Arc::new(State {
        port,
        origin: format!("http://127.0.0.1:{port}"),
        host_header: format!("127.0.0.1:{port}"),
        cookie_name: format!("ocl_desktop_{port}"),
        session: random_token(32),
        launch_token: Mutex::new(Some(random_token(32))),
        #[cfg(debug_assertions)]
        debug_launch_token: Mutex::new(None),
        creds: RwLock::new(creds.clone()),
        signin: Mutex::new(signin::SigninState::default()),
        upstream,
        cache,
        downloads: downloads::Downloads::default(),
        host,
        key_check_running: AtomicBool::new(false),
        cfg,
    });
    if let Some(c) = creds {
        if c.source != CredentialSource::SignedIn {
            // debug credentials: learn who they are
            let st = state.clone();
            tokio::spawn(async move { signin::fill_identity(&st).await });
        }
    }
    let st = state.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = match listener.accept().await {
                Ok(x) => x,
                Err(e) => {
                    crate::log(&format!("accept failed: {e}"));
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    continue;
                }
            };
            let _ = stream.set_nodelay(true);
            let st = st.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req| {
                    let st = st.clone();
                    async move { Ok::<_, Infallible>(handle(st, req).await) }
                });
                let _ = http1::Builder::new()
                    .keep_alive(true)
                    .serve_connection(TokioIo::new(stream), svc)
                    .with_upgrades()
                    .await;
            });
        }
    });
    crate::log(&format!("loopback server on 127.0.0.1:{port} for {}", state.cfg.server));
    #[cfg(debug_assertions)]
    debug::start(&state);
    Ok(LoopbackServer { state })
}

// ---------------------------------------------------------------- responses

pub fn json_response(status: StatusCode, v: &Value) -> Response<Body> {
    let mut r = Response::new(full(v.to_string()));
    *r.status_mut() = status;
    r.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

pub fn error(status: StatusCode, code: &str, detail: &str) -> Response<Body> {
    json_response(status, &json!({ "detail": detail, "code": code }))
}

pub fn html(status: StatusCode, body: String) -> Response<Body> {
    let mut r = Response::new(full(body));
    *r.status_mut() = status;
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"),
    );
    r
}

pub fn redirect(to: &str) -> Response<Body> {
    let mut r = Response::new(empty());
    *r.status_mut() = StatusCode::FOUND;
    if let Ok(v) = HeaderValue::from_str(to) {
        r.headers_mut().insert(header::LOCATION, v);
    }
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

fn harden(mut r: Response<Body>) -> Response<Body> {
    let h = r.headers_mut();
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    if !h.contains_key("referrer-policy") {
        h.insert("referrer-policy", HeaderValue::from_static("same-origin"));
    }
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    r
}

// ---------------------------------------------------------------- the guard

fn header_str(req: &Request<Incoming>, name: header::HeaderName) -> Option<&str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

/// Host must be exactly 127.0.0.1:<port> (DNS rebinding)
fn host_ok(req: &Request<Incoming>, st: &State) -> bool {
    req.headers().get_all(header::HOST).iter().count() == 1 && header_str(req, header::HOST) == Some(st.host_header.as_str())
}

/// no Origin, or our own; no Sec-Fetch-Site, or same-origin / none
fn cross_site_reason(req: &Request<Incoming>, st: &State) -> Option<String> {
    if let Some(site) = req.headers().get("sec-fetch-site") {
        let s = site.to_str().unwrap_or("?").to_ascii_lowercase();
        if s != "same-origin" && s != "none" {
            return Some(format!("sec-fetch-site {s}"));
        }
    }
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        if origin.as_bytes() != st.origin.as_bytes() {
            return Some(format!(
                "origin {}",
                String::from_utf8_lossy(origin.as_bytes()).chars().take(100).collect::<String>()
            ));
        }
    }
    None
}

/// the per-launch session cookie, compared in constant time
fn has_session(req: &Request<Incoming>, st: &State) -> bool {
    let want = st.session.as_bytes();
    for v in req.headers().get_all(header::COOKIE) {
        let Ok(s) = v.to_str() else { continue };
        for part in s.split(';') {
            if let Some((k, val)) = part.trim().split_once('=') {
                if k == st.cookie_name && ct_eq(val.as_bytes(), want) {
                    return true;
                }
            }
        }
    }
    false
}

fn is_json(req: &Request<Incoming>) -> bool {
    header_str(req, header::CONTENT_TYPE)
        .map(|v| v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
        .unwrap_or(false)
}

/// read a small JSON body (the /desktop/* POSTs); the error is the answer to send
pub async fn read_json(req: Request<Incoming>) -> Result<Value, Box<Response<Body>>> {
    if !is_json(&req) {
        return Err(Box::new(error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Send JSON with content-type: application/json.",
        )));
    }
    let limited = http_body_util::Limited::new(req.into_body(), 64 * 1024);
    let bytes = match limited.collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => return Err(Box::new(error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "The request body is too large."))),
    };
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&bytes).map_err(|_| Box::new(error(StatusCode::BAD_REQUEST, "bad_json", "The request body must be JSON.")))
}

/// paths the server answers (proxied with the key)
pub fn is_proxied(path: &str) -> bool {
    path.starts_with("/api/")
        || path == "/collab"
        || path.starts_with("/collab/")
        || path == "/mcp"
        || path.starts_with("/mcp/")
        || path.starts_with("/transfer/")
}

// ---------------------------------------------------------------- routing

pub async fn handle(st: Arc<State>, req: Request<Incoming>) -> Response<Body> {
    harden(route(st, req).await)
}

async fn route(st: Arc<State>, req: Request<Incoming>) -> Response<Body> {
    if !host_ok(&req, &st) {
        return error(StatusCode::MISDIRECTED_REQUEST, "bad_host", "This address only answers the Orb Cut Lite app.");
    }
    let path = req.uri().path().to_string();
    if path == "/desktop/launch" {
        return launch(&st, &req);
    }
    if path == "/auth/callback" {
        return signin::callback(&st, req).await;
    }
    if let Some(why) = cross_site_reason(&req, &st) {
        crate::log(&format!("refused a cross-site request to {path} ({why})"));
        return error(StatusCode::FORBIDDEN, "cross_site", "Cross-site requests are not allowed.");
    }
    if !has_session(&req, &st) {
        return error(StatusCode::FORBIDDEN, "no_session", "This address only answers the Orb Cut Lite app.");
    }
    let method = req.method().clone();
    match (method.clone(), path.as_str()) {
        (Method::GET, "/desktop.json") => return info(&st),
        (Method::GET, "/desktop/signin") => {
            return if st.signed_in() {
                redirect("/")
            } else {
                html(StatusCode::OK, pages::signin_page(&st))
            };
        }
        (Method::POST, "/desktop/signin/start") => return signin::start(&st, req).await,
        (Method::POST, "/desktop/signin/cancel") => return signin::cancel(&st, req).await,
        (Method::GET, "/desktop/signin/status") => return signin::status(&st),
        (Method::POST, "/desktop/signout") => return signin::signout(&st, req).await,
        (Method::POST, "/desktop/open") => return open_external(&st, req).await,
        (Method::POST, "/desktop/downloads") => return downloads::start(&st, req).await,
        #[cfg(debug_assertions)]
        (Method::POST, "/desktop/debug/report") => return debug::report(&st, req).await,
        _ => {}
    }
    if let Some(rest) = path.strip_prefix("/desktop/downloads/") {
        return downloads::route(&st, &method, rest, req).await;
    }
    if path.starts_with("/desktop/") || path == "/desktop" {
        return error(StatusCode::NOT_FOUND, "not_found", "Not found.");
    }
    if is_proxied(&path) {
        if !st.signed_in() {
            return error(StatusCode::UNAUTHORIZED, "signed_out", "Orb Cut Lite for Mac is signed out.");
        }
        return proxy::handle(st, req).await;
    }
    if method != Method::GET && method != Method::HEAD {
        return error(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", "Not allowed.");
    }
    static_files::serve(&st, &req).await
}

/// `/desktop/launch?t=<token>`: the webview's first request; trades the one-time token for the
/// session cookie
fn launch(st: &State, req: &Request<Incoming>) -> Response<Body> {
    let given = req
        .uri()
        .query()
        .unwrap_or("")
        .split('&')
        .find_map(|kv| kv.strip_prefix("t="))
        .unwrap_or("")
        .to_string();
    let ok = {
        let mut slot = st.launch_token.lock().unwrap();
        match slot.as_deref() {
            Some(t) if !given.is_empty() && ct_eq(t.as_bytes(), given.as_bytes()) => {
                *slot = None;
                true
            }
            _ => false,
        }
    };
    #[cfg(debug_assertions)]
    let ok = ok || debug::take_launch_token(st, &given);
    if !ok {
        // a reload of the launch URL from the webview that already has the cookie
        if has_session(req, st) {
            return redirect("/");
        }
        crate::log("refused /desktop/launch: wrong or used token");
        return error(StatusCode::FORBIDDEN, "no_session", "This address only answers the Orb Cut Lite app.");
    }
    let mut r = redirect(if st.signed_in() { "/" } else { "/desktop/signin" });
    let cookie = format!("{}={}; Path=/; HttpOnly; SameSite=Strict", st.cookie_name, st.session);
    r.headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).expect("cookie is ascii"));
    r
}

/// `GET /desktop.json`: what the web app reads to know it runs in the Mac app
fn info(st: &State) -> Response<Body> {
    let account = st.credentials().map(|c| json!({ "email": c.email, "name": c.name, "key_name": c.key_name }));
    json_response(
        StatusCode::OK,
        &json!({
            "desktop": true,
            "platform": std::env::consts::OS,
            "app_version": st.cfg.app_version,
            "server": st.cfg.server,
            "account": account,
        }),
    )
}

/// `POST /desktop/open {url}`: an https URL (or the server's own origin) in the default browser
async fn open_external(st: &State, req: Request<Incoming>) -> Response<Body> {
    let body = match read_json(req).await {
        Ok(v) => v,
        Err(r) => return *r,
    };
    let Some(raw) = body.get("url").and_then(Value::as_str) else {
        return error(StatusCode::BAD_REQUEST, "bad_request", "url is required.");
    };
    if !external_url_allowed(raw, &st.cfg.server) {
        return error(StatusCode::BAD_REQUEST, "bad_request", "Only https links open in the browser.");
    }
    match st.host.open_url(raw) {
        Ok(()) => {
            let mut r = Response::new(empty());
            *r.status_mut() = StatusCode::NO_CONTENT;
            r
        }
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "open_failed", &format!("Could not open the browser: {e}")),
    }
}

/// https anywhere, or http to the configured server's origin (a local development server)
pub fn external_url_allowed(raw: &str, server: &str) -> bool {
    let Ok(u) = url::Url::parse(raw) else { return false };
    if !u.username().is_empty() || u.password().is_some() || u.host_str().is_none() {
        return false;
    }
    match u.scheme() {
        "https" => true,
        "http" => u.origin().ascii_serialization() == server,
        _ => false,
    }
}

#[cfg(test)]
mod tests;
