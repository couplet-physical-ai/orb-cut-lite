// Orb Cut Lite service worker: it exists only so the browser offers "Install app". It caches
// nothing and answers nothing: every request (pages, /api, /collab, media Range requests, renders)
// goes to the network exactly as without it. Registered by /pwa/register.js with scope "/" (the
// server sends `Service-Worker-Allowed: /` for this file). To retire it, replace this file with
// one that calls self.registration.unregister() in "activate".
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Network-only. A fetch listener that never calls respondWith() leaves every request to the
// browser; older Chromium needs one to consider the app installable.
self.addEventListener("fetch", () => {});
