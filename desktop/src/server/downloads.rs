//! `/desktop/downloads`: exports and media saved into ~/Downloads by the app itself (streamed from
//! the server with the Mac's key), with progress the web app polls and "Reveal in Finder".
//!
//! Only same-origin paths under `/api/renders/` and `/api/media/` can be downloaded: the endpoint
//! cannot be used to fetch arbitrary URLs. File names are sanitised and made unique (`x (2).mp4`).

use super::{error, json_response, read_json, Body, State};
use crate::secret::random_token;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;

#[derive(Clone)]
struct Download {
    id: String,
    name: String,
    file_name: String,
    path: PathBuf,
    state: &'static str,
    received: u64,
    total: Option<u64>,
    error: Option<String>,
}

#[derive(Default)]
pub struct Downloads {
    items: Mutex<HashMap<String, Download>>,
}

impl Downloads {
    fn update(&self, id: &str, f: impl FnOnce(&mut Download)) {
        if let Some(d) = self.items.lock().unwrap().get_mut(id) {
            f(d);
        }
    }
    fn get(&self, id: &str) -> Option<Download> {
        self.items.lock().unwrap().get(id).cloned()
    }
}

/// a safe file name: the last path component, no control characters, no leading dots
pub fn sanitize_name(raw: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let mut s: String = last.chars().map(|c| if c.is_control() || c == ':' { '_' } else { c }).collect();
    s = s.trim().trim_start_matches('.').trim().to_string();
    if s.len() > 180 {
        let mut cut = 180;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        s.truncate(cut);
    }
    if s.is_empty() {
        "download".into()
    } else {
        s
    }
}

/// create `dir/name`, or `name (2).ext`, … exclusively (never overwrites)
pub fn create_unique(dir: &Path, name: &str) -> std::io::Result<(PathBuf, std::fs::File)> {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    for n in 1..1000 {
        let candidate = if n == 1 { name.to_string() } else { format!("{stem} ({n}){ext}") };
        let p = dir.join(&candidate);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(f) => return Ok((p, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::other("too many files with that name"))
}

/// a same-origin path the app may download for the person
pub fn download_path_allowed(url: &str) -> bool {
    (url.starts_with("/api/renders/") || url.starts_with("/api/media/"))
        && !url.contains("..")
        && !url.contains('\\')
        && !url.contains("//")
        && url
            .parse::<hyper::Uri>()
            .map(|u| u.scheme().is_none() && u.authority().is_none())
            .unwrap_or(false)
}

/// `POST /desktop/downloads {url, name}` -> 201 {id}
pub async fn start(st: &Arc<State>, req: Request<Incoming>) -> Response<Body> {
    let body = match read_json(req).await {
        Ok(v) => v,
        Err(r) => return *r,
    };
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    if !download_path_allowed(&url) {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "Only exports and media of this server can be downloaded.",
        );
    }
    let Some(creds) = st.credentials() else {
        return error(StatusCode::UNAUTHORIZED, "signed_out", "Orb Cut Lite for Mac is signed out.");
    };
    let name = sanitize_name(body.get("name").and_then(Value::as_str).unwrap_or(""));
    let dir = st.cfg.downloads_dir.clone();
    let _ = std::fs::create_dir_all(&dir);
    let (path, file) = match create_unique(&dir, &name) {
        Ok(x) => x,
        Err(e) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "download_failed",
                &format!("Could not create the file in Downloads: {e}"),
            )
        }
    };
    let id = random_token(12);
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or(&name).to_string();
    st.downloads.items.lock().unwrap().insert(
        id.clone(),
        Download {
            id: id.clone(),
            name: name.clone(),
            file_name,
            path: path.clone(),
            state: "running",
            received: 0,
            total: None,
            error: None,
        },
    );
    let st2 = st.clone();
    let id2 = id.clone();
    tokio::spawn(async move {
        let result = run(&st2, &id2, &url, &creds, tokio::fs::File::from_std(file)).await;
        match result {
            Ok(n) => {
                crate::log(&format!("download: saved {} ({n} bytes)", path.display()));
                st2.downloads.update(&id2, |d| d.state = "done");
            }
            Err(e) => {
                let _ = std::fs::remove_file(&path);
                crate::log(&format!("download {url} failed: {e}"));
                st2.downloads.update(&id2, |d| {
                    d.state = "failed";
                    d.error = Some(e);
                });
            }
        }
    });
    json_response(StatusCode::CREATED, &json!({ "id": id }))
}

