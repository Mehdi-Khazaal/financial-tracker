import api from './api';

// Injected at build time by Vite. Was REACT_APP_VAPID_PUBLIC_KEY under CRA.
const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY ?? '';

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  // Backed by a plain ArrayBuffer so it satisfies `BufferSource` for
  // `pushManager.subscribe` under TypeScript 5.9's stricter typed arrays.
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export async function subscribeToPush(): Promise<boolean> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  if (!VAPID_PUBLIC_KEY) return false;

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return false;

    const reg = await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    const sub = existing ?? await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });

    await api.post('/push/subscribe', sub.toJSON());
    return true;
  } catch (err) {
    console.warn('Push subscription failed:', err);
    return false;
  }
}

export async function unsubscribeFromPush(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await api.post('/push/unsubscribe', { endpoint: sub.endpoint });
      await sub.unsubscribe();
    }
  } catch (err) {
    console.warn('Push unsubscribe failed:', err);
  }
}

let refreshedFor: number | null = null;

/**
 * Tell the server about this device's subscription again, once per app start.
 *
 * The browser can replace a subscription, and the server drops one a push
 * service reported gone. Either way the switch still says "on" while nothing
 * arrives. Posting what the browser holds now repairs both. It never asks for
 * permission and never subscribes a device that was turned off.
 */
export async function refreshPushSubscription(userId: number): Promise<void> {
  if (refreshedFor === userId || !isPushSupported() || getPushPermission() !== 'granted') return;
  refreshedFor = userId;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) await api.post('/push/subscribe', subscription.toJSON());
  } catch {
    refreshedFor = null; // offline: the next page tries again
  }
}

/** How many devices took it; null when none is registered. */
export async function sendTestPush(): Promise<number | null> {
  const response = await api.post<{ delivered: number | null }>('/push/test');
  return response.data.delivered;
}

/**
 * Whether *this device* actually holds a push subscription.
 *
 * `Notification.permission` is not this question and must not be used as a
 * proxy for it: permission survives unsubscribing, so a user who turns
 * notifications off and reloads would see the switch back ON with nothing
 * behind it. Only the PushManager knows.
 *
 * Uses `getRegistration()` rather than `ready`, which never resolves when no
 * service worker is registered and would hang the caller instead of answering.
 */
export async function hasPushSubscription(): Promise<boolean> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return false;
  return (await registration.pushManager.getSubscription()) !== null;
}

/**
 * Whether the build carries a VAPID key. Without one push cannot work in any
 * browser, and the settings page must say that rather than blame the browser.
 */
export function isPushConfigured(): boolean {
  return !!VAPID_PUBLIC_KEY;
}

export function isPushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !!VAPID_PUBLIC_KEY;
}

export function getPushPermission(): NotificationPermission | 'unsupported' {
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission;
}
