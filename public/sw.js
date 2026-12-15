/* Resale Studio service worker. Deliberately minimal.
 *
 * It caches ONLY static, public build files (scripts, styles, fonts, icons) so the app shell opens quickly
 * from the home screen. It NEVER caches pages, API responses, photos, receipts or anything else that belongs
 * to a signed-in person: private business data must not sit in a browser cache.
 * With no connection, page loads get a small "You're offline" page instead (built in below, so it needs no cache).
 *
 * Updates: a new version installs and then WAITS. The page shows "A new version is ready, tap to refresh" and sends
 * SKIP_WAITING when she taps; only then does the new version take over. Nothing reloads by surprise mid-task.
 * Work waiting to upload is kept by the page in IndexedDB, which this file never touches.
 */
const CACHE = "rs-static-v3";
const STATIC = [/^\/_next\/static\//, /^\/icon(-\d+)?\.(png|svg)$/, /^\/apple-icon\.png$/, /^\/favicon\.ico$/];

const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Offline</title>
<style>html{background:#faf6ef;color:#33302d;font-family:system-ui,-apple-system,sans-serif}main{max-width:22rem;margin:22vh auto 0;padding:0 1.5rem;text-align:center}h1{font-family:Georgia,serif;font-weight:500;font-size:1.6rem;margin:0 0 .5rem}p{color:#6b655f;margin:0 0 1rem;line-height:1.45}button{height:3rem;padding:0 1.5rem;border:0;border-radius:999px;background:#33302d;color:#faf6ef;font-size:1rem}small{display:block;margin-top:1.25rem;color:#6b655f}</style></head>
<body><main><h1>You're offline.</h1><p>This page needs a connection to open.</p><p>Photos and scans that were waiting to upload are still saved on this device. They finish by themselves once you're back online and the app is open.</p><button onclick="location.reload()">Try again</button><small id="s" role="status"></small></main>
<script>addEventListener("online",function(){document.getElementById("s").textContent="Back online. Reloading...";location.reload()});</script></body></html>`;

// No skipWaiting here on purpose: see "Updates" above. The very first install has nothing to wait for and activates at once.
self.addEventListener("install", () => {});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
  // the Alerts screen asks whether this worker can show phone alerts before it subscribes the device
  if (event.data && event.data.type === "rs-push-check" && event.ports && event.ports[0]) event.ports[0].postMessage({ type: "rs-push-ready" });
});

// Phone alerts (Web Push). The payload is JSON: { title, body, url, tag }. Nothing is cached.
// Every push shows a notification: an iPhone that receives a push and shows nothing can lose its subscription.
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(data.title || "Resale Studio", {
    body: data.body || "", tag: data.tag || "resale-studio", data: { url: data.url || "/" }, icon: "/icon-192.png", badge: "/icon-192.png",
  }));
});

// Tapping an alert opens (or focuses) the app at the page it is about. Only addresses on this site are opened.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) { await c.focus(); if ("navigate" in c) await c.navigate(url.href).catch(() => {}); return; } }
    await self.clients.openWindow(url.href);
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;                       // never touch form posts, server actions or uploads
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // signed photo links, direct uploads and anything third-party go straight to the network

  if (STATIC.some((re) => re.test(url.pathname))) {
    // stale-while-revalidate: answer from the cache at once, refresh it in the background
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      const fresh = fetch(req).then((res) => {
        if (res.ok && res.type === "basic") cache.put(req, res.clone()).catch(() => {});
        return res;
      });
      if (hit) { event.waitUntil(fresh.catch(() => {})); return hit; }
      return fresh;
    })());
    return;
  }

  if (req.mode === "navigate") {
    // pages always come from the network and are never stored; offline gets the small page above
    event.respondWith(fetch(req).catch(() => new Response(OFFLINE, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })));
  }
  // everything else (API calls, files, page data): not handled here, so the browser does what it always does
});
