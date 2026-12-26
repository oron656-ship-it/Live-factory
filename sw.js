const CACHE='live-factory-2026-12-26-pwa-10';
const ASSETS=['./','./index.html','./manifest.webmanifest','./icon-180.svg','./icon-192.svg','./icon-512.svg'];
self.addEventListener('install',e=>{
  // Download and WAIT: no skipWaiting here. The new version applies
  // only when the user taps "סיימתי, אפשר לעדכן" in the page.
  e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS)));
});
self.addEventListener('message',e=>{
  if(e.data&&e.data.type==='SKIP_WAITING')self.skipWaiting();
});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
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
