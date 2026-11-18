//! Orb Cut Lite for Mac: a Tauri 2 shell around the unchanged web app.
//!
//! At launch the app starts its loopback server (`server`: 127.0.0.1, random port; serves the
//! bundled web app, proxies `/api`, `/collab`, `/mcp`, `/transfer` to the server with the Mac's
//! personal key, caches media on disk) and opens a window on it. Signing in happens in the
//! system browser (`server::signin`). The webview gets no Tauri IPC at all: everything the web
//! app needs from the Mac goes through same-origin `/desktop/*` HTTP endpoints of the loopback
//! server, so the web code stays plain web code.
//!
//! Portability: everything except `TauriHost::{open_url, reveal, device_name}` (which call
//! macOS's `open` / `scutil`) is platform-neutral Rust; Windows and Linux need those three and
//! their bundle targets.

pub mod secret;
pub mod server;
pub mod settings;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::menu::{AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::{DownloadEvent, NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const DOCS_URL: &str = "https://orb-cut-lite.docs.exowatt.com/desktop/";

// ---------------------------------------------------------------- log

static LOG_FILE: OnceLock<Mutex<Option<std::fs::File>>> = OnceLock::new();

/// one line to stderr and to ~/Library/Logs/com.exowatt.orbcutlite/desktop.log (never secrets)
pub fn log(msg: &str) {
    let line = format!("{} {msg}", log_time());
    eprintln!("[ocl-desktop] {line}");
    if let Some(m) = LOG_FILE.get() {
        if let Some(f) = m.lock().unwrap().as_mut() {
            let _ = writeln!(f, "{line}");
        }
    }
}

/// HH:MM:SSZ (UTC), the log's clock
pub fn log_time() -> String {
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let s = d.as_secs();
    format!("{:02}:{:02}:{:02}Z", (s / 3600) % 24, (s / 60) % 60, s % 60)
}

fn init_log(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("desktop.log");
    if std::fs::metadata(&path).map(|m| m.len() > 4 * 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::rename(&path, dir.join("desktop.log.1"));
    }
    let f = std::fs::OpenOptions::new().create(true).append(true).open(&path).ok();
    let _ = LOG_FILE.set(Mutex::new(f));
}

// ---------------------------------------------------------------- the platform side

struct TauriHost<R: Runtime> {
    app: AppHandle<R>,
    origin: OnceLock<String>,
}

fn run_quiet(cmd: &str, args: &[&str]) -> Result<(), String> {
    std::process::Command::new(cmd)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// open an http(s) URL in the default browser
fn open_in_browser(url: &str) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("not a web address".into());
    }
    #[cfg(target_os = "macos")]
    return run_quiet("/usr/bin/open", &[url]);
    #[cfg(target_os = "windows")]
    return run_quiet("explorer", &[url]);
    #[cfg(all(unix, not(target_os = "macos")))]
    return run_quiet("xdg-open", &[url]);
}

impl<R: Runtime> server::Host for TauriHost<R> {
    fn open_url(&self, url: &str) -> Result<(), String> {
        // debug harness: the test plays the browser (reads <dir>/opened-urls) instead of Safari
        #[cfg(debug_assertions)]
        if let Some(d) = debug_dir() {
            use std::io::Write as _;
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(d.join("opened-urls"))
                .map_err(|e| e.to_string())?;
            return writeln!(f, "{url}").map_err(|e| e.to_string());
        }
        open_in_browser(url)
    }

    fn reveal(&self, path: &Path) -> Result<(), String> {
        let p = path.to_string_lossy().to_string();
        #[cfg(target_os = "macos")]
        return run_quiet("/usr/bin/open", &["-R", &p]);
        #[cfg(target_os = "windows")]
        return run_quiet("explorer", &[&format!("/select,{p}")]);
        #[cfg(all(unix, not(target_os = "macos")))]
        return run_quiet("xdg-open", &[&path.parent().unwrap_or(path).to_string_lossy()]);
    }

    fn signed_in(&self) {
        if let (Some(w), Some(origin)) = (self.app.get_webview_window("main"), self.origin.get()) {
            if let Ok(u) = format!("{origin}/").parse() {
                let _ = w.navigate(u);
            }
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }

    fn signed_out(&self) {
        let Some(origin) = self.origin.get() else { return };
        for (_, w) in self.app.webview_windows() {
            if w.label() == "main" {
                if let Ok(u) = format!("{origin}/desktop/signin").parse() {
                    let _ = w.navigate(u);
                }
            } else {
                let _ = w.close();
            }
        }
    }

    fn device_name(&self) -> String {
        #[cfg(target_os = "macos")]
        if let Ok(out) = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).output() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if out.status.success() && !s.is_empty() {
                return s;
            }
        }
        std::process::Command::new("hostname")
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().trim_end_matches(".local").to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Mac".into())
    }
}

