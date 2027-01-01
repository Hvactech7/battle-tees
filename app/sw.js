// Wolf service worker — offline cache + auto-update (stale-while-revalidate).
// The app loads instantly from cache and refreshes in the background; a new
// version appears the next time it's opened while online.
const CACHE = 'battletees-1798827366';
// Offline course-map pack: satellite tiles cached cache-first, SURVIVES app
// updates (excluded from the activate cleanup below).
const TILES = 'bt-tiles';
// COURSE DATA KEPT ACROSS UPDATES (Nathan 11/8/2026: his airplane-mode test opened a course his phone had never loaded
// with signal -- no hole map, no photo). The nearby-course index, each course's record and each hole map live in their
// own cache that a deploy does NOT wipe, like TILES, so the app can save the courses around you ahead of time
// (nearbySave in index.html) and a no-signal round still finds them. Records and maps are NETWORK-FIRST: the app's
// CARD_STAMP / GEO_STAMP refreshes re-fetch the same file names and must get the new file whenever there is signal;
// the saved copy answers only when the network can't. The 846 KB index is cache-first, refreshed behind.
const COURSES = 'bt-courses';
// THE HELP PICTURES (Nathan 12/29/2026: "screen shots for the Help section"). A changed picture always gets a new name, so a
// saved one is never out of date: it comes straight from the phone, in a cache of its own that an update doesn't wipe. The
// app saves them once while there is signal (gpSave in index.html) and takes out the ones it no longer shows.
const HELP = 'bt-help';
const CORE = ['./', 'index.html', 'manifest.json', '/icon-180.png', '/icon-512.png', '/banner.jpg', '/wolf.png', '/wolfwin.png', '/wolfcage.png', '/nine.png', '/vegas.png', '/quota.png', '/sixes.png', '/umbrella.png', '/hammer.png', '/bbb.png', '/stroke.png', '/stableford.png', '/bestball.png', '/scramble.png', '/nassau.png', '/skins.png'];
// The map library, vendored. These used to come from unpkg at runtime, so the
// hole map was a live network dependency ON A GOLF COURSE — and being
// cross-origin, the catch-all handler below could not reliably cache them
// either. Precached here they are guaranteed present offline, which is what
// makes the satellite view and the two-finger rotation work with no signal.
// SOFT: a vendor file that 404s must not abort the whole install (see below),
// because an older shell falls back to the CDN and still works.
// 11/4/2026: leaflet-rotate (GPL-3.0) is gone -- the rotation is the app's own code now (index.html installMapRotation).
const VENDOR = ['vendor/leaflet.js', 'vendor/leaflet.css'];

