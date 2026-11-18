//! Sign in through the browser (no SSO inside the webview), and sign out.
//!
//! 1. `POST /desktop/signin/start` (the sign-in page's button): a fresh `state` and PKCE
//!    `verifier`; the system browser opens `<server>/desktop/connect?state&port&challenge&device`.
//! 2. The person confirms there; the server redirects the browser to
//!    `http://127.0.0.1:<port>/auth/callback?code&state` (a one-time code, 120 s).
//! 3. `/auth/callback` checks `state` against the sign-in in progress (constant time, single use,
//!    10 minutes at most), then exchanges the code with the verifier at
//!    `POST <server>/api/desktop/exchange` for a personal key named "Orb Cut Lite for Mac
//!    (<device>)". The key goes into credentials.json (0600) and never into a URL, the browser or
//!    the webview.
//!
//! Sign out (`POST /desktop/signout`, or the app menu) revokes the key on the server
//! (`DELETE /api/keys/self`, best effort), deletes credentials.json and the account's media cache.

use super::{error, html, json_response, pages, read_json, Body, State};
use crate::secret::{ct_eq, pkce_challenge, random_token};
use crate::settings::{save_credentials, CredentialSource, Credentials};
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

const PENDING_FOR: Duration = Duration::from_secs(600);

#[derive(Default)]
pub struct SigninState {
    pending: Option<Pending>,
    status: Status,
    error: Option<String>,
}

struct Pending {
    state: String,
    verifier: String,
    at: Instant,
}

#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
enum Status {
    #[default]
    Idle,
    Waiting,
    Error,
}

/// the device name as the server accepts it: printable, at most 64 characters
pub fn clean_device(raw: &str) -> String {
    let s: String = raw.chars().filter(|c| !c.is_control()).collect();
    let s = s.trim();
    let mut out: String = s.chars().take(64).collect();
    if out.trim().is_empty() {
        out = "Mac".into();
    }
    out.trim().to_string()
}

