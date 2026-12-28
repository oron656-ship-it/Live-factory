const CACHE_PREFIX='live-factory-pwa-';
const CACHE=CACHE_PREFIX+'2026-12-28-v121';
const LEGACY_CACHE='live-factory-2026-12-28-pwa-115';
const VERSION='121';

const ASSETS=[
  './',
  './index.html',
  './manifest.webmanifest',
  './vendor/zip-native.min.js',
  './js/backup-serializer.js',
  './js/backup-archive.js',
  './js/backup-integrity.js',
  './js/backup-store.js',
  './js/backup-snapshot.js',
  './js/restore-staging.js',
  './js/backup-manager.js',
  './js/backup-restore.js',
  './js/backup-mega.js',
  './vendor/megajs.min.js',
  './js/backup-ui.js'
];
const OPTIONAL_ASSETS=['./icon-180.svg','./icon-192.svg','./icon-512.svg'];

self.addEventListener('install',event=>{
  // Critical app code must be fully cached before this worker can wait.
  // A failed download rejects installation and leaves the active version intact.
  event.waitUntil((async()=>{
    const cache=await caches.open(CACHE);
    await Promise.all(ASSETS.map(async url=>{
      const response=await fetch(url+(url.includes('?')?'&':'?')+'v='+VERSION,{cache:'no-store'});
      if(!response.ok)throw new Error('Precache failed: '+url+' ('+response.status+')');
      await cache.put(url,response);
    }));
    // Icons are optional; an icon failure must not block the application update.
    await Promise.all(OPTIONAL_ASSETS.map(async url=>{
      try{
        const response=await fetch(url+'?v='+VERSION,{cache:'no-store'});
        if(response.ok)await cache.put(url,response);
      }catch(_){}
    }));
  })());
});

self.addEventListener('message',event=>{
  if(event.data&&event.data.type==='SKIP_WAITING')self.skipWaiting();
});

self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    const keys=await caches.keys();
    await Promise.all(keys
      .filter(key=>key!==CACHE&&(key.startsWith(CACHE_PREFIX)||key===LEGACY_CACHE))
      .map(key=>caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);

  // Version discovery is always network-only.
  if(url.pathname.endsWith('/version.json')){
    event.respondWith(fetch(event.request,{cache:'no-store'}));
    return;
  }

  // All cache reads/writes are scoped to this application's current cache.
  if(event.request.mode==='navigate'){
    if(url.searchParams.has('update')){
      event.respondWith((async()=>{
        try{
          const response=await fetch(event.request,{cache:'no-store'});
          if(response.ok){
            const cache=await caches.open(CACHE);
            await cache.put('./index.html',response.clone());
          }
          return response;
        }catch(error){
          const cache=await caches.open(CACHE);
          const fallback=await cache.match('./index.html');
          if(fallback)return fallback;
          throw error;
        }
      })());
      return;
    }
    event.respondWith((async()=>{
      const cache=await caches.open(CACHE);
      const cached=await cache.match('./index.html');
      if(cached)return cached;
      const response=await fetch(event.request);
      if(response.ok)await cache.put('./index.html',response.clone());
      return response;
    })());
    return;
  }

  event.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    const cached=await cache.match(event.request);
    if(cached)return cached;
    const response=await fetch(event.request);
    if(response.ok&&url.origin===self.location.origin)await cache.put(event.request,response.clone());
    return response;
  })());
});
