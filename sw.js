const CACHE_PREFIX='live-factory-';
const CACHE='live-factory-2026-12-28-pwa-116-cachefix1';
const ASSETS=['./','./index.html','./manifest.webmanifest','./icon-180.svg','./icon-192.svg','./icon-512.svg'];

self.addEventListener('install',event=>{
  // Keep the current worker active until the user explicitly approves the update.
  // A failed core asset must fail installation; the previous cache remains usable.
  event.waitUntil(
    caches.open(CACHE).then(cache=>{
      // Fetch sequentially so a failed install cannot race with unfinished cache writes.
      return ASSETS.reduce((chain,url)=>chain.then(()=>{
        const requestUrl=url+(url.indexOf('?')<0?'?v=116':'&v=116');
        return fetch(requestUrl,{cache:'no-store'}).then(response=>{
          if(!response.ok)throw new Error('Precache failed: '+url+' ('+response.status+')');
          return cache.put(url,response);
        });
      }),Promise.resolve()).catch(error=>{
        return caches.delete(CACHE).then(()=>{throw error;});
      });
    })
  );
});

self.addEventListener('message',event=>{
  if(event.data&&event.data.type==='SKIP_WAITING')self.skipWaiting();
});

self.addEventListener('activate',event=>{
  event.waitUntil(
    caches.keys().then(keys=>Promise.all(keys
      // Only remove caches explicitly owned by this application.
      .filter(key=>key.indexOf(CACHE_PREFIX)===0&&key!==CACHE)
      .map(key=>caches.delete(key))
    )).then(()=>self.clients.claim())
  );
});

self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET')return;
  const url=new URL(request.url);
  if(url.origin!==self.location.origin)return;

  // The version manifest is always checked against the network.
  if(url.pathname.endsWith('/version.json')){
    event.respondWith(fetch(request,{cache:'no-store'}));
    return;
  }

  event.respondWith(caches.open(CACHE).then(cache=>{
    if(request.mode==='navigate'){
      // An approved update requests the newest HTML from the network.
      if(url.searchParams.has('update')){
        // Do not overwrite the active cache until the new worker has installed
        // its complete precache and the user has approved activation.
        return fetch(request,{cache:'no-store'}).then(response=>{
          if(!response.ok)throw new Error('Update navigation failed: '+response.status);
          return response;
        }).catch(()=>cache.match('./index.html'));
      }
      return cache.match('./index.html').then(hit=>{
        if(hit)return hit;
        return fetch(request).then(response=>{
          if(response.ok){
            const copy=response.clone();
            return cache.put('./index.html',copy).then(()=>response);
          }
          return response;
        });
      });
    }

    return cache.match(request).then(hit=>{
      if(hit)return hit;
      return fetch(request).then(response=>{
        if(response.ok){
          const copy=response.clone();
          return cache.put(request,copy).then(()=>response);
        }
        return response;
      });
    });
  }));
});
