// Orb Cut Lite: register the install-only service worker (/pwa/sw.js: network-only, caches
// nothing) so the browser offers "Install app". Only in a secure context (https, or localhost for
// `ocl serve`); a LAN session over plain http simply isn't installable.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/pwa/sw.js", { scope: "/" }).catch(() => {
      // without the Service-Worker-Allowed header (an older server) fall back to the /pwa/ scope
      navigator.serviceWorker.register("/pwa/sw.js").catch(() => {});
    });
  });
}
