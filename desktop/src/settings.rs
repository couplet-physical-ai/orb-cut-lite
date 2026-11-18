//! What the app keeps on disk, under the bundle id:
//!
//! - `~/Library/Application Support/com.exowatt.orbcutlite/credentials.json` (0600, folder 0700):
//!   the personal key this Mac signed in with (server, email, name, key id/name, secret). Never the
//!   macOS keychain.
//! - `~/Library/Application Support/com.exowatt.orbcutlite/settings.json` (optional): `server`
//!   (default https://orb-cut-lite.apps.exowatt.com) and `cache_max_gb`.
//!
//! `OCL_DESKTOP_SERVER` overrides the server for any build. Debug builds only (compiled out of
//! release builds): `OCL_DESKTOP_KEY_FILE` (a file holding an `ocl_` key, used in memory, never
//! copied, never revoked on sign out) and `OCL_DESKTOP_DEV_USER` (a local development server's
//! `x-dev-user` identity instead of a key).

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const DEFAULT_SERVER: &str = "https://orb-cut-lite.apps.exowatt.com";
pub const DEFAULT_CACHE_MAX_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const CREDENTIALS: &str = "credentials.json";
const SETTINGS: &str = "settings.json";

/// The signed-in account.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Credentials {
    /// the server origin the key belongs to (it is only ever sent there)
    pub server: String,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub key_id: String,
    #[serde(default)]
    pub key_name: String,
    pub secret: String,
    /// where it came from (not stored): a debug key file or a dev identity is never revoked
    #[serde(skip)]
    pub source: CredentialSource,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("server", &self.server)
            .field("email", &self.email)
            .field("key_name", &self.key_name)
            .field("secret", &"<redacted>")
            .field("source", &self.source)
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CredentialSource {
    /// signed in through the browser; stored in credentials.json
    #[default]
    SignedIn,
    /// debug builds: OCL_DESKTOP_KEY_FILE (kept in memory only, never revoked)
    KeyFile,
    /// debug builds: OCL_DESKTOP_DEV_USER (no key: `x-dev-user` for a local development server)
    DevUser,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Settings {
    pub server: Option<String>,
    pub cache_max_gb: Option<f64>,
}

/// An http(s) origin without a trailing slash, or None.
pub fn normalize_server(s: &str) -> Option<String> {
    let u = url::Url::parse(s.trim()).ok()?;
    if u.scheme() != "https" && u.scheme() != "http" {
        return None;
    }
    if !u.username().is_empty() || u.password().is_some() || u.host_str().is_none() {
        return None;
    }
    Some(u.origin().ascii_serialization())
}

pub fn read_settings(dir: &Path) -> Settings {
    fs::read_to_string(dir.join(SETTINGS))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// The server to talk to: OCL_DESKTOP_SERVER, else settings.json, else the default.
pub fn server_from(env: Option<String>, settings: &Settings) -> String {
    env.as_deref()
        .and_then(normalize_server)
        .or_else(|| settings.server.as_deref().and_then(normalize_server))
        .unwrap_or_else(|| DEFAULT_SERVER.to_string())
}

pub fn cache_max_bytes(settings: &Settings) -> u64 {
    match settings.cache_max_gb {
        Some(gb) if gb.is_finite() && gb >= 0.0 => (gb * 1024.0 * 1024.0 * 1024.0) as u64,
        _ => DEFAULT_CACHE_MAX_BYTES,
    }
}

/// The stored credentials for `server`, if any (another server's are ignored).
pub fn load_credentials(dir: &Path, server: &str) -> Option<Credentials> {
    let path = dir.join(CREDENTIALS);
    let text = fs::read_to_string(&path).ok()?;
    let c: Credentials = serde_json::from_str(&text).ok()?;
    if c.server != server || !c.secret.starts_with("ocl_") {
        return None;
    }
    Some(c)
}

/// Write credentials.json atomically with mode 0600 inside a 0700 folder.
pub fn save_credentials(dir: &Path, c: &Credentials) -> std::io::Result<()> {
    create_private_dir(dir)?;
    let tmp = dir.join(format!(".{CREDENTIALS}.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    {
        let mut f = private_file(&tmp)?;
        f.write_all(serde_json::to_string_pretty(c).map_err(std::io::Error::other)?.as_bytes())?;
        f.write_all(b"\n")?;
        f.sync_all()?;
    }
    fs::rename(&tmp, dir.join(CREDENTIALS))
}

pub fn delete_credentials(dir: &Path) -> std::io::Result<()> {
    match fs::remove_file(dir.join(CREDENTIALS)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

pub fn credentials_path(dir: &Path) -> PathBuf {
    dir.join(CREDENTIALS)
}

#[cfg(unix)]
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)
}

#[cfg(unix)]
fn private_file(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

#[cfg(not(unix))]
fn private_file(path: &Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new().write(true).create_new(true).open(path)
}

/// Debug builds only: credentials from OCL_DESKTOP_KEY_FILE / OCL_DESKTOP_DEV_USER (email and name
/// are filled in from `GET /api/me` once the server answers). Release builds never read them.
#[cfg(debug_assertions)]
pub fn debug_credentials(server: &str) -> Option<Credentials> {
    if let Ok(user) = std::env::var("OCL_DESKTOP_DEV_USER") {
        let user = user.trim().to_lowercase();
        if user.contains('@') {
            return Some(Credentials {
                server: server.to_string(),
                email: user.clone(),
                name: user,
                key_id: String::new(),
                key_name: "development identity".into(),
                secret: String::new(),
                source: CredentialSource::DevUser,
            });
        }
    }
    let path = std::env::var_os("OCL_DESKTOP_KEY_FILE")?;
    let secret = fs::read_to_string(path).ok()?.trim().to_string();
    if !secret.starts_with("ocl_") {
        return None;
    }
    Some(Credentials {
        server: server.to_string(),
        email: String::new(),
        name: String::new(),
        key_id: String::new(),
        key_name: "debug key file".into(),
        secret,
        source: CredentialSource::KeyFile,
    })
}

#[cfg(not(debug_assertions))]
pub fn debug_credentials(_server: &str) -> Option<Credentials> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn creds(server: &str) -> Credentials {
        Credentials {
            server: server.into(),
            email: "a@exowatt.com".into(),
            name: "A".into(),
            key_id: "k".into(),
            key_name: "Orb Cut Lite for Mac (m)".into(),
            secret: "ocl_abcdefghijklmnopqrstuvwxyz0123456789".into(),
            source: CredentialSource::SignedIn,
        }
    }

    #[test]
    fn normalizes_servers() {
        assert_eq!(normalize_server("https://x.example.com/").as_deref(), Some("https://x.example.com"));
        assert_eq!(normalize_server("http://127.0.0.1:8791/a/b").as_deref(), Some("http://127.0.0.1:8791"));
        assert_eq!(normalize_server("ftp://x"), None);
        assert_eq!(normalize_server("https://user:pw@x.com"), None);
        assert_eq!(normalize_server("nope"), None);
    }

    #[test]
    fn server_precedence() {
        let s = Settings {
            server: Some("https://b.example.com".into()),
            cache_max_gb: None,
        };
        assert_eq!(server_from(Some("https://a.example.com".into()), &s), "https://a.example.com");
        assert_eq!(server_from(None, &s), "https://b.example.com");
        assert_eq!(server_from(Some("garbage".into()), &Settings::default()), DEFAULT_SERVER);
    }

    #[test]
    fn credentials_round_trip_private() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().join("app");
        save_credentials(&d, &creds("https://s.example.com")).unwrap();
        assert_eq!(load_credentials(&d, "https://s.example.com"), Some(creds("https://s.example.com")));
        // another server's key is never used
        assert_eq!(load_credentials(&d, "https://other.example.com"), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(credentials_path(&d)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let dmode = fs::metadata(&d).unwrap().permissions().mode() & 0o777;
            assert_eq!(dmode, 0o700);
        }
        // overwrite works (atomic rename)
        save_credentials(&d, &creds("https://s.example.com")).unwrap();
        delete_credentials(&d).unwrap();
        delete_credentials(&d).unwrap();
        assert_eq!(load_credentials(&d, "https://s.example.com"), None);
    }

    #[test]
    fn debug_format_redacts_the_secret() {
        let s = format!("{:?}", creds("https://s.example.com"));
        assert!(!s.contains("ocl_abc"));
    }
}
