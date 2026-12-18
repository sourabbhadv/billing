/* Lazy Billing service worker v46 - boot rescue.
   Navigate: network-first with a 4s timeout, saved copy if network hangs
   (a hanging fetch kept iPhone PWA / desktop on the splash screen).
   New worker takes over immediately and clears old caches. */
var VERSION='lazy-v46';
var SHELL=['./','index.html','manifest.json'];
self.addEventListener('install',function(e){
 e.waitUntil(caches.open(VERSION).then(function(c){return Promise.all(SHELL.map(function(u){return c.add(u).catch(function(){})}))}).then(function(){return self.skipWaiting()}));
});
self.addEventListener('activate',function(e){
 e.waitUntil(caches.keys().then(function(ks){return Promise.all(ks.filter(function(k){return k!==VERSION}).map(function(k){return caches.delete(k)}))}).then(function(){return self.clients.claim()}));
});
self.addEventListener('message',function(e){if(e.data&&e.data.type==='SKIP_WAITING')self.skipWaiting()});
self.addEventListener('fetch',function(e){
 var r=e.request;if(r.method!=='GET')return;
 var u=new URL(r.url);if(u.origin!==location.origin)return;
 if(r.mode==='navigate'){
  var net=fetch(r).then(function(res){var cp=res.clone();caches.open(VERSION).then(function(c){c.put('index.html',cp)});return res});
  var slow=new Promise(function(res){setTimeout(function(){res(null)},4000)});
  e.respondWith(Promise.race([net,slow]).then(function(res){
   if(res)return res;
   return caches.match('index.html').then(function(m){return m||net});
  }).catch(function(){return caches.match('index.html').then(function(m){return m||caches.match('./')})}));
  return}
 e.respondWith(caches.match(r).then(function(m){
  var net=fetch(r).then(function(res){if(res&&res.ok){var cp=res.clone();caches.open(VERSION).then(function(c){c.put(r,cp)})}return res}).catch(function(){return m});
  return m||net}));
});
