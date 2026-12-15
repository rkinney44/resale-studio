/* Resale Studio service worker. Deliberately minimal.
 *
 * It caches ONLY static, public build files (scripts, styles, fonts, icons) so the app shell opens quickly
 * from the home screen. It NEVER caches pages, API responses, photos, receipts or anything else that belongs
 * to a signed-in person: private business data must not sit in a browser cache.
 * With no connection, page loads get a tiny "You're offline" message instead.
 */
const CACHE = "rs-static-v1";
const STATIC = [/^\/_next\/static\//, /^\/icon(-\d+)?\.(png|svg)$/, /^\/apple-icon\.png$/, /^\/favicon\.ico$/];

const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title>
<style>html{background:#faf6ef;color:#33302d;font-family:system-ui,-apple-system,sans-serif}main{max-width:22rem;margin:28vh auto 0;padding:0 1.5rem;text-align:center}h1{font-family:Georgia,serif;font-weight:500;font-size:1.6rem;margin:0 0 .5rem}p{color:#6b655f;margin:0 0 1.25rem}button{height:3rem;padding:0 1.5rem;border:0;border-radius:999px;background:#33302d;color:#faf6ef;font-size:1rem}</style></head>
<body><main><h1>You're offline.</h1><p>Reconnect to keep working.</p><button onclick="location.reload()">Try again</button></main></body></html>`;

self.addEventListener("install", () => { self.skipWaiting(); });

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;                       // never touch form posts or actions
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;        // signed photo links and anything third-party go straight to the network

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
    // pages always come from the network and are never stored; offline gets the small message above
    event.respondWith(fetch(req).catch(() => new Response(OFFLINE, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })));
  }
  // everything else (API calls, files, page data): not handled here, so the browser does what it always does
});
