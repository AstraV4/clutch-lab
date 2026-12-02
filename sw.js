/* Clutch Lab — service worker : page dispo hors-ligne, images et données officielles en cache */
const V = 'clutchlab-v1', DATA = 'clutchlab-data';
self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(['/', '/manifest.webmanifest', '/icon-192.png'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V && k !== DATA).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
async function trim(c, max){ const ks = await c.keys(); for(let i = 0; i < ks.length - max; i++) await c.delete(ks[i]); }
self.addEventListener('fetch', e => {
  const r = e.request; if(r.method !== 'GET') return;
  const u = new URL(r.url);
  if(u.origin === location.origin){
    if(u.pathname.startsWith('/api/') || u.pathname.startsWith('/auth/')) return;           // stats et connexion : toujours en direct
    if(r.mode === 'navigate'){                                                                // page : réseau d'abord, cache si hors-ligne
      e.respondWith(fetch(r).then(res => { if(res.ok){ const cp = res.clone(); caches.open(V).then(c => c.put('/', cp)); } return res; })
        .catch(() => caches.match('/')));
      return;
    }
    e.respondWith(caches.match(r).then(m => m || fetch(r)));
    return;
  }
  // données et polices officielles : réponse du cache tout de suite, mise à jour en arrière-plan
  if(/(^|\.)valorant-api\.com$|^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname) && r.mode === 'cors'){
    e.respondWith(caches.open(DATA).then(async c => {
      const hit = await c.match(r);
      const net = fetch(r).then(res => { if(res.ok && res.type !== 'opaque'){ c.put(r, res.clone()).then(() => trim(c, 120)); } return res; }).catch(() => hit);
      return hit || net;
    }));
  }
});
