/**
 * Baton service worker (v0.3).
 *
 * Responsibilities:
 *   1. Wake on push and fetch latest turn metadata from `/api/v1/push/latest`
 *   2. Focus or open the relevant session on notification click
 *   3. Clean up any legacy pre-v0.3 caches on activation while preserving push grant cache
 */

const VERSION = 'baton-sw-3';
const CACHE_PREFIX = 'baton-v0.3';
const PUSH_CACHE = 'baton-push-access-v1';
const PUSH_KEY = '/.baton/push-access';
let blockedEpoch = null;

async function pushAccess() {
  try {
    const grant = await (await (await caches.open(PUSH_CACHE)).match(PUSH_KEY))?.text();
    return grant && grant !== blockedEpoch ? grant : null;
  } catch { return null; }
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    try {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name !== PUSH_CACHE && !name.startsWith(CACHE_PREFIX))
          .map((name) => caches.delete(name)),
      );
    } catch {
      // Ignore cache cleanup errors on restricted environments
    }
    await self.clients.claim();
  })());
});

const STATUS_TEXT = {
  ok: '跑完了',
  failed: '这一轮失败了',
  anomaly: '这一轮异常结束',
  aborted: '这一轮被停止了',
};

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let title = 'Baton';
    let body = '那台电脑上有动静了';
    let data = {};
    const epoch = await pushAccess();

    try {
      const res = epoch && await fetch('/api/v1/push/latest', { credentials: 'same-origin', cache: 'no-store' });
      if (res?.ok) {
        const latest = await res.json();
        if (latest?.title && epoch === await pushAccess()) {
          title = latest.title.length > 40 ? `${latest.title.slice(0, 40)}…` : latest.title;
          body = STATUS_TEXT[latest.status] ?? '有更新';
          data = { key: latest.key, epoch };
        }
      }
    } catch {
      // Fallback notification text so iOS Web Push never revokes permission
    }

    await self.registration.showNotification(title, {
      body,
      icon: '/pwa-192.png',
      badge: '/pwa-192.png',
      tag: 'baton-turn',
      renotify: true,
      data,
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const grant = await pushAccess();
    const key = grant && grant === event.notification.data?.epoch && event.notification.data.key;
    const target = key ? `/session/${encodeURIComponent(key)}` : '/';
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) {
        await w.focus();
        if ('navigate' in w) await w.navigate(target);
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const epoch = await pushAccess();
      if (!epoch) return;
      const key = await (await fetch('/api/v1/push/key', { credentials: 'same-origin' })).json();
      if (epoch !== await pushAccess()) return;
      const sub = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key.publicKey,
      });
      if (epoch !== await pushAccess()) return;
      await fetch('/api/v1/push/subscribe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
    } catch {
      // Retry next time the app opens
    }
  })());
});

self.addEventListener('message', (e) => {
  if (e.data === 'version') e.source?.postMessage(VERSION);
  if (e.data?.type === 'baton-push-lock' && typeof e.data.epoch === 'string') {
    const epoch = e.data.epoch;
    blockedEpoch = epoch;
    const remove = async () => {
      const cache = await caches.open(PUSH_CACHE);
      if (await (await cache.match(PUSH_KEY))?.text() === epoch) await cache.delete(PUSH_KEY);
    };
    e.waitUntil((async () => {
      await (self.navigator.locks?.request('baton.push-access', remove) ?? remove());
      for (const notice of await self.registration.getNotifications({ tag: 'baton-turn' })) {
        if (!notice.data?.epoch || notice.data.epoch === epoch) notice.close();
      }
    })());
  }
});
