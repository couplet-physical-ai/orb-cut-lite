//! The reverse proxy to the server: `/api/*`, `/mcp`, `/transfer/*` over a pooled HTTP/1.1 client
//! (rustls with the bundled Mozilla roots: the macOS keychain is never read), and `/collab`
//! WebSocket upgrades tunnelled byte for byte.
//!
//! Requests lose everything browser- or loopback-specific (Origin, Referer, Cookie, Sec-Fetch-*,
//! a dev identity, forwarding and edge-identity headers) and gain the Mac's key. Answers lose
//! cookies and HSTS; a redirect to the platform's SSO (the edge did not accept the key on that
//! path) becomes a 401 JSON answer, and redirects to the server's own pages are made relative.
//!
//! The edge passes a Bearer key past SSO only under `/api/*`, so the webview's `/collab` upgrade
//! goes to the server's `/api/collab` alias (falling back to `/collab` for a server without it,
//! such as a local one).

use super::{error, Body, State};
use crate::settings::{CredentialSource, Credentials};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::Value;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const SMALL_CALL_TIMEOUT: Duration = Duration::from_secs(20);

pub struct Upstream {
    /// `https://host[:port]`
    pub origin: String,
    /// the Host header value
    pub authority: String,
    https: bool,
    host: String,
    port: u16,
    client: Client<HttpsConnector<HttpConnector>, Body>,
    tls: Arc<rustls::ClientConfig>,
}

fn tls_config() -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

impl Upstream {
    pub fn new(server: &str) -> Result<Self, String> {
        let u = url::Url::parse(server).map_err(|e| format!("bad server URL {server}: {e}"))?;
        let https = match u.scheme() {
            "https" => true,
            "http" => false,
            s => return Err(format!("unsupported scheme {s}")),
        };
        let host = u.host_str().ok_or("the server URL has no host")?.to_string();
        let port = u.port_or_known_default().ok_or("the server URL has no port")?;
        let authority = match u.port() {
            Some(p) => format!("{host}:{p}"),
            None => host.clone(),
        };
        let tls = Arc::new(tls_config()?);
        let mut http = HttpConnector::new();
        http.enforce_http(false);
        http.set_connect_timeout(Some(CONNECT_TIMEOUT));
        http.set_nodelay(true);
        let connector = HttpsConnectorBuilder::new()
            .with_tls_config((*tls).clone())
            .https_or_http()
            .enable_http1()
            .wrap_connector(http);
        let client = Client::builder(TokioExecutor::new())
            .pool_idle_timeout(Duration::from_secs(60))
            .pool_max_idle_per_host(16)
            .build(connector);
        Ok(Upstream {
            origin: u.origin().ascii_serialization(),
            authority,
            https,
            host,
            port,
            client,
            tls,
        })
    }

    pub fn uri(&self, path_and_query: &str) -> Uri {
        format!("{}{}", self.origin, path_and_query).parse().unwrap_or_else(|_| Uri::from_static("/"))
    }

    pub async fn send(&self, req: Request<Body>) -> Result<Response<Incoming>, String> {
        self.client.request(req).await.map_err(|e| {
            use std::error::Error;
            let mut msg = e.to_string();
            let mut src = e.source();
            while let Some(s) = src {
                msg.push_str(": ");
                msg.push_str(&s.to_string());
                src = s.source();
            }
            msg
        })
    }

