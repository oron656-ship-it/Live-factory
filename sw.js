const CACHE='live-factory-2026-12-28-pwa-107';
const ASSETS=['./','./index.html','./manifest.webmanifest','./icon-180.svg','./icon-192.svg','./icon-512.svg'];
self.addEventListener('install',e=>{
  // Download and WAIT: no skipWaiting here. The new version applies
  // only when the user taps "סיימתי, אפשר לעדכן" in the page.
  // Fetch every asset bypassing the HTTP cache (GitHub Pages sends
  // max-age=600): addAll could precache the OLD index.html, so the
  // "new" version would still show the old version stamp. Individual
  // puts: one failed icon must not fail the whole install.
  e.waitUntil(caches.open(CACHE).then(c=>Promise.all(ASSETS.map(u=>
    fetch(u+(u.indexOf('?')<0?'?v=107':''),{cache:'no-store'}).then(r=>{if(r.ok)return c.put(u,r);}).catch(()=>{})
  ))));
});
self.addEventListener('message',e=>{
  if(e.data&&e.data.type==='SKIP_WAITING')self.skipWaiting();
});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  // version.json must always come fresh from the network, never from
  // cache, or the update button may never appear.
  if(new URL(e.request.url).pathname.endsWith('/version.json')){
    e.respondWith(fetch(e.request,{cache:'no-store'}));
    return;
  }
  // Cache-first, including documents: the running version stays exactly
  // as-is until the user applies a waiting update. Network is only a
  // fallback when nothing is cached yet.
  if(e.request.mode==='navigate'){
    // After his update tap the page reloads with ?update=... : serve the
    // newest document from the network, never the old cache.
    if(new URL(e.request.url).searchParams.has('update')){
      e.respondWith(fetch(e.request,{cache:'no-store'}).then(r=>{const c=r.clone();caches.open(CACHE).then(x=>x.put('./index.html',c));return r;}).catch(()=>caches.match('./index.html')));
      return;
    }
    e.respondWith(caches.match('./index.html').then(hit=>hit||fetch(e.request).then(r=>{const c=r.clone();caches.open(CACHE).then(x=>x.put('./index.html',c));return r;})));
    return;
  }
  e.respondWith(caches.match(e.request).then(hit=>hit||fetch(e.request).then(r=>{const c=r.clone();caches.open(CACHE).then(x=>x.put(e.request,c));return r;})));
});