async fn run(st: &Arc<State>, id: &str, url: &str, creds: &crate::settings::Credentials, mut file: tokio::fs::File) -> Result<u64, String> {
    let resp = st.upstream.get_raw(Method::GET, url, creds).await?;
    if resp.status() != StatusCode::OK {
        if resp.status() == StatusCode::UNAUTHORIZED {
            st.check_key_after_401();
        }
        return Err(format!("The server answered {}.", resp.status()));
    }
    let total = resp
        .headers()
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    st.downloads.update(id, |d| d.total = total);
    let mut body = resp.into_body();
    let mut got: u64 = 0;
    let mut last_report = 0u64;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|e| format!("The download was interrupted: {e}"))?;
        if let Some(data) = frame.data_ref() {
            file.write_all(data).await.map_err(|e| format!("Could not write the file: {e}"))?;
            got += data.len() as u64;
            if got - last_report >= 256 * 1024 {
                last_report = got;
                st.downloads.update(id, |d| d.received = got);
            }
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    file.sync_all().await.map_err(|e| e.to_string())?;
    if let Some(t) = total {
        if t != got {
            return Err(format!("The download stopped early ({got} of {t} bytes)."));
        }
    }
    st.downloads.update(id, |d| d.received = got);
    Ok(got)
}

/// `GET /desktop/downloads/:id`, `POST /desktop/downloads/:id/reveal`
pub async fn route(st: &Arc<State>, method: &Method, rest: &str, _req: Request<Incoming>) -> Response<Body> {
    let (id, action) = match rest.split_once('/') {
        Some((id, a)) => (id, Some(a)),
        None => (rest, None),
    };
    let Some(d) = st.downloads.get(id) else {
        return error(StatusCode::NOT_FOUND, "not_found", "No such download.");
    };
    match (method, action) {
        (&Method::GET, None) => json_response(
            StatusCode::OK,
            &json!({ "id": d.id, "name": d.name, "file_name": d.file_name, "state": d.state, "received": d.received, "total": d.total, "error": d.error }),
        ),
        (&Method::POST, Some("reveal")) => {
            if d.state != "done" {
                return error(StatusCode::CONFLICT, "not_done", "The download has not finished.");
            }
            match st.host.reveal(&d.path) {
                Ok(()) => {
                    let mut r = Response::new(super::empty());
                    *r.status_mut() = StatusCode::NO_CONTENT;
                    r
                }
                Err(e) => error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "reveal_failed",
                    &format!("Could not show the file in Finder: {e}"),
                ),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "not_found", "Not found."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_sanitised() {
        assert_eq!(sanitize_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_name(".hidden.mp4"), "hidden.mp4");
        assert_eq!(sanitize_name("a\u{0}b:c.mp4"), "a_b_c.mp4");
        assert_eq!(sanitize_name(""), "download");
        assert_eq!(sanitize_name("Launch — v2.mp4"), "Launch — v2.mp4");
        assert!(sanitize_name(&"é".repeat(200)).len() <= 180);
    }

    #[test]
    fn unique_names() {
        let dir = tempfile::tempdir().unwrap();
        let (a, _) = create_unique(dir.path(), "cut.mp4").unwrap();
        let (b, _) = create_unique(dir.path(), "cut.mp4").unwrap();
        let (c, _) = create_unique(dir.path(), "noext").unwrap();
        let (d, _) = create_unique(dir.path(), "noext").unwrap();
        assert_eq!(a.file_name().unwrap(), "cut.mp4");
        assert_eq!(b.file_name().unwrap(), "cut (2).mp4");
        assert_eq!(c.file_name().unwrap(), "noext");
        assert_eq!(d.file_name().unwrap(), "noext (2)");
    }

    #[test]
    fn only_server_media_paths() {
        assert!(download_path_allowed("/api/renders/3a696c5c-3570-4d71-b3b2-13cb727c5289/content?download=1"));
        assert!(download_path_allowed("/api/media/3a696c5c-3570-4d71-b3b2-13cb727c5289/content"));
        assert!(!download_path_allowed("https://evil.example.com/api/renders/x"));
        assert!(!download_path_allowed("//evil.example.com/api/renders/x"));
        assert!(!download_path_allowed("/api/keys"));
        assert!(!download_path_allowed("/api/renders/../keys"));
        assert!(!download_path_allowed("/desktop/signout"));
    }
}