// Safari refuses to let a service worker answer a page load with a response
// that arrived through a redirect ("Response served by service worker has
// redirections") — www→apex, http→https, or the old github.io URL can all
// taint a fetch. Rebuild such responses from their body so the flag is gone
// before anything is cached or served.
const clean = (resp) => {
  if (!resp || !resp.redirected) return Promise.resolve(resp);
  return resp.blob().then((b) => new Response(b, {status: resp.status, statusText: resp.statusText, headers: resp.headers}));
};

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      Promise.all(CORE.map((u) =>
        fetch(new Request(u, {cache: 'reload'})).then(clean).then((r) => {
          if (r && r.status === 200) return c.put(u, r);
          throw new Error('core fetch failed: ' + u);
        })
      ).concat(VENDOR.map((u) =>
        // soft: never let the map library take the whole install down with it
        fetch(new Request(u, {cache: 'reload'})).then(clean).then((r) => {
          if (r && r.status === 200) return c.put(u, r);
        }).catch(() => {})
      )))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== TILES && k !== COURSES && k !== HELP).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) {
    // satellite tiles: cache-first so preloaded holes open instantly offline
    if (u.hostname.endsWith('arcgisonline.com') && u.pathname.includes('/World_Imagery/MapServer/tile/')) {
      e.respondWith(
        caches.open(TILES).then((c) =>
          c.match(req).then((hit) => hit || fetch(req).then((r) => {
            if (r && (r.status === 200 || r.type === 'opaque')) {
              c.put(req, r.clone());
              if (u.search) c.delete(u.origin + u.pathname);   // the same tile saved before 12/14/2026, without ?blankTile=false
            }
            return r;
          }, (err) => c.match(req, {ignoreSearch: true}).then((old) => {   // no signal: a tile saved before the change still answers
            if (old) return old;
            throw err;
          })))
        )
      );
    }
    return;
  }
  // The app shell is the /app/ document. The marketing page at / and the
  // /rules/* pages are separate documents outside this worker's scope.
  const path = new URL(req.url).pathname;
  // relay.json tells the app where the live-sync relay lives. It MUST be
  // network-first — a cache-first copy would pin every phone to a dead host
  // forever. Falls back to the cached copy when offline.
  if (path.endsWith('/relay.json')) {
    e.respondWith(
      fetch(req, {cache: 'no-store'}).then((r) => {
        if (r && r.status === 200) {
          const clone = r.clone();
          caches.open(CACHE).then((c) => c.put(req, clone));
        }
        return r;
      }).catch(() => caches.match(req))
    );
    return;
  }
  // ---- course data: kept across updates (COURSES above) ---------------------
  const isIndex = path === '/courses-index.json';
  if (isIndex || /^\/courses\/[^/]+\.json$/.test(path) || path.startsWith('/geo/')) {
    e.respondWith((async () => {
      const cache = await caches.open(COURSES);
      const fresh = fetch(req).then(clean).then((resp) => {
        if (resp && resp.status === 200) cache.put(req, resp.clone());
        return resp;
      });
      fresh.catch(() => {});
      if (isIndex) {                       // cache-first; the fetch above refreshes it for next time
        const hit = await cache.match(req);
        if (hit) return hit;
        return fresh;
      }
      // a record waits longer for the network (a stale card would be booked as refreshed); a map gives up after 4 s
      const after = (ms) => new Promise((res) => setTimeout(() => res(null), ms));
      const isMap = path.startsWith('/geo/');
      const won = await Promise.race([fresh.catch(() => null), after(isMap ? 4000 : 15000)]);
      if (won) return won;                 // the network answered (whatever it said)
      const hit = await cache.match(req);
      if (hit) return hit;                 // no signal: the saved copy
      // Nothing saved either. On the iPhone a request with no network HANGS rather than failing (Nathan 11/8, airplane
      // mode: "Downloading course map..." on a black map), so give it a few more seconds, then answer "no network" --
      // the app says no signal instead of waiting for ever. The fetch above carries on and saves the file if it lands.
      const late = await Promise.race([fresh.catch(() => null), after(isMap ? 6000 : 0)]);
      return late || Response.error();
    })());
    return;
  }
  if (path.startsWith('/app/help/')) {
    e.respondWith(
      caches.open(HELP).then((c) =>
        c.match(req).then((hit) => hit || fetch(req).then(clean).then((r) => {
          if (r && r.status === 200) c.put(req, r.clone());
          return r;
        }))
      )
    );
    return;
  }
  const isApp = path === '/app/' || path === '/app/index.html';
  // ---- the app document: NETWORK-FIRST -------------------------------------
  // Stale-while-revalidate used to serve the cached copy and refresh the cache
  // behind it, so a new build only appeared on the NEXT launch — which is why
  // updating took two or three restarts. Going to the network first means an
  // online launch is always the current build; the cache is the fallback, so
  // opening it with no signal on the course still works instantly.
  if (isApp) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const fresh = fetch(req.url, {cache: 'no-store'}).then(clean).then((resp) => {
        if (resp && resp.status === 200) cache.put('index.html', resp.clone());
        return resp;
      });
      // Don't let a dead-slow connection hold the app hostage — after a short
      // wait, serve what we have. The fetch above still finishes and updates
      // the cache for next time.
      const timed = new Promise((res) => setTimeout(() => res(null), 3000));
      try {
        const won = await Promise.race([fresh.catch(() => null), timed]);
        if (won && won.status === 200) return won;
      } catch (err) { /* fall through to cache */ }
      const cached = await cache.match('index.html') || await cache.match('./');
      if (cached) return cached.redirected ? clean(cached) : cached;
      return fresh;
    })());
    return;
  }

  // ---- everything else: cache-first, refreshed in the background ------------
  e.respondWith(
    caches.match(req)
      .then((cached) => {
        const safeCached = cached && cached.redirected ? clean(cached) : Promise.resolve(cached);
        return safeCached.then((cachedResp) => {
          const network = fetch(req).then(clean).then((resp) => {
            if (resp && resp.status === 200) {
              const clone = resp.clone();
              caches.open(CACHE).then((c) => c.put(req, clone));
            }
            return resp;
          }).catch(() => cachedResp);
          return cachedResp || network;
        });
      })
  );
});