// ---------------------------------------------------------------- windows

static WINDOWS: AtomicU32 = AtomicU32::new(1);

fn same_origin(u: &Url, origin: &str) -> bool {
    u.origin().ascii_serialization() == origin
}

/// a free name in `dir` for a download WebKit makes itself (a context-menu "Download Linked File")
fn free_download_path(dir: &Path, suggested: &str) -> PathBuf {
    let name = server::downloads::sanitize_name(suggested);
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (name[..i].to_string(), name[i..].to_string()),
        _ => (name.clone(), String::new()),
    };
    for n in 1..1000 {
        let p = dir.join(if n == 1 { name.clone() } else { format!("{stem} ({n}){ext}") });
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{stem} ({}){ext}", std::process::id()))
}

/// an app window on the loopback origin: links elsewhere open in the browser, `target=_blank`
/// links to the app open another app window, the title follows the page
fn open_window<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    url: Url,
    origin: String,
    downloads: PathBuf,
    features: Option<NewWindowFeatures>,
) -> tauri::Result<WebviewWindow<R>> {
    let nav_origin = origin.clone();
    let new_origin = origin.clone();
    let new_app = app.clone();
    let new_downloads = downloads.clone();
    let start = if features.is_some() {
        WebviewUrl::External("about:blank".parse().unwrap())
    } else {
        WebviewUrl::External(url)
    };
    let mut b = WebviewWindowBuilder::new(app, label, start)
        .title("Orb Cut Lite")
        .inner_size(1440.0, 920.0)
        .min_inner_size(960.0, 620.0)
        .background_color(tauri::window::Color(15, 17, 21, 255))
        // HTML5 drag and drop: files dropped on the bin / timeline reach the page as File objects
        .disable_drag_drop_handler()
        .on_navigation(move |u| {
            if same_origin(u, &nav_origin) || u.scheme() == "about" || u.scheme() == "blob" || u.scheme() == "data" {
                return true;
            }
            if u.scheme() == "http" || u.scheme() == "https" {
                let _ = open_in_browser(u.as_str());
            }
            false
        })
        .on_new_window(move |u, f| {
            if same_origin(&u, &new_origin) {
                let label = format!("w{}", WINDOWS.fetch_add(1, Ordering::SeqCst));
                return match open_window(&new_app, &label, u, new_origin.clone(), new_downloads.clone(), Some(f)) {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(e) => {
                        log(&format!("could not open a window: {e}"));
                        NewWindowResponse::Deny
                    }
                };
            }
            if u.scheme() == "http" || u.scheme() == "https" {
                let _ = open_in_browser(u.as_str());
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(|w, title| {
            let t = title.trim();
            let _ = w.set_title(if t.is_empty() { "Orb Cut Lite" } else { t });
        })
        .on_download(move |_webview, event| {
            match event {
                DownloadEvent::Requested { destination, .. } => {
                    let suggested = destination.file_name().and_then(|n| n.to_str()).unwrap_or("download").to_string();
                    *destination = free_download_path(&downloads, &suggested);
                    log(&format!("download (webview): {}", destination.display()));
                }
                DownloadEvent::Finished { success, .. } => log(&format!("download (webview) finished: {success}")),
                _ => {}
            }
            true
        });
    if let Some(f) = features {
        b = b.window_features(f);
    }
    b.build()
}

// ---------------------------------------------------------------- menu

fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let version = app.package_info().version.to_string();
    let sep = || PredefinedMenuItem::separator(app);
    let about = PredefinedMenuItem::about(
        app,
        Some("About Orb Cut Lite"),
        Some(AboutMetadata {
            name: Some("Orb Cut Lite".into()),
            version: Some(version),
            copyright: Some("Exowatt".into()),
            ..Default::default()
        }),
    )?;
    let signout = MenuItem::with_id(app, "signout", "Sign Out", true, None::<&str>)?;
    let app_menu = Submenu::with_items(
        app,
        "Orb Cut Lite",
        true,
        &[
            &about,
            &sep()?,
            &signout,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?,
            &sep()?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
            &sep()?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    let help = Submenu::with_items(app, "Help", true, &[&MenuItem::with_id(app, "help", "Orb Cut Lite Help", true, None::<&str>)?])?;
    Menu::with_items(app, &[&app_menu, &edit, &view, &window, &help])
}

fn on_menu<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    match event.id().as_ref() {
        "signout" => {
            let Some(state) = app.try_state::<Arc<server::State>>().map(|s| s.inner().clone()) else {
                return;
            };
            tauri::async_runtime::spawn(async move {
                server::signin::sign_out(&state).await;
                state.host.signed_out();
            });
        }
        "reload" => {
            let w = app
                .webview_windows()
                .into_values()
                .find(|w| w.is_focused().unwrap_or(false))
                .or_else(|| app.get_webview_window("main"));
            if let Some(w) = w {
                let _ = w.eval("location.reload()");
            }
        }
        "help" => {
            let _ = open_in_browser(DOCS_URL);
        }
        _ => {}
    }
}

// ---------------------------------------------------------------- startup

/// the web app: the bundle's Contents/Resources/web, or (debug builds) OCL_DESKTOP_WEB_DIR / the
/// repo's dist/web
fn web_dir<R: Runtime>(app: &tauri::App<R>) -> PathBuf {
    #[cfg(debug_assertions)]
    if let Some(d) = std::env::var_os("OCL_DESKTOP_WEB_DIR") {
        return PathBuf::from(d);
    }
    if let Ok(r) = app.path().resource_dir() {
        let d = r.join("web");
        if d.join("index.html").is_file() {
            return d;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/web")
}

fn startup_error<R: Runtime>(app: &AppHandle<R>, msg: &str) {
    log(&format!("could not start: {msg}"));
    // the bundled page (desktop/frontend/index.html) shows window.__OCL_ERROR__
    let script = format!("window.__OCL_ERROR__ = {};", serde_json::Value::String(msg.to_string()));
    let _ = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Orb Cut Lite")
        .inner_size(720.0, 480.0)
        .background_color(tauri::window::Color(15, 17, 21, 255))
        .initialization_script(&script)
        .build();
}

/// debug builds: OCL_DESKTOP_DEBUG_DIR switches the test harness on (`server::debug`); release
/// builds never read it
#[cfg(debug_assertions)]
fn debug_dir() -> Option<PathBuf> {
    std::env::var_os("OCL_DESKTOP_DEBUG_DIR").map(PathBuf::from)
}

#[cfg(not(debug_assertions))]
fn debug_dir() -> Option<PathBuf> {
    None
}

/// debug builds: run `<dir>/eval.js` in the main window whenever it appears (then delete it)
#[cfg(debug_assertions)]
fn debug_eval_loop<R: Runtime>(app: AppHandle<R>, dir: PathBuf) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(300));
        let path = dir.join("eval.js");
        let Ok(js) = std::fs::read_to_string(&path) else { continue };
        let _ = std::fs::remove_file(&path);
        match app.get_webview_window("main") {
            Some(w) => {
                log(&format!("debug: eval {} bytes in the main window", js.len()));
                let _ = w.eval(&js);
            }
            None => log("debug: no main window for eval.js"),
        }
    });
}

pub fn run() {
    tauri::Builder::default()
        .menu(build_menu)
        .on_menu_event(on_menu)
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = app.path().app_data_dir()?;
            let cache_dir = app.path().app_cache_dir()?;
            if let Ok(d) = app.path().app_log_dir() {
                init_log(&d);
            }
            let home = app.path().home_dir().unwrap_or_else(|_| PathBuf::from("/tmp"));
            let downloads_dir = app.path().download_dir().unwrap_or_else(|_| home.join("Downloads"));
            // debug builds: a test can keep downloads out of ~/Downloads (and its privacy prompt)
            #[cfg(debug_assertions)]
            let downloads_dir = std::env::var_os("OCL_DESKTOP_DOWNLOADS_DIR").map(PathBuf::from).unwrap_or(downloads_dir);
            let s = settings::read_settings(&data_dir);
            let server_url = settings::server_from(std::env::var("OCL_DESKTOP_SERVER").ok(), &s);
            let creds = settings::debug_credentials(&server_url).or_else(|| settings::load_credentials(&data_dir, &server_url));
            let cfg = server::Config {
                server: server_url.clone(),
                web_dir: web_dir(app),
                data_dir,
                cache_dir,
                downloads_dir: downloads_dir.clone(),
                cache_max_bytes: settings::cache_max_bytes(&s),
                app_version: app.package_info().version.to_string(),
                credentials: creds,
                debug_dir: debug_dir(),
            };
            log(&format!(
                "Orb Cut Lite {} starting: server {server_url}, web {}",
                cfg.app_version,
                cfg.web_dir.display()
            ));
            let host = Arc::new(TauriHost {
                app: handle.clone(),
                origin: OnceLock::new(),
            });
            match tauri::async_runtime::block_on(server::start(cfg, host.clone())) {
                Ok(srv) => {
                    let origin = srv.state.origin.clone();
                    let _ = host.origin.set(origin.clone());
                    let url: Url = srv.launch_url().parse()?;
                    app.manage(srv.state.clone());
                    open_window(&handle, "main", url, origin, downloads_dir, None)?;
                    #[cfg(debug_assertions)]
                    if let Some(d) = debug_dir() {
                        debug_eval_loop(handle.clone(), d);
                    }
                }
                Err(e) => startup_error(&handle, &format!("The local server could not start: {e}")),
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Orb Cut Lite could not start");
}
