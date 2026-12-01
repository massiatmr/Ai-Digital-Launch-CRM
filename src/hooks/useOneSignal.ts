import { useEffect } from 'react';
import OneSignal from 'react-onesignal';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';

const ONESIGNAL_APP_ID =
  import.meta.env.VITE_ONESIGNAL_APP_ID || 'f76a2dea-4b3a-4836-aa08-1987b268f90e';
const SAFARI_WEB_ID =
  import.meta.env.VITE_ONESIGNAL_SAFARI_WEB_ID || 'web.onesignal.auto.09714a24-a3bb-414f-8109-d75a4f07e6fa';
const DEVICE_ID_KEY = 'dlcrm_device_id';

declare global {
  interface Window {
    __onesignal_initialized?: boolean;
    __onesignal_click_bound?: boolean;
    __onesignal_sub_listener_bound?: boolean;
    __onesignal_init_promise?: Promise<void>;
    __onesignal_active_user_id?: string | null;
    __onesignal_last_synced_endpoint?: string;
    __onesignal_sync_inflight?: Promise<boolean> | null;
  }
}

function isPreviewIframe() {
  try {
    if (typeof window === 'undefined') return true;
    if (window.self !== window.top) return true;
  } catch {
    return true;
  }
  return false;
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return '';
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = crypto.randomUUID?.() ?? `dev-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

function detectPlatform(ua: string): string {
  if (/iphone|ipad|ipod/i.test(ua)) return 'iOS';
  if (/android/i.test(ua)) return 'Android';
  if (/macintosh/i.test(ua)) return 'macOS';
  if (/windows/i.test(ua)) return 'Windows';
  if (/linux/i.test(ua)) return 'Linux';
  return 'Web';
}

function detectBrowser(ua: string): string {
  if (/edg\//i.test(ua)) return 'Edge';
  if (/chrome\//i.test(ua) && !/edg\//i.test(ua)) return 'Chrome';
  if (/safari\//i.test(ua) && !/chrome\//i.test(ua)) return 'Safari';
  if (/firefox\//i.test(ua)) return 'Firefox';
  return 'Other';
}

function isStandalonePWA(): boolean {
  if (typeof window === 'undefined') return false;
  // @ts-ignore iOS
  if (window.navigator.standalone === true) return true;
  return window.matchMedia?.('(display-mode: standalone)').matches ?? false;
}

async function persistOneSignalSubscription(userId: string, subscriptionId: string) {
  if (!subscriptionId) return false;

  const endpoint = `onesignal:${subscriptionId}`;

  // In-memory dedupe: skip if we just synced this exact endpoint in this session.
  if (typeof window !== 'undefined' && window.__onesignal_last_synced_endpoint === endpoint) {
    return true;
  }
  // Coalesce concurrent calls for the same endpoint
  if (typeof window !== 'undefined' && window.__onesignal_sync_inflight) {
    return window.__onesignal_sync_inflight;
  }

  const run = (async (): Promise<boolean> => {
    const ua = navigator.userAgent || '';
    const platform = detectPlatform(ua);
    const browser = detectBrowser(ua);
    const standalone = isStandalonePWA();
    const deviceId = getOrCreateDeviceId();
    const label = `${platform} · ${browser}${standalone ? ' (PWA)' : ''}`;

    const payload = {
      user_id: userId,
      endpoint,
      keys_p256dh: 'onesignal',
      keys_auth: 'onesignal',
      device_info: ua.slice(0, 200),
      device_id: deviceId,
      device_label: label,
      platform,
      browser,
      is_standalone: standalone,
      last_seen_at: new Date().toISOString(),
      status: 'active',
      last_success_at: new Date().toISOString(),
      last_error: null,
    } as any;

    // Guard against the (user_id, device_id) unique index:
    // remove any stale row for this device that points to a different endpoint.
    try {
      await supabase
        .from('push_subscriptions')
        .delete()
        .eq('user_id', userId)
        .eq('device_id', deviceId)
        .neq('endpoint', endpoint);
    } catch (cleanupErr) {
      console.warn('Push subscription cleanup skipped', cleanupErr);
    }

    let { error } = await supabase
      .from('push_subscriptions')
      .upsert(payload, { onConflict: 'endpoint' });

    // Fallback: if a residual conflict on (user_id, device_id) still occurs (race),
    // update the existing row in place by (user_id, device_id).
    if (error && (error.code === '23505' || /duplicate key/i.test(error.message || ''))) {
      const { error: updateErr } = await supabase
        .from('push_subscriptions')
        .update(payload)
        .eq('user_id', userId)
        .eq('device_id', deviceId);
      error = updateErr ?? null;
    }

    if (error) {
      console.error('OneSignal subscription sync error', error);
      return false;
    }

    if (typeof window !== 'undefined') {
      window.__onesignal_last_synced_endpoint = endpoint;
    }
    return true;
  })();

  if (typeof window !== 'undefined') {
    window.__onesignal_sync_inflight = run;
    run.finally(() => {
      if (window.__onesignal_sync_inflight === run) {
        window.__onesignal_sync_inflight = null;
      }
    });
  }

  return run;
}

function ensureSubscriptionListener() {
  if (typeof window === 'undefined') return;
  if (window.__onesignal_sub_listener_bound) return;
  try {
    (OneSignal as any).User?.PushSubscription?.addEventListener?.('change', async (event: any) => {
      const subscriptionId = event?.current?.id;
      const userId = window.__onesignal_active_user_id;
      if (!userId || !subscriptionId) return;
      await persistOneSignalSubscription(userId, subscriptionId);
    });
    window.__onesignal_sub_listener_bound = true;
  } catch (e) {
    console.warn('OneSignal subscription listener bind failed', e);
  }
}

async function initOnce(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (isPreviewIframe()) return;
  if (window.__onesignal_init_promise) return window.__onesignal_init_promise;
  if (window.__onesignal_initialized) return;

  window.__onesignal_initialized = true;

  window.__onesignal_init_promise = OneSignal.init({
    appId: ONESIGNAL_APP_ID,
    safari_web_id: SAFARI_WEB_ID,
    allowLocalhostAsSecureOrigin: true,
    serviceWorkerPath: 'OneSignalSDKWorker.js',
    serviceWorkerUpdaterPath: 'OneSignalSDKUpdaterWorker.js',
    serviceWorkerParam: { scope: '/' },
    notifyButton: { enable: false },
    autoResubscribe: true,
  } as any).catch((e: unknown) => {
    console.error('OneSignal init error', e);
    // Allow retry if init really failed (network etc.)
    window.__onesignal_initialized = false;
    window.__onesignal_init_promise = undefined;
  });

  return window.__onesignal_init_promise;
}

function getCurrentExternalId(): string | null {
  try {
    return ((OneSignal as any)?.User?.externalId as string | null) ?? null;
  } catch {
    return null;
  }
}

export async function ensureOneSignalLinked(userId?: string | null): Promise<boolean> {
  if (isPreviewIframe() || !userId) return false;

  window.__onesignal_active_user_id = userId;
  await initOnce();
  ensureSubscriptionListener();

  // Only call login if not already linked to this user — avoids LoginManager churn
  try {
    const currentExternalId = getCurrentExternalId();
    if (currentExternalId !== userId) {
      await OneSignal.login(userId);
    }
  } catch (e) {
    console.error('OneSignal login error', e);
  }

  for (let i = 0; i < 12; i++) {
    try {
      const permissionGranted = OneSignal.Notifications?.permission === true;
      const subscriptionId = (OneSignal as any)?.User?.PushSubscription?.id as string | null;
      const optedIn = Boolean((OneSignal as any)?.User?.PushSubscription?.optedIn);

      if (permissionGranted && subscriptionId) {
        await persistOneSignalSubscription(userId, subscriptionId);
        if (optedIn || i >= 2) return true;
      }
    } catch {
      // ignore transient SDK state
    }
    await wait(500);
  }

  return false;
}

export function useOneSignal() {
  const { user } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (isPreviewIframe()) return;
    let cancelled = false;
    (async () => {
      await initOnce();
      if (cancelled) return;

      if (!window.__onesignal_click_bound) {
        try {
          OneSignal.Notifications.addEventListener('click', (event: any) => {
            const url: string | undefined = event?.notification?.launchURL || event?.notification?.url;
            if (!url) return;
            try {
              const u = new URL(url, window.location.origin);
              if (u.origin === window.location.origin) {
                navigate(u.pathname + u.search + u.hash);
                window.focus();
                return;
              }
            } catch {
              // ignore
            }
            window.location.href = url;
          });
          window.__onesignal_click_bound = true;
        } catch (e) {
          console.warn('OneSignal click handler bind failed', e);
        }
      }

      ensureSubscriptionListener();

      if (!user) return;
      await ensureOneSignalLinked(user.id);
    })();

    return () => {
      cancelled = true;
    };
    // NOTE: intentionally NOT depending on `user` to avoid re-init/logout churn.
    // Linking on user change is handled by the dedicated effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate]);

  // Re-link when user changes — but NEVER call OneSignal.logout() automatically.
  // Auto-logout was causing LoginManager errors and lost subscriptions.
  useEffect(() => {
    if (isPreviewIframe()) return;
    if (!user) {
      window.__onesignal_active_user_id = null;
      return;
    }
    ensureOneSignalLinked(user.id).catch(() => {});
  }, [user?.id]);
}

export async function requestOneSignalPermission(userId?: string | null): Promise<boolean> {
  if (isPreviewIframe()) return false;
  await initOnce();
  ensureSubscriptionListener();

  try {
    if (userId) {
      window.__onesignal_active_user_id = userId;
      const currentExternalId = getCurrentExternalId();
      if (currentExternalId !== userId) {
        await OneSignal.login(userId);
      }
    }

    await OneSignal.Notifications.requestPermission();
    const granted = OneSignal.Notifications.permission === true;
    if (!granted) return false;

    return await ensureOneSignalLinked(userId ?? window.__onesignal_active_user_id ?? null);
  } catch (e) {
    console.error('OneSignal permission error', e);
    return false;
  }
}

export function getOneSignalPermission(): boolean {
  try {
    return OneSignal.Notifications?.permission === true;
  } catch {
    return false;
  }
}

/**
 * Explicit logout — call ONLY when the user manually switches accounts.
 * Never wire this to React lifecycle, auth listeners, or unmount.
 */
export async function explicitOneSignalLogout(): Promise<void> {
  try {
    window.__onesignal_active_user_id = null;
    await OneSignal.logout?.();
  } catch (e) {
    console.warn('OneSignal explicit logout error', e);
  }
}
