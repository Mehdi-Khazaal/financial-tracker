import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ default: { post } }));

const subscription = { endpoint: 'https://push.example.com/a', keys: { p256dh: 'k', auth: 'a' } };

function browser(permission: string, current: unknown = { toJSON: () => subscription }) {
  vi.stubGlobal('Notification', { permission });
  vi.stubGlobal('PushManager', class {});
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager: { getSubscription: async () => current } }) },
  });
}

describe('refreshPushSubscription', () => {
  beforeEach(() => { vi.resetModules(); vi.stubEnv('VITE_VAPID_PUBLIC_KEY', 'key'); post.mockReset(); post.mockResolvedValue({}); });

  it('posts the current subscription once per start and user', async () => {
    browser('granted');
    const { refreshPushSubscription } = await import('./push');
    await refreshPushSubscription(1);
    await refreshPushSubscription(1);
    expect(post.mock.calls).toEqual([['/push/subscribe', subscription]]);
    await refreshPushSubscription(2);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('never subscribes a device that is off, or asks', async () => {
    const { refreshPushSubscription } = await import('./push');
    browser('granted', null);
    await refreshPushSubscription(1);
    browser('default');
    await refreshPushSubscription(2);
    expect(post).not.toHaveBeenCalled();
  });

  it('tries again after a failure', async () => {
    browser('granted');
    post.mockRejectedValueOnce(new Error('offline'));
    const { refreshPushSubscription } = await import('./push');
    await refreshPushSubscription(1);
    await refreshPushSubscription(1);
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe('sw.js pushsubscriptionchange', () => {
  const run = async (event: Record<string, unknown>) => {
    const handlers: Record<string, (e: unknown) => void> = {};
    const subscribe = vi.fn().mockResolvedValue({ endpoint: 'made' });
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    const self = {
      addEventListener: (name: string, fn: (e: unknown) => void) => { handlers[name] = fn; },
      registration: { pushManager: { subscribe } },
    };
    new Function('self', 'fetch', 'caches', readFileSync('public/sw.js', 'utf8'))(self, fetch, {});
    let done: Promise<unknown> = Promise.resolve();
    handlers.pushsubscriptionchange({ ...event, waitUntil: (p: Promise<unknown>) => { done = p; } });
    await done;
    return { subscribe, fetch };
  };

  it('sends the new subscription, making one from the old key if needed', async () => {
    const given = await run({ newSubscription: { endpoint: 'given' } });
    expect(given.subscribe).not.toHaveBeenCalled();
    expect(given.fetch).toHaveBeenCalledWith('/api/push/subscribe', expect.objectContaining({
      method: 'POST', credentials: 'include', body: '{"endpoint":"given"}',
    }));
    const made = await run({ oldSubscription: { options: { applicationServerKey: 'key' } } });
    expect(made.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: 'key' });
    expect(made.fetch.mock.calls[0][1].body).toBe('{"endpoint":"made"}');
  });

  it('does nothing when it has nothing to work from', async () => {
    expect((await run({})).fetch).not.toHaveBeenCalled();
  });
});
