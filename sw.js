// Elite Four keeps a copy of itself on this device, so it opens without a connection.
// The version on the site always comes first. The copy is only used when the site can't be reached within a few seconds.
const KEEP = 'elite-four', HOME = self.registration.scope, BASE = new URL(HOME).pathname;

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(KEEP).then(c => Promise.all([HOME, HOME + 'icon.png'].map(u => c.add(u).catch(() => { })))));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || !u.pathname.startsWith(BASE)) return;
  const name = u.pathname.slice(BASE.length).replace(/^index\.html$/, '');
  if (name && name !== 'icon.png') return;
  const site = (async () => {
    let r = await fetch(u.origin + u.pathname, { cache: 'no-cache' });
    if (!r.ok) return r;
    if (r.redirected) r = new Response(r.body, { headers: r.headers });
    await (await caches.open(KEEP)).put(HOME + name, r.clone());
    return r;
  })();
  e.waitUntil(site.catch(() => { }));
  e.respondWith((async () => {
    const copy = await (await caches.open(KEEP)).match(HOME + name);
    if (!copy) return site;
    const late = new Promise(ok => setTimeout(ok, 4000));
    const r = await Promise.race([site.catch(() => null), late]);
    return r?.ok ? r : copy;
  })());
});