    /// a request the app makes for itself (no webview headers)
    fn own_request(&self, method: Method, path: &str, creds: Option<&Credentials>, body: Body, json: bool) -> Request<Body> {
        let mut r = Request::new(body);
        *r.method_mut() = method;
        *r.uri_mut() = self.uri(path);
        let h = r.headers_mut();
        h.insert(
            header::HOST,
            HeaderValue::from_str(&self.authority).unwrap_or(HeaderValue::from_static("localhost")),
        );
        h.insert(
            header::USER_AGENT,
            HeaderValue::from_str(&user_agent()).unwrap_or(HeaderValue::from_static("orb-cut-lite-desktop")),
        );
        h.insert(header::ACCEPT, HeaderValue::from_static("application/json"));
        if json {
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        if let Some(c) = creds {
            apply_auth(h, c);
        }
        r
    }

    /// GET `path` as the account; the status, or None when the server cannot be reached
    pub async fn get_status(&self, path: &str, creds: &Credentials) -> Option<StatusCode> {
        let req = self.own_request(Method::GET, path, Some(creds), super::empty(), false);
        match tokio::time::timeout(SMALL_CALL_TIMEOUT, self.send(req)).await {
            Ok(Ok(r)) => Some(r.status()),
            _ => None,
        }
    }

    /// a small JSON call the app makes for itself: (status, body)
    pub async fn call_json(&self, method: Method, path: &str, creds: Option<&Credentials>, body: Option<&Value>) -> Result<(StatusCode, Value), String> {
        let b = match body {
            Some(v) => super::full(v.to_string()),
            None => super::empty(),
        };
        let req = self.own_request(method, path, creds, b, body.is_some());
        let resp = tokio::time::timeout(SMALL_CALL_TIMEOUT, self.send(req))
            .await
            .map_err(|_| "the server did not answer in time".to_string())??;
        let status = resp.status();
        let bytes = http_body_util::Limited::new(resp.into_body(), 1024 * 1024)
            .collect()
            .await
            .map_err(|e| e.to_string())?
            .to_bytes();
        let v = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        Ok((status, v))
    }

    /// GET `path` with the account's key and a fixed set of headers (cache fills, downloads)
    pub async fn get_raw(&self, method: Method, path: &str, creds: &Credentials) -> Result<Response<Incoming>, String> {
        let mut req = self.own_request(method, path, Some(creds), super::empty(), false);
        req.headers_mut().insert(header::ACCEPT, HeaderValue::from_static("*/*"));
        req.headers_mut().insert(header::ACCEPT_ENCODING, HeaderValue::from_static("identity"));
        tokio::time::timeout(CONNECT_TIMEOUT * 2, self.send(req))
            .await
            .map_err(|_| "the server did not answer in time".to_string())?
    }

    async fn connect_raw(&self) -> io::Result<Conn> {
        let tcp = tokio::time::timeout(
            CONNECT_TIMEOUT,
            TcpStream::connect((self.host.trim_matches(|c| c == '[' || c == ']'), self.port)),
        )
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "connect timed out"))??;
        tcp.set_nodelay(true)?;
        if !self.https {
            return Ok(Conn::Plain(tcp));
        }
        let mut cfg = (*self.tls).clone();
        cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
        let connector = tokio_rustls::TlsConnector::from(Arc::new(cfg));
        let name = rustls::pki_types::ServerName::try_from(self.host.trim_matches(|c| c == '[' || c == ']').to_string())
            .map_err(|e| io::Error::other(e.to_string()))?;
        let tls = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(name, tcp))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "TLS handshake timed out"))??;
        Ok(Conn::Tls(Box::new(tls)))
    }

    /// open a WebSocket upgrade to `path_and_query` on a fresh connection
    async fn ws_connect(&self, path_and_query: &str, down: &HeaderMap, creds: &Credentials) -> Result<WsAttempt, String> {
        let conn = self.connect_raw().await.map_err(|e| e.to_string())?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake::<_, Body>(TokioIo::new(conn))
            .await
            .map_err(|e| e.to_string())?;
        tokio::spawn(async move {
            let _ = connection.with_upgrades().await;
        });
        let mut req = Request::new(super::empty());
        *req.uri_mut() = path_and_query.parse().map_err(|_| "bad path".to_string())?;
        let h = req.headers_mut();
        h.insert(header::HOST, HeaderValue::from_str(&self.authority).map_err(|e| e.to_string())?);
        h.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        h.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        for name in [
            "sec-websocket-key",
            "sec-websocket-version",
            "sec-websocket-protocol",
            "sec-websocket-extensions",
            "user-agent",
        ] {
            if let Some(v) = down.get(name) {
                h.insert(HeaderName::from_static(name), v.clone());
            }
        }
        apply_auth(h, creds);
        let resp = tokio::time::timeout(CONNECT_TIMEOUT, sender.send_request(req))
            .await
            .map_err(|_| "the server did not answer the upgrade in time".to_string())?
            .map_err(|e| e.to_string())?;
        if resp.status() == StatusCode::SWITCHING_PROTOCOLS {
            let headers = resp.headers().clone();
            let upgraded = hyper::upgrade::on(resp).await.map_err(|e| e.to_string())?;
            return Ok(WsAttempt::Upgraded { headers, upgraded });
        }
        Ok(WsAttempt::Refused(resp))
    }
}

