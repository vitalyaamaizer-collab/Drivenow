const CACHE="topavto-pwa-shell-v2";
const SHELL=[
  "./",
  "./index.html",
  "./admin.html",
  "./operations.html",
  "./offline.html",
  "./manifest.json",
  "./icon.svg",
  "./logo-topavto.webp"
];

async function cacheSafeResponse(request,response){
  if(!response||!response.ok||response.type==="opaque")return;
  const control=response.headers.get("cache-control")||"";
  if(/no-store|private/i.test(control))return;
  const url=new URL(request.url);
  if(url.origin!==self.location.origin||url.pathname.startsWith("/api/"))return;
  const cache=await caches.open(CACHE);
  await cache.put(request,response.clone());
}

self.addEventListener("install",event=>{
  event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()));
});

self.addEventListener("activate",event=>{
  event.waitUntil(
    caches.keys()
      .then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key))))
      .then(()=>self.clients.claim())
  );
});

self.addEventListener("fetch",event=>{
  const request=event.request;
  if(request.method!=="GET")return;
  const url=new URL(request.url);
  if(url.origin!==self.location.origin||url.pathname.startsWith("/api/"))return;

  if(request.mode==="navigate"){
    event.respondWith((async()=>{
      try{
        const response=await fetch(request);
        await cacheSafeResponse(request,response);
        return response;
      }catch{
        return await caches.match(request,{ignoreSearch:true})
          ||await caches.match("./offline.html")
          ||new Response("Нет подключения к интернету. Повторите попытку позже.",{
            status:503,
            headers:{"Content-Type":"text/plain; charset=utf-8"}
          });
      }
    })());
    return;
  }

  if(!["script","style","image","font"].includes(request.destination))return;
  event.respondWith((async()=>{
    const cached=await caches.match(request);
    if(cached)return cached;
    try{
      const response=await fetch(request);
      await cacheSafeResponse(request,response);
      return response;
    }catch{
      return new Response("Ресурс недоступен без подключения к интернету.",{
        status:503,
        headers:{"Content-Type":"text/plain; charset=utf-8"}
      });
    }
  })());
});
