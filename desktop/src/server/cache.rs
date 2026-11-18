//! The media cache: immutable byte routes on disk, so playback stops streaming once a file is here.
//!
//! Cached: `GET /api/media/:id/{content,proxy,peaks.bin}` and `GET /api/renders/:id/content` (the
//! server marks all four `immutable`), with no query string. Layout under
//! `~/Library/Caches/com.exowatt.orbcutlite/media/`: `<key>.bin` (the bytes), `<key>.json` (what
//! the server said about them), `<key>.part` while filling; `key = sha256(server \n email \n path)`,
//! so two accounts or two servers never share an entry.
//!
//! - A miss passes the request through unchanged (the first play streams as before) and starts a
//!   background fill of the whole file (two at a time); once complete, every Range is served from
//!   disk (`x-ocl-cache: hit`).
//! - Access is re-checked before serving from disk: `GET <path>` with `Range: bytes=0-0` (one byte)
//!   at most once a minute per file; 401/403/404 evicts the file and answers what the server said.
//!   If the server cannot be reached, a file checked in the last 10 minutes is still served.
//! - Bounded: least recently used files go first once the total passes the cap (5 GiB default,
//!   `cache_max_gb` in settings.json); a file larger than half the cap is never cached.
//! - Sign out deletes the account's files.

use super::{error, Body, State};
use crate::secret::sha256_hex;
use crate::settings::Credentials;
use futures_util::TryStreamExt;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderValue};
use hyper::{Method, Request, Response, StatusCode, Uri};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Semaphore;

const VERIFY_EVERY: Duration = Duration::from_secs(60);
const OFFLINE_GRACE: Duration = Duration::from_secs(600);
const FILLS_AT_ONCE: usize = 2;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Meta {
    pub server: String,
    pub account: String,
    pub path: String,
    pub size: u64,
    pub content_type: String,
    pub etag: Option<String>,
    pub cache_control: Option<String>,
    pub content_disposition: Option<String>,
    pub content_security_policy: Option<String>,
    pub created_at: u64,
}

struct Entry {
    meta: Meta,
    last_used: SystemTime,
    touched: Instant,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    filling: HashSet<String>,
    verified: HashMap<String, Instant>,
}

pub struct MediaCache {
    dir: PathBuf,
    max_bytes: u64,
    inner: Mutex<Inner>,
    slots: Arc<Semaphore>,
}

/// `/api/media/<uuid>/{content,proxy,peaks.bin}` or `/api/renders/<uuid>/content`, no query
pub fn cacheable(uri: &Uri) -> bool {
    if uri.query().is_some() {
        return false;
    }
    let parts: Vec<&str> = uri.path().split('/').collect();
    match parts.as_slice() {
        ["", "api", "media", id, kind] => is_uuid(id) && matches!(*kind, "content" | "proxy" | "peaks.bin"),
        ["", "api", "renders", id, "content"] => is_uuid(id),
        _ => false,
    }
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.char_indices()
            .all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() })
}

pub fn cache_key(server: &str, account: &str, path: &str) -> String {
    sha256_hex(&format!("{server}\n{account}\n{path}"))
}

/// a Range the file cannot satisfy (416)
#[derive(Debug, PartialEq, Eq)]
pub struct Unsatisfiable;

