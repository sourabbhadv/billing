/* ezy Billing - service worker (supplied with Batch 9).
   HOW TO USE: this is a NEW file and is NOT active. Your current sw.js was not provided, so I did not replace it.
   If your current sw.js only caches the app (no push, background sync or custom routes), rename this file to sw.js and upload it
   next to index.html. Change VERSION every time you publish a new index.html: that is what makes the "new version" bar appear. */
var VERSION='ezy-v5';
var SHELL=['./','index.html','manifest.json'];
self.addEventListener('install',function(e){
 e.waitUntil(caches.open(VERSION).then(function(c){return Promise.all(SHELL.map(function(u){return c.add(u).catch(function(){})}))}));
 /* no skipWaiting here: the page decides (Update button) so nobody loses an open form */
});
self.addEventListener('activate',function(e){
 e.waitUntil(caches.keys().then(function(ks){return Promise.all(ks.filter(function(k){return k!==VERSION}).map(function(k){return caches.delete(k)}))}).then(function(){return self.clients.claim()}));
});
self.addEventListener('message',function(e){if(e.data&&e.data.type==='SKIP_WAITING')self.skipWaiting()});
self.addEventListener('fetch',function(e){
 var r=e.request;if(r.method!=='GET')return;
 var u=new URL(r.url);if(u.origin!==location.origin)return;/* Supabase, Google, fonts: always straight to the network */
 if(r.mode==='navigate'){/* the page itself: newest first, saved copy when offline */
  e.respondWith(fetch(r).then(function(res){var cp=res.clone();caches.open(VERSION).then(function(c){c.put('index.html',cp)});return res}).catch(function(){return caches.match('index.html').then(function(m){return m||caches.match('./')})}));
  return}
 e.respondWith(caches.match(r).then(function(m){/* other files: instant from cache, refreshed in the background */
  var net=fetch(r).then(function(res){if(res&&res.ok){var cp=res.clone();caches.open(VERSION).then(function(c){c.put(r,cp)})}return res}).catch(function(){return m});
  return m||net}));
});
