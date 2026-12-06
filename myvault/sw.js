// マイ保管庫 Service Worker：アプリ本体のキャッシュ（ネットワーク優先）と Android 共有の受け取り
// Drive のデータはキャッシュしない。
const CACHE = 'mv-shell-v3';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'media-date.js', 'manifest.webmanifest',
  'vendor/marked.min.js', 'vendor/purify.min.js', 'icons/icon192.png', 'icons/icon512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('mv-shell-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function receiveShare(req) {
  const scope = self.registration.scope;
  try {
    const fd = await req.formData();
    const cache = await caches.open('mv-share');
    for (const k of await cache.keys()) await cache.delete(k);
    const files = [];
    let i = 0;
    for (const f of fd.getAll('files')) {
      if (!(f instanceof File) || !f.size) continue;
      const key = 'f' + (i++);
      await cache.put(scope + 'share/' + key, new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream' } }));
      files.push({ key, name: f.name, type: f.type, lastModified: f.lastModified });
    }
    const meta = { title: fd.get('title') || '', text: fd.get('text') || '', url: fd.get('url') || '', files };
    await cache.put(scope + 'share/meta', new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
  } catch (e) { /* 受け取れなくてもアプリは開く */ }
  return Response.redirect(scope + '#/share', 303);
}

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  if (e.request.method === 'POST' && u.pathname.endsWith('/share-target')) { e.respondWith(receiveShare(e.request)); return; }
  if (e.request.method !== 'GET' || u.pathname.includes('/share/')) return;
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});