/// a single `bytes=` range -> (start, end inclusive); Ok(None) = the whole file; Err = 416
pub fn parse_range(h: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, Unsatisfiable> {
    let Some(h) = h else { return Ok(None) };
    let Some(spec) = h.trim().strip_prefix("bytes=") else { return Ok(None) };
    if spec.contains(',') {
        return Ok(None); // several ranges: answer the whole file (allowed by RFC 9110)
    }
    let Some((a, b)) = spec.trim().split_once('-') else { return Ok(None) };
    let (a, b) = (a.trim(), b.trim());
    if size == 0 {
        return Err(Unsatisfiable);
    }
    if a.is_empty() {
        let n: u64 = b.parse().map_err(|_| Unsatisfiable)?;
        if n == 0 {
            return Err(Unsatisfiable);
        }
        return Ok(Some((size.saturating_sub(n), size - 1)));
    }
    let start: u64 = a.parse().map_err(|_| Unsatisfiable)?;
    let end: u64 = if b.is_empty() {
        size - 1
    } else {
        b.parse::<u64>().map_err(|_| Unsatisfiable)?.min(size - 1)
    };
    if start >= size || start > end {
        return Err(Unsatisfiable);
    }
    Ok(Some((start, end)))
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl MediaCache {
    /// open (or create) the cache folder and index what is complete; drops leftovers
    pub fn open(dir: PathBuf, max_bytes: u64) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        let mut entries = HashMap::new();
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
                if name.ends_with(".part") {
                    let _ = std::fs::remove_file(&p);
                    continue;
                }
                let Some(key) = name.strip_suffix(".json") else { continue };
                let meta: Option<Meta> = std::fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str(&s).ok());
                let bin = dir.join(format!("{key}.bin"));
                let md = std::fs::metadata(&bin).ok();
                match (meta, md) {
                    (Some(m), Some(md)) if md.len() == m.size => {
                        let last_used = md.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                        entries.insert(
                            key.to_string(),
                            Entry {
                                meta: m,
                                last_used,
                                touched: Instant::now(),
                            },
                        );
                    }
                    _ => {
                        let _ = std::fs::remove_file(&p);
                        let _ = std::fs::remove_file(&bin);
                    }
                }
            }
        }
        // .bin without .json
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                if let Some(key) = p.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".bin")) {
                    if !entries.contains_key(key) {
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
        }
        let cache = MediaCache {
            dir,
            max_bytes,
            inner: Mutex::new(Inner { entries, ..Default::default() }),
            slots: Arc::new(Semaphore::new(FILLS_AT_ONCE)),
        };
        cache.evict_over_cap(None);
        cache
    }

    fn bin(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.bin"))
    }
    fn json(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.json"))
    }
    fn part(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{key}.part"))
    }

    pub fn lookup(&self, key: &str) -> Option<Meta> {
        self.inner.lock().unwrap().entries.get(key).map(|e| e.meta.clone())
    }

    pub fn total_bytes(&self) -> u64 {
        self.inner.lock().unwrap().entries.values().map(|e| e.meta.size).sum()
    }

    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn touch(&self, key: &str) {
        let path = {
            let mut g = self.inner.lock().unwrap();
            let Some(e) = g.entries.get_mut(key) else { return };
            e.last_used = SystemTime::now();
            if e.touched.elapsed() < Duration::from_secs(60) {
                return;
            }
            e.touched = Instant::now();
            self.bin(key)
        };
        // the file's mtime is the LRU clock across launches
        if let Ok(f) = std::fs::File::options().write(true).open(path) {
            let _ = f.set_modified(SystemTime::now());
        }
    }

    pub fn evict(&self, key: &str) {
        {
            let mut g = self.inner.lock().unwrap();
            g.entries.remove(key);
            g.verified.remove(key);
        }
        let _ = std::fs::remove_file(self.bin(key));
        let _ = std::fs::remove_file(self.json(key));
    }

    /// delete every file of one account on one server (sign out)
    pub fn purge_account(&self, server: &str, account: &str) {
        let keys: Vec<String> = {
            let g = self.inner.lock().unwrap();
            g.entries
                .iter()
                .filter(|(_, e)| e.meta.server == server && e.meta.account == account)
                .map(|(k, _)| k.clone())
                .collect()
        };
        for k in keys {
            self.evict(&k);
        }
    }

    /// least recently used first, until the total fits; `keep` is never evicted
    fn evict_over_cap(&self, keep: Option<&str>) {
        let victims: Vec<String> = {
            let g = self.inner.lock().unwrap();
            let mut total: u64 = g.entries.values().map(|e| e.meta.size).sum();
            if total <= self.max_bytes {
                return;
            }
            let mut all: Vec<(&String, &Entry)> = g.entries.iter().filter(|(k, _)| Some(k.as_str()) != keep).collect();
            all.sort_by_key(|(_, e)| e.last_used);
            let mut out = Vec::new();
            for (k, e) in all {
                if total <= self.max_bytes {
                    break;
                }
                total = total.saturating_sub(e.meta.size);
                out.push(k.clone());
            }
            out
        };
        for k in victims {
            crate::log(&format!("cache: evicted {}", k.get(..12).unwrap_or(k.as_str())));
            self.evict(&k);
        }
    }

    fn mark_verified(&self, key: &str) {
        self.inner.lock().unwrap().verified.insert(key.to_string(), Instant::now());
    }

    fn verified_within(&self, key: &str, d: Duration) -> bool {
        self.inner.lock().unwrap().verified.get(key).map(|t| t.elapsed() < d).unwrap_or(false)
    }

    /// insert a complete file (moves `.part` into place)
    fn commit(&self, key: &str, meta: Meta) -> std::io::Result<()> {
        std::fs::write(self.json(key), serde_json::to_vec(&meta).map_err(std::io::Error::other)?)?;
        std::fs::rename(self.part(key), self.bin(key))?;
        {
            let mut g = self.inner.lock().unwrap();
            g.entries.insert(
                key.to_string(),
                Entry {
                    meta,
                    last_used: SystemTime::now(),
                    touched: Instant::now(),
                },
            );
            g.verified.insert(key.to_string(), Instant::now());
        }
        self.evict_over_cap(Some(key));
        Ok(())
    }

    /// start filling `path` in the background unless it is being filled or already here
    pub fn schedule_fill(&self, st: &Arc<State>, key: String, path: String, creds: Credentials) {
        {
            let mut g = self.inner.lock().unwrap();
            if g.entries.contains_key(&key) || !g.filling.insert(key.clone()) {
                return;
            }
        }
        let st = st.clone();
        tokio::spawn(async move {
            let slot = st.cache.slots.clone().acquire_owned().await;
            let started = Instant::now();
            let result = st.cache.fill(&st, &key, &path, &creds).await;
            drop(slot);
            st.cache.inner.lock().unwrap().filling.remove(&key);
            match result {
                Ok(Some(n)) => crate::log(&format!("cache: filled {path} ({n} bytes in {:.1} s)", started.elapsed().as_secs_f64())),
                Ok(None) => {}
                Err(e) => {
                    let _ = std::fs::remove_file(st.cache.part(&key));
                    crate::log(&format!("cache: could not fill {path}: {e}"));
                }
            }
        });
    }

    async fn fill(&self, st: &Arc<State>, key: &str, path: &str, creds: &Credentials) -> Result<Option<u64>, String> {
        let resp = st.upstream.get_raw(Method::GET, path, creds).await?;
        if resp.status() != StatusCode::OK {
            return Err(format!("the server answered {}", resp.status()));
        }
        let h = resp.headers();
        let get = |n: header::HeaderName| h.get(n).and_then(|v| v.to_str().ok()).map(str::to_string);
        if get(header::CONTENT_ENCODING).map(|e| e != "identity").unwrap_or(false) {
            return Ok(None);
        }
        let Some(size) = get(header::CONTENT_LENGTH).and_then(|v| v.parse::<u64>().ok()) else {
            return Ok(None); // no length: not cacheable
        };
        if size == 0 || size > self.max_bytes / 2 {
            return Ok(None);
        }
        let meta = Meta {
            server: creds.server.clone(),
            account: creds.email.clone(),
            path: path.to_string(),
            size,
            content_type: get(header::CONTENT_TYPE).unwrap_or_else(|| "application/octet-stream".into()),
            etag: get(header::ETAG),
            cache_control: get(header::CACHE_CONTROL),
            content_disposition: get(header::CONTENT_DISPOSITION),
            content_security_policy: get(header::CONTENT_SECURITY_POLICY),
            created_at: now_secs(),
        };
        let mut f = tokio::fs::File::create(self.part(key)).await.map_err(|e| e.to_string())?;
        let mut body = resp.into_body();
        let mut got: u64 = 0;
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|e| e.to_string())?;
            if let Some(data) = frame.data_ref() {
                got += data.len() as u64;
                if got > size {
                    return Err("the server sent more bytes than it announced".into());
                }
                f.write_all(data).await.map_err(|e| e.to_string())?;
            }
        }
        if got != size {
            return Err(format!("short read: {got} of {size} bytes"));
        }
        f.sync_all().await.map_err(|e| e.to_string())?;
        drop(f);
        // signed out (or another account) meanwhile: drop it
        if st.credentials().map(|c| c.email != creds.email || c.server != creds.server).unwrap_or(true) {
            return Ok(None);
        }
        self.commit(key, meta).map_err(|e| e.to_string())?;
        Ok(Some(size))
    }

    /// serve a complete entry from disk (Range aware)
    async fn serve_file(&self, key: &str, meta: &Meta, range: Option<&str>, head: bool) -> Result<Response<Body>, std::io::Error> {
        let size = meta.size;
        let r = match parse_range(range, size) {
            Ok(r) => r,
            Err(Unsatisfiable) => {
                let mut resp = Response::new(super::empty());
                *resp.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
                resp.headers_mut()
                    .insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes */{size}")).unwrap());
                resp.headers_mut().insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                return Ok(resp);
            }
        };
        let (start, end, status) = match r {
            Some((s, e)) => (s, e, StatusCode::PARTIAL_CONTENT),
            None => (0, size.saturating_sub(1), StatusCode::OK),
        };
        let len = if size == 0 { 0 } else { end - start + 1 };
        let body = if head || len == 0 {
            super::empty()
        } else {
            let mut f = tokio::fs::File::open(self.bin(key)).await?;
            if start > 0 {
                f.seek(std::io::SeekFrom::Start(start)).await?;
            }
            let stream = tokio_util::io::ReaderStream::with_capacity(f.take(len), 256 * 1024).map_ok(Frame::data);
            StreamBody::new(stream).boxed()
        };
        let mut resp = Response::new(body);
        *resp.status_mut() = status;
        let h = resp.headers_mut();
        let set = |h: &mut hyper::HeaderMap, n: header::HeaderName, v: &str| {
            if let Ok(v) = HeaderValue::from_str(v) {
                h.insert(n, v);
            }
        };
        set(h, header::CONTENT_TYPE, &meta.content_type);
        set(h, header::CONTENT_LENGTH, &len.to_string());
        set(h, header::ACCEPT_RANGES, "bytes");
        if status == StatusCode::PARTIAL_CONTENT {
            set(h, header::CONTENT_RANGE, &format!("bytes {start}-{end}/{size}"));
        }
        if let Some(v) = &meta.etag {
            set(h, header::ETAG, v);
        }
        set(
            h,
            header::CACHE_CONTROL,
            meta.cache_control.as_deref().unwrap_or("private, max-age=31536000, immutable"),
        );
        if let Some(v) = &meta.content_disposition {
            set(h, header::CONTENT_DISPOSITION, v);
        }
        if let Some(v) = &meta.content_security_policy {
            set(h, header::CONTENT_SECURITY_POLICY, v);
        }
        h.insert("x-ocl-cache", HeaderValue::from_static("hit"));
        self.touch(key);
        Ok(resp)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// tests: make the next read re-check access upstream
    #[cfg(test)]
    pub(crate) fn forget_verifications(&self) {
        self.inner.lock().unwrap().verified.clear();
    }
}

