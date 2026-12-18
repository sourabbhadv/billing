/* Lazy Billing v47: kill-switch worker. Old cache-first worker kept serving
   stale HTML / hanging navigations (splash stuck). Delete all caches,
   take over, unregister self. No fetch handler: network only. */
self.addEventListener('install',function(e){e.waitUntil(self.skipWaiting())});
self.addEventListener('activate',function(e){e.waitUntil(caches.keys().then(function(ks){return Promise.all(ks.map(function(k){return caches.delete(k)}))}).then(function(){return self.clients.claim()}).then(function(){return self.registration.unregister()}))});
