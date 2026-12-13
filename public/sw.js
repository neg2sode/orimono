// Orimono's service worker: the app opens from the device, instantly and with no connection.
//
// - The page (index.html) is always served from the device. Meanwhile the newest page is asked
//   for; if it differs, it and the files it needs are downloaded and kept as "next", and every
//   open Orimono is told (a dot on the name, Reload in the menu). The next opening (a refresh,
//   Reload, or opening it again later) uses it.
// - Built files (assets/, named by their contents) are kept once fetched and never change.
// - Other files (icons) are served from the device and refreshed in the background.
// - The sounds (kit/) are left to the page, which keeps them itself by fingerprint.
//
// If this ever misbehaves on people's devices, the way out is to publish a sw.js that only
// unregisters itself and clears its cache:
//   self.addEventListener('install', () => self.skipWaiting());
//   self.addEventListener('activate', (e) => e.waitUntil((async () => {
//     await caches.delete('orimono-shell'); await self.registration.unregister();
//     for (const c of await self.clients.matchAll()) c.navigate(c.url);
//   })()));
// Browsers check this file for changes on every opening, so that reaches everyone.

const SHELL = 'orimono-shell';
const BASE = new URL('./', self.location).pathname; // "/orimono/"
const PAGE = BASE;
const NEXT = `${BASE}__next`; // a newer page, with everything it needs kept, waiting to be used
const CHECK_EVERY = 10 * 60 * 1000; // ask for a newer page at most this often (besides every opening)
let lastCheck = 0;
// A kept file is the right one whatever the request's headers: a page asks for its script with
// an Origin header (crossorigin), and a server's "Vary: Origin" would otherwise make the copy
// fetched here never match, offline.
const ANY = { ignoreVary: true };

self.addEventListener('install', (e) => {
  self.skipWaiting();
  // Keep the page as it is now, with its files, so the very next opening works offline.
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    if (await cache.match(PAGE)) return;
    const html = await fetchPage();
    if (html) { await keepFiles(cache, html); await cache.put(PAGE, pageResponse(html)); }
  })().catch(() => {}));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  if (url.pathname.startsWith(`${BASE}kit/`) || url.pathname.endsWith('/sw.js')) return;
  if (req.mode === 'navigate') return e.respondWith(openPage(e));
  if (url.pathname.startsWith(`${BASE}assets/`)) return e.respondWith(keptForever(req));
  e.respondWith(keptAndRefreshed(req, e));
});

self.addEventListener('message', (e) => {
  // check: is a newer page waiting, or (at most every 10 minutes, or at once when forced, as for a
  // link from a newer Orimono) is there one to fetch?
  if (e.data?.type !== 'check') return;
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    if (await cache.match(NEXT)) e.source?.postMessage({ type: 'update-ready' });
    else if (e.data.force || Date.now() - lastCheck > CHECK_EVERY) {
      const found = await lookForNewer(cache);
      // Asked on purpose (a link from a newer Orimono): say how it went, so the page never waits
      // for something that won't come.
      if (e.data.force && found !== 'ready') e.source?.postMessage({ type: found === 'same' ? 'up-to-date' : 'not-reached' });
    }
  })().catch(() => {}));
});

async function openPage(e) {
  const cache = await caches.open(SHELL);
  // A newer page is waiting, complete: this opening uses it.
  const next = await cache.match(NEXT);
  if (next) {
    await cache.put(PAGE, next.clone());
    await cache.delete(NEXT);
    e.waitUntil(forgetOldFiles(cache, await next.clone().text()).catch(() => {}));
  }
  const page = next ?? await cache.match(PAGE);
  if (page) {
    e.waitUntil(lookForNewer(cache).catch(() => {}));
    return page;
  }
  // Nothing kept yet (the first opening): from the network, kept for next time.
  const html = await fetchPage();
  if (html === null) return fetch(e.request);
  e.waitUntil((async () => { await keepFiles(cache, html); await cache.put(PAGE, pageResponse(html)); })().catch(() => {}));
  return pageResponse(html);
}

/** Ask for the newest page; if it isn't the one in use, keep it and what it needs as next.
 *  Says how it went: 'same' (this is the newest), 'ready', or 'offline' / 'incomplete'. */
async function lookForNewer(cache) {
  lastCheck = Date.now();
  const html = await fetchPage();
  if (html === null) return 'offline';
  const current = await cache.match(PAGE);
  if (current && (await current.text()) === html) { await cache.delete(NEXT); return 'same'; }
  if (!current) { await keepFiles(cache, html); await cache.put(PAGE, pageResponse(html)); return 'same'; }
  const waiting = await cache.match(NEXT);
  if (waiting && (await waiting.text()) === html) return 'ready'; // already waiting, already said
  if (!(await keepFiles(cache, html))) return 'incomplete'; // not all of it arrived: try again next time
  await cache.put(NEXT, pageResponse(html));
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'update-ready' });
  return 'ready';
}

async function fetchPage() {
  try {
    const res = await fetch(PAGE, { cache: 'no-cache' });
    return res.ok ? await res.text() : null;
  } catch { return null; }
}
const pageResponse = (html) => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });

/** The built files a page loads (its script and stylesheet). */
const filesOf = (html) => [...html.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)].map((m) => new URL(m[1], self.location).href);

/** Keep every file the page loads; true if all of them are kept. */
async function keepFiles(cache, html) {
  const results = await Promise.all(filesOf(html).map(async (u) => {
    if (await cache.match(u, ANY)) return true;
    try {
      const res = await fetch(u);
      if (!res.ok) return false;
      await cache.put(u, res);
      return true;
    } catch { return false; }
  }));
  return results.every(Boolean);
}

/** After switching pages: forget built scripts and stylesheets the page in use no longer loads
 *  (fonts are kept: the stylesheet asks for them by name, and they rarely change). */
async function forgetOldFiles(cache, html) {
  const keep = new Set(filesOf(html));
  for (const req of await cache.keys()) {
    const u = req.url;
    if (/\/assets\/[^/]+\.(js|css)$/.test(new URL(u).pathname) && !keep.has(u)) await cache.delete(req);
  }
}

async function keptForever(req) {
  const cache = await caches.open(SHELL);
  const kept = await cache.match(req, ANY);
  if (kept) return kept;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone()).catch(() => {});
  return res;
}

async function keptAndRefreshed(req, e) {
  const cache = await caches.open(SHELL);
  const kept = await cache.match(req, ANY);
  const fresh = fetch(req).then((res) => {
    if (res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  });
  if (kept) { e.waitUntil(fresh.catch(() => {})); return kept; }
  return fresh;
}