enum Verdict {
    Serve,
    /// the server no longer gives this file (or it changed): evict, pass the request through
    Gone,
    Unreachable,
}

/// may the account still read this file, and is it the same file? (one byte, once a minute)
async fn verify(st: &Arc<State>, key: &str, meta: &Meta, creds: &Credentials) -> Verdict {
    if st.cache.verified_within(key, VERIFY_EVERY) {
        return Verdict::Serve;
    }
    let mut req = Request::new(super::empty());
    *req.uri_mut() = st.upstream.uri(&meta.path);
    let h = req.headers_mut();
    h.insert(
        header::HOST,
        HeaderValue::from_str(&st.upstream.authority).unwrap_or(HeaderValue::from_static("localhost")),
    );
    h.insert(header::RANGE, HeaderValue::from_static("bytes=0-0"));
    h.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    h.insert(
        header::USER_AGENT,
        HeaderValue::from_str(&super::proxy::user_agent()).unwrap_or(HeaderValue::from_static("orb-cut-lite-desktop")),
    );
    super::proxy::apply_auth(h, creds);
    let answer = tokio::time::timeout(Duration::from_secs(10), st.upstream.send(req)).await;
    let resp = match answer {
        Ok(Ok(r)) => r,
        _ => {
            return if st.cache.verified_within(key, OFFLINE_GRACE) {
                Verdict::Serve
            } else {
                Verdict::Unreachable
            }
        }
    };
    let status = resp.status();
    let header = |n: header::HeaderName| resp.headers().get(n).and_then(|v| v.to_str().ok()).map(str::to_string);
    let total = match status {
        StatusCode::PARTIAL_CONTENT => header(header::CONTENT_RANGE).and_then(|v| v.rsplit('/').next().and_then(|t| t.parse::<u64>().ok())),
        StatusCode::OK => header(header::CONTENT_LENGTH).and_then(|v| v.parse::<u64>().ok()),
        s if s.is_server_error() => {
            return if st.cache.verified_within(key, OFFLINE_GRACE) {
                Verdict::Serve
            } else {
                Verdict::Unreachable
            };
        }
        _ => {
            if status == StatusCode::UNAUTHORIZED {
                st.check_key_after_401();
            }
            return Verdict::Gone;
        }
    };
    let etag = header(header::ETAG);
    drop(resp); // never read the body (a 200 would be the whole file)
    let same_size = total.map(|t| t == meta.size).unwrap_or(true);
    let same_etag = match (&etag, &meta.etag) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    };
    if !same_size || !same_etag {
        return Verdict::Gone;
    }
    st.cache.mark_verified(key);
    Verdict::Serve
}

