//! The bundled web app (`dist/web`, Contents/Resources/web) with the server's history fallback:
//! a path that is a file is that file (hashed `/assets/*` cached forever), any other
//! extension-less path is `index.html` (the client router handles `/c/:id`, `/w/:rid`, …).
//! While signed out, page routes go to `/desktop/signin`. The install-only service worker is
//! switched off (`/pwa/register.js` is empty): the app is already installed.

use super::{error, full, redirect, Body, State};
use hyper::body::Incoming;
use hyper::header::{self, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use std::path::{Component, Path, PathBuf};

fn mime(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") | Some("map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("txt") => "text/plain; charset=utf-8",
        Some("webmanifest") => "application/manifest+json",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// `root` + a URL path, or None when it would leave `root` (or is not plain)
pub fn resolve(root: &Path, url_path: &str) -> Option<PathBuf> {
    let decoded = percent_encoding::percent_decode_str(url_path).decode_utf8().ok()?;
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    let mut out = root.to_path_buf();
    for comp in Path::new(decoded.trim_start_matches('/')).components() {
        match comp {
            Component::Normal(c) => out.push(c),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out)
}

async fn file(path: &Path, cache: &str, head: bool) -> Option<Response<Body>> {
    let md = tokio::fs::metadata(path).await.ok()?;
    if !md.is_file() {
        return None;
    }
    let body = if head { super::empty() } else { full(tokio::fs::read(path).await.ok()?) };
    let mut r = Response::new(body);
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime(path)));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from_str(&md.len().to_string()).unwrap());
    h.insert(header::CACHE_CONTROL, HeaderValue::from_str(cache).unwrap());
    Some(r)
}

pub async fn serve(st: &State, req: &Request<Incoming>) -> Response<Body> {
    let head = req.method() == Method::HEAD;
    let path = req.uri().path();
    if path == "/pwa/register.js" || path == "/pwa/sw.js" {
        let mut r = Response::new(full("// the Mac app needs no service worker\n"));
        r.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("text/javascript; charset=utf-8"));
        r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        return r;
    }
    let root = &st.cfg.web_dir;
    let Some(target) = resolve(root, path) else {
        return error(StatusCode::BAD_REQUEST, "bad_path", "Bad path.");
    };
    let has_ext = Path::new(path).extension().is_some();
    if path != "/" {
        let immutable = path.starts_with("/assets/");
        if let Some(r) = file(&target, if immutable { "public, max-age=31536000, immutable" } else { "no-cache" }, head).await {
            return r;
        }
        if has_ext {
            return error(StatusCode::NOT_FOUND, "not_found", "Not found.");
        }
    }
    if !st.signed_in() {
        return redirect("/desktop/signin");
    }
    match file(&root.join("index.html"), "no-cache", head).await {
        Some(r) => r,
        None => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "not_built",
            "The web app is missing from this build of Orb Cut Lite.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside_the_root() {
        let root = Path::new("/r");
        assert_eq!(resolve(root, "/assets/a.js"), Some(PathBuf::from("/r/assets/a.js")));
        assert_eq!(resolve(root, "/"), Some(PathBuf::from("/r")));
        assert_eq!(resolve(root, "/a/../../etc/passwd"), None);
        assert_eq!(resolve(root, "/%2e%2e/etc/passwd"), None);
        assert_eq!(resolve(root, "/a%00b"), None);
        assert_eq!(resolve(root, "/a%5cb"), None);
    }
}