pub fn user_agent() -> String {
    format!("OrbCutLiteDesktop/{} ({})", env!("CARGO_PKG_VERSION"), std::env::consts::OS)
}

enum WsAttempt {
    Upgraded { headers: HeaderMap, upgraded: hyper::upgrade::Upgraded },
    Refused(Response<Incoming>),
}

/// a plain or TLS connection for the WebSocket tunnel
enum Conn {
    Plain(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
}

impl AsyncRead for Conn {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Conn::Plain(s) => Pin::new(s).poll_read(cx, buf),
            Conn::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Conn {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Conn::Plain(s) => Pin::new(s).poll_write(cx, buf),
            Conn::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Conn::Plain(s) => Pin::new(s).poll_flush(cx),
            Conn::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Conn::Plain(s) => Pin::new(s).poll_shutdown(cx),
            Conn::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

/// the account's credential on an upstream request
pub fn apply_auth(h: &mut HeaderMap, c: &Credentials) {
    match c.source {
        CredentialSource::DevUser => {
            if let Ok(v) = HeaderValue::from_str(&c.email) {
                h.insert("x-dev-user", v);
            }
        }
        _ => {
            if let Ok(mut v) = HeaderValue::from_str(&format!("Bearer {}", c.secret)) {
                v.set_sensitive(true);
                h.insert(header::AUTHORIZATION, v);
            }
        }
    }
}

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// request headers that never leave the Mac: browser context, loopback cookies, identities
fn drop_request_header(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
        || matches!(
            name,
            "host" | "origin" | "referer" | "cookie" | "authorization" | "x-dev-user" | "forwarded" | "x-real-ip" | "x-ocl-internal-caller" | "dnt"
        )
        || name.starts_with("sec-fetch-")
        || name.starts_with("x-forwarded-")
        || name.starts_with("x-auth-request-")
}

fn connection_listed(h: &HeaderMap) -> Vec<String> {
    h.get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(',').map(|s| s.trim().to_ascii_lowercase()))
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn request_headers(down: &HeaderMap, up: &Upstream, creds: &Credentials) -> HeaderMap {
    let listed = connection_listed(down);
    let mut h = HeaderMap::new();
    for (name, value) in down.iter() {
        let n = name.as_str();
        if drop_request_header(n) || listed.iter().any(|l| l == n) {
            continue;
        }
        h.append(name.clone(), value.clone());
    }
    h.insert(
        header::HOST,
        HeaderValue::from_str(&up.authority).unwrap_or(HeaderValue::from_static("localhost")),
    );
    apply_auth(&mut h, creds);
    h
}

/// true for a redirect to the platform's sign-in (the edge did not take the key on this path)
fn is_sso_redirect(status: StatusCode, h: &HeaderMap) -> bool {
    if !status.is_redirection() {
        return false;
    }
    let Some(loc) = h.get(header::LOCATION).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    match url::Url::parse(loc) {
        Ok(u) => u.path().starts_with("/oauth2/") || u.host_str().map(|h| h.starts_with("auth.")).unwrap_or(false),
        Err(_) => loc.starts_with("/oauth2/"),
    }
}

/// the server's answer, made safe for the loopback origin
pub fn response_from_upstream(st: &State, resp: Response<Incoming>, path: &str) -> Response<Body> {
    let status = resp.status();
    if is_sso_redirect(status, resp.headers()) {
        crate::log(&format!("the server's edge asked for a browser sign-in on {path}"));
        return error(StatusCode::UNAUTHORIZED, "unauthenticated", "The server did not accept this Mac's key here.");
    }
    let (parts, body) = resp.into_parts();
    let listed = connection_listed(&parts.headers);
    let mut out = Response::new(body.map_err(io::Error::other).boxed());
    *out.status_mut() = status;
    let h = out.headers_mut();
    for (name, value) in parts.headers.iter() {
        let n = name.as_str();
        if HOP_BY_HOP.contains(&n) || listed.iter().any(|l| l == n) || matches!(n, "set-cookie" | "strict-transport-security" | "alt-svc" | "x-frame-options") {
            continue;
        }
        if name == header::LOCATION {
            if let Some(rel) = value.to_str().ok().and_then(|v| relative_location(v, &st.upstream.origin)) {
                if let Ok(v) = HeaderValue::from_str(&rel) {
                    h.append(name.clone(), v);
                }
                continue;
            }
        }
        h.append(name.clone(), value.clone());
    }
    out
}

/// `https://server/x?y` -> `/x?y` (the webview stays on the loopback origin)
fn relative_location(loc: &str, origin: &str) -> Option<String> {
    let u = url::Url::parse(loc).ok()?;
    if u.origin().ascii_serialization() != origin {
        return None;
    }
    let mut s = u.path().to_string();
    if let Some(q) = u.query() {
        s.push('?');
        s.push_str(q);
    }
    Some(s)
}

fn is_ws_upgrade(req: &Request<Incoming>) -> bool {
    req.headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false)
}

fn path_and_query(req: &Request<Incoming>) -> String {
    req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into())
}

/// a proxied path (`super::is_proxied`), signed in
pub async fn handle(st: Arc<State>, req: Request<Incoming>) -> Response<Body> {
    let Some(creds) = st.credentials() else {
        return error(StatusCode::UNAUTHORIZED, "signed_out", "Orb Cut Lite for Mac is signed out.");
    };
    if is_ws_upgrade(&req) {
        return websocket(&st, req, creds).await;
    }
    if req.method() == Method::GET && super::cache::cacheable(req.uri()) {
        return super::cache::serve(&st, req, creds).await;
    }
    forward(&st, req, &creds).await
}

/// pass one request through, streaming both ways
pub async fn forward(st: &Arc<State>, req: Request<Incoming>, creds: &Credentials) -> Response<Body> {
    let pq = path_and_query(&req);
    let path = req.uri().path().to_string();
    let (parts, body) = req.into_parts();
    let mut up = Request::new(body.map_err(io::Error::other).boxed());
    *up.method_mut() = parts.method.clone();
    *up.uri_mut() = st.upstream.uri(&pq);
    *up.headers_mut() = request_headers(&parts.headers, &st.upstream, creds);
    match st.upstream.send(up).await {
        Ok(resp) => {
            if resp.status() == StatusCode::UNAUTHORIZED && path.starts_with("/api/") {
                st.check_key_after_401();
            }
            response_from_upstream(st, resp, &path)
        }
        Err(e) => {
            crate::log(&format!("{} {path}: the server could not be reached: {e}", parts.method));
            error(
                StatusCode::BAD_GATEWAY,
                "upstream_unreachable",
                &format!("Orb Cut Lite can't reach {} right now.", st.cfg.server),
            )
        }
    }
}

/// `/collab` (and `/api/collab`) WebSocket: tunnel the upgrade to the server
async fn websocket(st: &Arc<State>, mut req: Request<Incoming>, creds: Credentials) -> Response<Body> {
    let pq = path_and_query(&req);
    let path = req.uri().path().to_string();
    let candidates: Vec<String> = if path == "/collab" || path.starts_with("/collab/") {
        vec![format!("/api{pq}"), pq.clone()]
    } else {
        vec![pq.clone()]
    };
    let down_upgrade = hyper::upgrade::on(&mut req);
    let mut last_err = String::new();
    for (i, p) in candidates.iter().enumerate() {
        let more = i + 1 < candidates.len();
        match st.upstream.ws_connect(p, req.headers(), &creds).await {
            Ok(WsAttempt::Upgraded { headers, upgraded }) => {
                let shown = p.split('?').next().unwrap_or("").to_string();
                crate::log(&format!("websocket {} -> {shown}", path));
                tokio::spawn(async move {
                    match down_upgrade.await {
                        Ok(down) => {
                            let mut d = TokioIo::new(down);
                            let mut u = TokioIo::new(upgraded);
                            let _ = tokio::io::copy_bidirectional(&mut d, &mut u).await;
                        }
                        Err(e) => crate::log(&format!("websocket: the webview side did not upgrade: {e}")),
                    }
                });
                let mut r = Response::new(super::empty());
                *r.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
                let h = r.headers_mut();
                h.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
                h.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
                for name in ["sec-websocket-accept", "sec-websocket-protocol", "sec-websocket-extensions"] {
                    if let Some(v) = headers.get(name) {
                        h.insert(HeaderName::from_static(name), v.clone());
                    }
                }
                return r;
            }
            Ok(WsAttempt::Refused(resp)) => {
                let status = resp.status();
                // a server without /api/collab (404 / the socket dropped: 502) or behind an edge that
                // wants SSO there: try the next path
                if more && (matches!(status.as_u16(), 404 | 502 | 503) || is_sso_redirect(status, resp.headers())) {
                    last_err = format!("{p}: {status}");
                    continue;
                }
                if status == StatusCode::UNAUTHORIZED {
                    st.check_key_after_401();
                }
                return response_from_upstream(st, resp, &path);
            }
            Err(e) => {
                last_err = format!("{p}: {e}");
                if more {
                    continue;
                }
            }
        }
    }
    crate::log(&format!("websocket {path}: the server refused or could not be reached ({last_err})"));
    error(
        StatusCode::BAD_GATEWAY,
        "upstream_unreachable",
        &format!("Orb Cut Lite can't reach {} right now.", st.cfg.server),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_browser_and_identity_headers() {
        let up = Upstream::new("https://ocl.example.com").unwrap();
        let mut down = HeaderMap::new();
        for (k, v) in [
            ("host", "127.0.0.1:5555"),
            ("origin", "http://127.0.0.1:5555"),
            ("referer", "http://127.0.0.1:5555/c/x"),
            ("cookie", "ocl_desktop_5555=secret"),
            ("authorization", "Bearer forged"),
            ("x-dev-user", "mallory@exowatt.com"),
            ("x-auth-request-email", "mallory@exowatt.com"),
            ("x-forwarded-for", "1.2.3.4"),
            ("sec-fetch-site", "same-origin"),
            ("x-ocl-internal-caller", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            ("connection", "keep-alive, x-drop-me"),
            ("x-drop-me", "1"),
            ("range", "bytes=0-99"),
            ("content-type", "application/json"),
        ] {
            down.append(HeaderName::from_static(k), HeaderValue::from_static(v));
        }
        let c = Credentials {
            server: "https://ocl.example.com".into(),
            email: "a@exowatt.com".into(),
            name: "A".into(),
            key_id: String::new(),
            key_name: String::new(),
            secret: "ocl_testtesttesttesttesttest".into(),
            source: CredentialSource::SignedIn,
        };
        let h = request_headers(&down, &up, &c);
        assert_eq!(h.get("host").unwrap(), "ocl.example.com");
        assert_eq!(h.get("authorization").unwrap(), "Bearer ocl_testtesttesttesttesttest");
        assert_eq!(h.get("range").unwrap(), "bytes=0-99");
        assert_eq!(h.get("content-type").unwrap(), "application/json");
        for gone in [
            "origin",
            "referer",
            "cookie",
            "x-dev-user",
            "x-auth-request-email",
            "x-forwarded-for",
            "sec-fetch-site",
            "x-ocl-internal-caller",
            "connection",
            "x-drop-me",
        ] {
            assert!(h.get(gone).is_none(), "{gone} must not be forwarded");
        }
    }

    #[test]
    fn relative_locations() {
        assert_eq!(
            relative_location("https://s.example.com/c/1?x=2", "https://s.example.com").as_deref(),
            Some("/c/1?x=2")
        );
        assert_eq!(relative_location("https://other.example.com/c/1", "https://s.example.com"), None);
    }

    #[test]
    fn sso_redirects_are_recognised() {
        let mut h = HeaderMap::new();
        h.insert(header::LOCATION, HeaderValue::from_static("https://auth.apps.exowatt.com/oauth2/start?rd=x"));
        assert!(is_sso_redirect(StatusCode::FOUND, &h));
        assert!(!is_sso_redirect(StatusCode::OK, &h));
        h.insert(header::LOCATION, HeaderValue::from_static("/c/abc"));
        assert!(!is_sso_redirect(StatusCode::FOUND, &h));
    }
}
