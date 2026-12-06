// Offline cache: the whole app (about 46 MB) is stored on first visit, then served from the phone.
// Bump VERSION whenever any file changes so phones pick up the new copy.
const VERSION = "trill-2026-12-06-6";
const FILES = ["./", "index.html", "app.js", "engine.js", "capture.js", "manifest.webmanifest", "icon-180.png", "icon-512.png",
  "data/detector.json", "data/prototypes.bin", "data/features.tflite", "data/NOTICE.md",
  "vendor/litert-core.mjs", "vendor/wasm-utils.mjs",
  "vendor/wasm/litert_wasm_internal.js", "vendor/wasm/litert_wasm_internal.wasm",
  "vendor/wasm/litert_wasm_compat_internal.js", "vendor/wasm/litert_wasm_compat_internal.wasm"];
self.addEventListener("install", e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(keys =>
  Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  e.respondWith(caches.match(e.request, {ignoreSearch: true}).then(r => r || fetch(e.request)));
});
