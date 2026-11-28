/* G4F Chat PWA bootstrap: registers the /chat/ service worker. */
(function () {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;

  // The app shell and dist modules are cached by the service worker. When a
  // new worker takes over, reload once so the page is not left running the
  // previous v2.js bundle and its addon list.
  var hadController = !!navigator.serviceWorker.controller;
  var reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  window.addEventListener('load', function () {
    navigator.serviceWorker
      .register('/chat/sw.js', { scope: '/chat/', updateViaCache: 'none' })
      .catch(function (error) {
        console.warn('[pwa] Service worker registration failed:', error);
      });
  });
})();
