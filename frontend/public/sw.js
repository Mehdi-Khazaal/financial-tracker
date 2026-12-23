const CACHE = 'fintrack-v7';

// ── Install ───────────────────────────────────────────────────────────────────
self.addEventListener('install', () => self.skipWaiting());

// ── Activate ──────────────────────────────────────────────────────────────────
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ── Fetch: static assets are cached, API calls never, HTML only as a fallback ──
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Skip non-GET, API routes, and cross-origin requests entirely
  if (e.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.origin !== self.location.origin) return;

  // HTML always comes from the network when there is one. Serving a stored
  // index.html while online would pin the PWA to an old fingerprinted JS
  // bundle even after we deploy new code — the reason the app could revert to
  // the pre-redesign UI until the user force-closed and reopened it.
  // So the copy kept here is used in one case only: the network failed, and
  // the choice is between the last version and a browser error page. Every
  // route is the same document, so one copy (under `/`) is enough. It is the
  // empty app shell; no data is in it.
  const isDocument = e.request.mode === 'navigate' || e.request.destination === 'document';
  if (isDocument) {
    e.respondWith(
      fetch(e.request)
        .then(res => {
          const html = (res.headers.get('content-type') || '').includes('text/html');
          if (res.ok && html && !res.redirected) {
            const clone = res.clone();
            e.waitUntil(caches.open(CACHE).then(c => c.put('/', clone)).catch(() => {}));
          }
          return res;
        })
        .catch(() => caches.match('/').then(saved => saved || Response.error()))
    );
    return;
  }

  e.respondWith(
    fetch(e.request)
      .then(res => {
        // Only cache valid successful responses
        if (res.ok && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone).catch(() => {}));
        }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});

// ── Push: show notification ───────────────────────────────────────────────────
self.addEventListener('push', e => {
  let data = { title: 'Fintrack', body: 'You have a new update', icon: '/icon-192.png' };
  try { data = { ...data, ...e.data.json() }; } catch {}

  // Needs-a-category count on the app icon. Never holds back the notification.
  if (typeof data.badge === 'number') {
    const badge = data.badge > 0 ? self.navigator.setAppBadge?.(data.badge) : self.navigator.clearAppBadge?.();
    if (badge) e.waitUntil(badge.catch(() => {}));
  }

  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: data.icon || '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: [100, 50, 100],
      data: { url: data.url || '/' },
      tag: data.tag || 'fintrack',
      renotify: true,
    })
  );
});

// ── Notification click ────────────────────────────────────────────────────────
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      const existing = clients.find(c => c.url.includes(self.location.origin));
      if (existing) return existing.focus().then(c => c.navigate(url));
      return self.clients.openWindow(url);
    })
  );
});

// ── Push: the browser replaced this device's subscription ─────────────────────
// Without this the server keeps sending to the old address until the app is
// opened again. If the session has expired, the next app start repairs it.
self.addEventListener('pushsubscriptionchange', e => {
  const applicationServerKey = e.oldSubscription?.options?.applicationServerKey;
  e.waitUntil((async () => {
    const subscription = e.newSubscription || (applicationServerKey
      && await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }));
    if (!subscription) return;
    await fetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(subscription),
    });
  })().catch(() => {}));
});