fn enc(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

/// `POST /desktop/signin/start` -> {connect_url}; opens the browser
pub async fn start(st: &Arc<State>, req: Request<Incoming>) -> Response<Body> {
    if let Err(r) = read_json(req).await {
        return *r;
    }
    if st.signed_in() {
        return error(StatusCode::CONFLICT, "signed_in", "Orb Cut Lite for Mac is already signed in.");
    }
    let state = random_token(32);
    let verifier = random_token(48);
    let challenge = pkce_challenge(&verifier);
    let device = clean_device(&st.host.device_name());
    let url = format!(
        "{}/desktop/connect?state={}&port={}&challenge={}&device={}",
        st.cfg.server,
        enc(&state),
        st.port,
        enc(&challenge),
        enc(&device)
    );
    {
        let mut g = st.signin.lock().unwrap();
        g.pending = Some(Pending {
            state,
            verifier,
            at: Instant::now(),
        });
        g.status = Status::Waiting;
        g.error = None;
    }
    if let Err(e) = st.host.open_url(&url) {
        let mut g = st.signin.lock().unwrap();
        g.status = Status::Error;
        g.error = Some(format!("Could not open the browser: {e}"));
    }
    crate::log("sign-in: opened the browser");
    json_response(StatusCode::OK, &json!({ "connect_url": url }))
}

/// `POST /desktop/signin/cancel`
pub async fn cancel(st: &Arc<State>, req: Request<Incoming>) -> Response<Body> {
    if let Err(r) = read_json(req).await {
        return *r;
    }
    let mut g = st.signin.lock().unwrap();
    g.pending = None;
    g.status = Status::Idle;
    g.error = None;
    json_response(StatusCode::OK, &json!({ "ok": true }))
}

/// `GET /desktop/signin/status`
pub fn status(st: &Arc<State>) -> Response<Body> {
    let signed_in = st.signed_in();
    let g = st.signin.lock().unwrap();
    let state = if signed_in {
        "signed_in"
    } else {
        match g.status {
            Status::Idle => "signed_out",
            Status::Waiting => "waiting",
            Status::Error => "error",
        }
    };
    json_response(StatusCode::OK, &json!({ "state": state, "error": g.error, "server": st.cfg.server }))
}

fn query_param(req: &Request<Incoming>, name: &str) -> Option<String> {
    let q = req.uri().query()?;
    url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

/// `GET /auth/callback?code&state` (or `?error=cancelled&state`), opened by the system browser
pub async fn callback(st: &Arc<State>, req: Request<Incoming>) -> Response<Body> {
    if req.method() != Method::GET {
        return error(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", "Not allowed.");
    }
    let given_state = query_param(&req, "state").unwrap_or_default();
    let pending = {
        let mut g = st.signin.lock().unwrap();
        let matches = g
            .pending
            .as_ref()
            .map(|p| p.at.elapsed() < PENDING_FOR && !given_state.is_empty() && ct_eq(p.state.as_bytes(), given_state.as_bytes()))
            .unwrap_or(false);
        if matches {
            g.pending.take()
        } else {
            None
        }
    };
    let Some(pending) = pending else {
        crate::log("sign-in: refused a callback that does not match the sign-in in progress");
        return html(
            StatusCode::BAD_REQUEST,
            pages::callback_page(
                false,
                "This sign-in link is not for the sign-in in progress",
                "Start signing in again from Orb Cut Lite.",
            ),
        );
    };
    if query_param(&req, "error").is_some() {
        set_error(st, "Sign-in was cancelled in the browser.");
        return html(
            StatusCode::OK,
            pages::callback_page(false, "Sign-in cancelled", "You can close this tab. Orb Cut Lite stays signed out."),
        );
    }
    let code = query_param(&req, "code").unwrap_or_default();
    if code.len() != 43 || !code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        set_error(st, "The browser returned an incomplete sign-in.");
        return html(
            StatusCode::BAD_REQUEST,
            pages::callback_page(false, "That did not work", "The sign-in link was incomplete. Start again from Orb Cut Lite."),
        );
    }
    match exchange(st, &code, &pending).await {
        Ok(c) => {
            let name = c.name.clone();
            crate::log(&format!("sign-in: signed in as {} ({})", c.email, c.key_name));
            {
                let mut g = st.signin.lock().unwrap();
                g.status = Status::Idle;
                g.error = None;
            }
            st.host.signed_in();
            html(
                StatusCode::OK,
                pages::callback_page(true, &format!("Signed in as {name}"), "Orb Cut Lite is ready: go back to the app."),
            )
        }
        Err(msg) => {
            crate::log(&format!("sign-in: the exchange failed: {msg}"));
            set_error(st, &msg);
            html(StatusCode::BAD_GATEWAY, pages::callback_page(false, "That did not work", &msg))
        }
    }
}

fn set_error(st: &State, msg: &str) {
    let mut g = st.signin.lock().unwrap();
    g.status = Status::Error;
    g.error = Some(msg.to_string());
}

/// trade the code (+ state + verifier) for the key, store it
async fn exchange(st: &Arc<State>, code: &str, p: &Pending) -> Result<Credentials, String> {
    let body = json!({ "code": code, "state": p.state, "verifier": p.verifier });
    let (status, v) = st
        .upstream
        .call_json(Method::POST, "/api/desktop/exchange", None, Some(&body))
        .await
        .map_err(|e| format!("Orb Cut Lite could not reach {}: {e}", st.cfg.server))?;
    if !status.is_success() {
        let detail = v.get("detail").and_then(Value::as_str).unwrap_or("The server refused the sign-in.");
        return Err(format!("{detail} ({status})"));
    }
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let secret = s("secret");
    if !secret.starts_with("ocl_") {
        return Err("The server's answer had no key.".into());
    }
    let key = v.get("key").cloned().unwrap_or(Value::Null);
    let c = Credentials {
        server: st.cfg.server.clone(),
        email: s("email"),
        name: s("name"),
        key_id: key.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
        key_name: key.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
        secret,
        source: CredentialSource::SignedIn,
    };
    save_credentials(&st.cfg.data_dir, &c).map_err(|e| format!("Could not save the key: {e}"))?;
    *st.creds.write().unwrap() = Some(c.clone());
    Ok(c)
}

/// sign out: revoke on the server (keys this Mac minted only), forget locally; true when revoked
pub async fn sign_out(st: &Arc<State>) -> bool {
    let Some(c) = st.creds.write().unwrap().take() else { return false };
    let mut revoked = false;
    if c.source == CredentialSource::SignedIn {
        match st.upstream.call_json(Method::DELETE, "/api/keys/self", Some(&c), None).await {
            Ok((s, _)) if s.is_success() => revoked = true,
            Ok((s, _)) => crate::log(&format!("sign-out: the server answered {s} to revoking the key")),
            Err(e) => crate::log(&format!("sign-out: could not revoke the key on the server: {e}")),
        }
        if let Err(e) = crate::settings::delete_credentials(&st.cfg.data_dir) {
            crate::log(&format!("sign-out: could not delete the credentials file: {e}"));
        }
    }
    st.cache.purge_account(&c.server, &c.email);
    {
        let mut g = st.signin.lock().unwrap();
        g.pending = None;
        g.status = Status::Idle;
        g.error = None;
    }
    crate::log(&format!("signed out {} (revoked on the server: {revoked})", c.email));
    revoked
}

/// `POST /desktop/signout` -> {ok, revoked}; the web app then loads /desktop/signin
pub async fn signout(st: &Arc<State>, req: Request<Incoming>) -> Response<Body> {
    if let Err(r) = read_json(req).await {
        return *r;
    }
    let revoked = sign_out(st).await;
    json_response(StatusCode::OK, &json!({ "ok": true, "revoked": revoked }))
}

/// debug credentials: learn the account's email and name from `GET /api/me`
pub async fn fill_identity(st: &Arc<State>) {
    let Some(c) = st.credentials() else { return };
    match st.upstream.call_json(Method::GET, "/api/me", Some(&c), None).await {
        Ok((s, v)) if s.is_success() => {
            let mut g = st.creds.write().unwrap();
            if let Some(cur) = g.as_mut() {
                cur.email = v.get("email").and_then(Value::as_str).unwrap_or(&cur.email).to_string();
                cur.name = v.get("name").and_then(Value::as_str).unwrap_or(&cur.name).to_string();
                crate::log(&format!("debug credentials: {} ({})", cur.email, cur.key_name));
            }
        }
        Ok((s, _)) => crate::log(&format!("debug credentials: /api/me answered {s}")),
        Err(e) => crate::log(&format!("debug credentials: /api/me failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_names() {
        assert_eq!(clean_device("Felipe’s Mac mini"), "Felipe’s Mac mini");
        assert_eq!(clean_device("  a\u{7}b \n"), "ab");
        assert_eq!(clean_device(""), "Mac");
        assert_eq!(clean_device(&"x".repeat(100)).chars().count(), 64);
    }
}
