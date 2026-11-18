//! The two pages the app draws itself: sign-in (in the app's window) and the browser's callback
//! result. Restrained, the web app's tokens (dark, neutral ink buttons; the mark is the only
//! colour), no external resources: the mark is inlined as a data URI.

use super::State;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;

const MARK: &[u8] = include_bytes!("../../../web/assets/brand/icon-color.png");

fn mark_uri() -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(MARK))
}

pub fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

const STYLE: &str = r#"
:root { color-scheme: dark; }
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  background: #0f1115; color: #eceef2;
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Inter", system-ui, "Helvetica Neue", sans-serif;
  display: grid; place-items: center; -webkit-font-smoothing: antialiased;
}
main { width: min(420px, calc(100vw - 48px)); text-align: center; }
.mark { width: 56px; height: 56px; display: block; margin: 0 auto 22px; }
h1 { font-size: 22px; font-weight: 640; letter-spacing: -0.01em; margin: 0 0 8px; }
p { color: #a4aab6; margin: 0 0 6px; }
.small { font-size: 12px; color: #929aa8; }
.actions { margin: 26px 0 18px; display: flex; flex-direction: column; gap: 10px; align-items: center; }
button {
  font: inherit; font-weight: 560; border-radius: 10px; cursor: pointer; padding: 0 18px; height: 38px;
  border: 1px solid rgba(255,255,255,0.11); background: #1a1d23; color: #eceef2;
}
button.primary { background: #e7eaef; color: #0f1115; border-color: #e7eaef; min-width: 220px; }
button.primary:hover { background: #ffffff; }
button.link { background: none; border: none; color: #a4aab6; height: auto; padding: 2px 6px; font-weight: 500; }
button.link:hover { color: #eceef2; }
button:disabled { opacity: 0.55; cursor: default; }
button:focus-visible { outline: 2px solid #7aa2f7; outline-offset: 2px; }
.note { min-height: 21px; }
.error { color: #eceef2; background: #1a1d23; border: 1px solid rgba(255,255,255,0.11); border-radius: 10px; padding: 10px 12px; margin-top: 14px; text-align: left; }
.spinner { display: inline-block; width: 12px; height: 12px; border-radius: 50%; border: 2px solid rgba(255,255,255,0.18); border-top-color: #eceef2; animation: spin 0.9s linear infinite; vertical-align: -1px; margin-right: 8px; }
@keyframes spin { to { transform: rotate(360deg); } }
[hidden] { display: none !important; }
"#;

/// the sign-in page in the app's window
pub fn signin_page(st: &State) -> String {
    let server = escape(&st.cfg.server);
    let host = escape(st.cfg.server.trim_start_matches("https://").trim_start_matches("http://"));
    format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Orb Cut Lite</title><style>{STYLE}</style></head>
<body><main>
  <img class="mark" src="{mark}" alt="">
  <h1>Orb Cut Lite</h1>
  <p>Edit video together, live, with an agent.</p>
  <div class="actions">
    <button class="primary" id="go" type="button">Sign in with Exowatt</button>
    <div class="note" id="note" aria-live="polite"></div>
    <div id="waiting" hidden>
      <button class="link" id="again" type="button">Open the browser again</button>
      <button class="link" id="cancel" type="button">Cancel</button>
    </div>
  </div>
  <p class="small">Signing in opens your browser to confirm with Exowatt SSO.<br>Connected to {host}.</p>
  <div class="error" id="err" role="alert" hidden></div>
</main>
<script>
(() => {{
  const go = document.getElementById("go"), note = document.getElementById("note");
  const waiting = document.getElementById("waiting"), err = document.getElementById("err");
  const post = (p) => fetch(p, {{ method: "POST", headers: {{ "content-type": "application/json" }}, body: "{{}}", credentials: "same-origin" }});
  let timer = null;
  function show(s) {{
    if (s.state === "signed_in") {{ location.replace("/"); return; }}
    const w = s.state === "waiting";
    go.disabled = w;
    waiting.hidden = !w;
    note.innerHTML = w ? '<span class="spinner" aria-hidden="true"></span>Waiting for the browser…' : "";
    err.hidden = s.state !== "error" || !s.error;
    err.textContent = s.error || "";
    if (w && !timer) timer = setInterval(poll, 800);
    if (!w && timer) {{ clearInterval(timer); timer = null; }}
  }}
  async function poll() {{
    try {{ const r = await fetch("/desktop/signin/status", {{ credentials: "same-origin" }}); if (r.ok) show(await r.json()); }} catch {{}}
  }}
  async function start() {{
    go.disabled = true;
    try {{
      const r = await post("/desktop/signin/start");
      if (!r.ok) {{ const b = await r.json().catch(() => ({{}})); show({{ state: "error", error: b.detail || "Could not start signing in." }}); go.disabled = false; return; }}
    }} catch (e) {{ show({{ state: "error", error: String(e) }}); go.disabled = false; return; }}
    poll();
  }}
  go.addEventListener("click", start);
  document.getElementById("again").addEventListener("click", start);
  document.getElementById("cancel").addEventListener("click", async () => {{ await post("/desktop/signin/cancel").catch(() => {{}}); poll(); }});
  poll();
}})();
</script>
<!-- server: {server} -->
</body></html>"#,
        mark = mark_uri(),
    )
}

/// the page the browser shows after the redirect back to the app
pub fn callback_page(ok: bool, title: &str, text: &str) -> String {
    let title = escape(title);
    let text = escape(text);
    let close = if ok { "<p class=\"small\">This tab can be closed.</p>" } else { "" };
    format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>{title} · Orb Cut Lite</title><style>{STYLE}</style></head>
<body><main>
  <img class="mark" src="{mark}" alt="">
  <h1>{title}</h1>
  <p>{text}</p>
  {close}
</main></body></html>"#,
        mark = mark_uri(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_html() {
        assert_eq!(escape("<a href=\"x\">'&'</a>"), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
        let p = callback_page(false, "<script>", "x");
        assert!(!p.contains("<script>x"));
        assert!(p.contains("&lt;script&gt;"));
    }
}