/// a cacheable GET: from disk when complete and still allowed, else through (and fill)
pub async fn serve(st: &Arc<State>, req: Request<Incoming>, creds: Credentials) -> Response<Body> {
    let path = req.uri().path().to_string();
    let key = cache_key(&creds.server, &creds.email, &path);
    if let Some(meta) = st.cache.lookup(&key) {
        match verify(st, &key, &meta, &creds).await {
            Verdict::Serve => {
                let range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
                match st.cache.serve_file(&key, &meta, range.as_deref(), false).await {
                    Ok(r) => {
                        #[cfg(debug_assertions)]
                        crate::log(&format!("cache: hit {path} {}", range.as_deref().unwrap_or("(whole file)")));
                        return r;
                    }
                    Err(e) => {
                        crate::log(&format!("cache: could not read {}: {e}", key.get(..12).unwrap_or(key.as_str())));
                        st.cache.evict(&key);
                    }
                }
            }
            Verdict::Gone => st.cache.evict(&key),
            Verdict::Unreachable => {
                return error(
                    StatusCode::BAD_GATEWAY,
                    "upstream_unreachable",
                    &format!("Orb Cut Lite can't reach {} right now.", st.cfg.server),
                );
            }
        }
    }
    let mut resp = super::proxy::forward(st, req, &creds).await;
    let immutable = resp
        .headers()
        .get(header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.contains("immutable"))
        .unwrap_or(false);
    if (resp.status() == StatusCode::OK || resp.status() == StatusCode::PARTIAL_CONTENT) && immutable {
        st.cache.schedule_fill(st, key, path.clone(), creds);
    }
    resp.headers_mut().insert("x-ocl-cache", HeaderValue::from_static("miss"));
    #[cfg(debug_assertions)]
    crate::log(&format!("cache: miss {path} -> {}", resp.status()));
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cacheable_paths() {
        let id = "3a696c5c-3570-4d71-b3b2-13cb727c5289";
        for p in ["content", "proxy", "peaks.bin"] {
            assert!(cacheable(&format!("/api/media/{id}/{p}").parse().unwrap()), "{p}");
        }
        assert!(cacheable(&format!("/api/renders/{id}/content").parse().unwrap()));
        assert!(!cacheable(&format!("/api/renders/{id}/content?download=1").parse().unwrap()));
        assert!(!cacheable(&format!("/api/media/{id}/poster").parse().unwrap()));
        assert!(!cacheable(&format!("/api/media/{id}/thumb").parse().unwrap()));
        assert!(!cacheable(&"/api/media/not-a-uuid/content".parse().unwrap()));
        assert!(!cacheable(&format!("/api/media/{id}/content/x").parse().unwrap()));
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 100), Ok(None));
        assert_eq!(parse_range(Some("bytes=0-9"), 100), Ok(Some((0, 9))));
        assert_eq!(parse_range(Some("bytes=90-"), 100), Ok(Some((90, 99))));
        assert_eq!(parse_range(Some("bytes=-10"), 100), Ok(Some((90, 99))));
        assert_eq!(parse_range(Some("bytes=-1000"), 100), Ok(Some((0, 99))));
        assert_eq!(parse_range(Some("bytes=50-1000"), 100), Ok(Some((50, 99))));
        assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), Ok(None));
        assert_eq!(parse_range(Some("bytes=100-"), 100), Err(Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=9-3"), 100), Err(Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=-0"), 100), Err(Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=x-"), 100), Err(Unsatisfiable));
        assert_eq!(parse_range(Some("items=0-1"), 100), Ok(None));
    }

    fn meta(path: &str, size: u64, account: &str) -> Meta {
        Meta {
            server: "https://s".into(),
            account: account.into(),
            path: path.into(),
            size,
            content_type: "video/mp4".into(),
            etag: Some("\"e\"".into()),
            cache_control: Some("private, max-age=31536000, immutable".into()),
            content_disposition: None,
            content_security_policy: Some("sandbox".into()),
            created_at: 0,
        }
    }

    fn put(c: &MediaCache, key: &str, m: Meta) {
        std::fs::write(c.part(key), vec![7u8; m.size as usize]).unwrap();
        c.commit(key, m).unwrap();
    }

    #[test]
    fn lru_eviction_and_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let c = MediaCache::open(dir.path().to_path_buf(), 250);
        put(&c, "a", meta("/a", 100, "x@e.com"));
        std::thread::sleep(Duration::from_millis(20));
        put(&c, "b", meta("/b", 100, "x@e.com"));
        std::thread::sleep(Duration::from_millis(20));
        c.touch("a"); // a is now the most recent
        put(&c, "c", meta("/c", 100, "x@e.com"));
        assert!(c.lookup("a").is_some());
        assert!(c.lookup("b").is_none(), "the least recently used goes first");
        assert!(c.lookup("c").is_some());
        assert!(c.total_bytes() <= 250);
        assert!(!c.bin("b").exists());
        // a leftover .part is removed and complete files are found again
        std::fs::write(c.part("zzz"), b"x").unwrap();
        drop(c);
        let c2 = MediaCache::open(dir.path().to_path_buf(), 250);
        assert_eq!(c2.len(), 2);
        assert!(!dir.path().join("zzz.part").exists());
        c2.purge_account("https://s", "x@e.com");
        assert!(c2.is_empty());
    }

    #[tokio::test]
    async fn serves_ranges_from_disk() {
        let dir = tempfile::tempdir().unwrap();
        let c = MediaCache::open(dir.path().to_path_buf(), 10_000);
        let bytes: Vec<u8> = (0..=255u8).collect();
        std::fs::write(c.part("k"), &bytes).unwrap();
        c.commit("k", meta("/k", 256, "x@e.com")).unwrap();
        let m = c.lookup("k").unwrap();
        let r = c.serve_file("k", &m, Some("bytes=10-19"), false).await.unwrap();
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers().get("content-range").unwrap(), "bytes 10-19/256");
        assert_eq!(r.headers().get("x-ocl-cache").unwrap(), "hit");
        assert_eq!(r.headers().get("content-security-policy").unwrap(), "sandbox");
        let body = r.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], &bytes[10..20]);
        let r = c.serve_file("k", &m, None, false).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.into_body().collect().await.unwrap().to_bytes().len(), 256);
        let r = c.serve_file("k", &m, Some("bytes=300-"), false).await.unwrap();
        assert_eq!(r.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(r.headers().get("content-range").unwrap(), "bytes */256");
    }
}
