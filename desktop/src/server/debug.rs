//! Debug builds only (this module is compiled out of release builds): a harness for testing the
//! real app window from scripts, switched on by `OCL_DESKTOP_DEBUG_DIR=<folder>`.
//!
//! - `<folder>/launch-url`: a one-time launch URL for a test browser (a second session client of
//!   the loopback, e.g. an offscreen WKWebView taking screenshots); a fresh one is written after
//!   each use. Mode 0600.
//! - `<folder>/eval.js`: JavaScript the app runs in its main window when the file appears (then
//!   deletes it): `crate::debug_eval_loop`.
//! - `<folder>/opened-urls`: URLs the app would open in the browser (the sign-in's connect page),
//!   one per line, instead of opening Safari: the test plays the browser (`crate::TauriHost`).
//! - `POST /desktop/debug/report` (same guard as every loopback request): the page's JSON body is
//!   appended to `<folder>/reports.jsonl`, so scripts can read what the window saw.

use super::{error, json_response, read_json, Body, State};
use crate::secret::{ct_eq, random_token};
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use serde_json::json;
use std::io::Write;
use std::sync::Arc;

fn write_launch_url(st: &State) {
    let Some(dir) = &st.cfg.debug_dir else { return };
    let t = random_token(32);
    *st.debug_launch_token.lock().unwrap() = Some(t.clone());
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("launch-url");
    let _ = std::fs::remove_file(&path);
    #[cfg(unix)]
    let f = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)
    };
    #[cfg(not(unix))]
    let f = std::fs::OpenOptions::new().write(true).create_new(true).open(&path);
    if let Ok(mut f) = f {
        let _ = writeln!(f, "{}/desktop/launch?t={t}", st.origin);
    }
}

pub fn start(st: &Arc<State>) {
    if st.cfg.debug_dir.is_some() {
        crate::log("DEBUG HARNESS ON (OCL_DESKTOP_DEBUG_DIR): test-browser launch URL, eval.js, /desktop/debug/report");
        write_launch_url(st);
    }
}

/// the test browser's one-time launch token (then a new one is written)
pub fn take_launch_token(st: &State, given: &str) -> bool {
    let ok = {
        let mut slot = st.debug_launch_token.lock().unwrap();
        match slot.as_deref() {
            Some(t) if !given.is_empty() && ct_eq(t.as_bytes(), given.as_bytes()) => {
                *slot = None;
                true
            }
            _ => false,
        }
    };
    if ok {
        crate::log("debug: a test browser joined the session");
        write_launch_url(st);
    }
    ok
}

pub async fn report(st: &Arc<State>, req: Request<Incoming>) -> Response<Body> {
    let Some(dir) = st.cfg.debug_dir.clone() else {
        return error(StatusCode::NOT_FOUND, "not_found", "Not found.");
    };
    let body = match read_json(req).await {
        Ok(v) => v,
        Err(r) => return *r,
    };
    let line = json!({ "at": crate::log_time(), "report": body }).to_string();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("reports.jsonl")) {
        let _ = writeln!(f, "{line}");
    }
    json_response(StatusCode::OK, &json!({ "ok": true }))
}
