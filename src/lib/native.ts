/**
 * JavaScript wrapper for the mobile app shells' window.LiteDogeApp bridge
 * (Android and iOS). On the web these functions report "not available" and do nothing.
 */

interface NativeAppBridge {
  getCapabilities(): string;
  biometricAvailable(): boolean;
  biometricIsEnabled(): boolean;
  biometricEnable(password: string): void;
  biometricUnlock(): void;
  biometricDisable(): void;
  startBackgroundSync(): void;
  stopBackgroundSync(): void;
  requestNotificationPermission(): void;
  notify(title: string, body: string): void;
  shareText(filename: string, text: string): void;
  openUrl(url: string): void;
  setSecureScreen(enabled: boolean): void;
  /** Read-only GET for the explorer tab (Android and iPhone apps since 1.3.1). */
  httpGet?(type: string, url: string): void;
}

interface NativeEventSink {
  onEvent(type: string, data: string): void;
}

type NativeWindow = Window & {
  LiteDogeApp?: NativeAppBridge;
  __litedogeApp?: NativeEventSink;
};

export interface NativeCapabilities {
  biometric: boolean;
  sdk: number;
  background: boolean;
  /** 'ios' in the iPhone app, 'android' in the Android app, 'other' on the web. */
  platform: 'android' | 'ios' | 'other';
  /** Which unlock the phone offers: Face ID, Touch ID, a fingerprint sensor or none. */
  biometry: 'face' | 'touch' | 'fingerprint' | 'none';
}

interface Waiter {
  resolve: (data: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const waiters = new Map<string, Waiter[]>();
const listeners = new Set<(type: string, data: string) => void>();

const dispatcher: NativeEventSink = {
  onEvent(type: string, data: string) {
    const list = waiters.get(type);
    if (list && list.length) {
      const waiter = list.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(data || '');
    }
    for (const listener of listeners) {
      try {
        listener(type, data || '');
      } catch {
        // A listener must not break the bridge.
      }
    }
  },
};

function nativeWindow(): NativeWindow | null {
  if (typeof window === 'undefined') return null;
  return window as NativeWindow;
}

function bridge(): NativeAppBridge | null {
  return nativeWindow()?.LiteDogeApp ?? null;
}

function installDispatcher(): void {
  const win = nativeWindow();
  if (!win || win.__litedogeApp === dispatcher) return;
  win.__litedogeApp = dispatcher;
}

export function isNativeAppAvailable(): boolean {
  return Boolean(bridge());
}

export function onNativeEvent(listener: (type: string, data: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getNativeCapabilities(): NativeCapabilities {
  const fallback: NativeCapabilities = { biometric: false, sdk: 0, background: false, platform: 'other', biometry: 'none' };
  const api = bridge();
  if (!api) return fallback;
  try {
    const parsed = JSON.parse(api.getCapabilities()) as Partial<NativeCapabilities>;
    const platform: NativeCapabilities['platform'] = parsed.platform === 'ios' ? 'ios' : parsed.platform === 'android' ? 'android' : 'other';
    const biometry: NativeCapabilities['biometry'] =
      parsed.biometry === 'face' || parsed.biometry === 'touch'
        ? parsed.biometry
        : parsed.biometry === 'fingerprint' || (parsed.biometry === undefined && parsed.biometric === true)
          ? 'fingerprint'
          : 'none';
    return {
      biometric: parsed.biometric === true,
      sdk: typeof parsed.sdk === 'number' ? parsed.sdk : 0,
      background: parsed.background === true,
      platform,
      biometry,
    };
  } catch {
    return fallback;
  }
}

/** True in the iPhone (iOS) app. */
export function isIosApp(): boolean {
  return getNativeCapabilities().platform === 'ios';
}

/** Short name of the phone's unlock feature: "Face ID", "Touch ID" or "fingerprint". */
export function biometricName(): string {
  const caps = getNativeCapabilities();
  if (caps.platform === 'ios') {
    if (caps.biometry === 'face') return 'Face ID';
    if (caps.biometry === 'touch') return 'Touch ID';
    return 'biometric unlock';
  }
  return 'fingerprint';
}

/** The same name with a capital letter, for the start of a sentence. */
export function biometricTitle(): string {
  const name = biometricName();
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function waitForEvent(type: string, timeoutMs: number): Promise<string> {
  installDispatcher();
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      const list = waiters.get(type);
      if (list) {
        const index = list.findIndex((item) => item.timer === timer);
        if (index >= 0) list.splice(index, 1);
      }
      reject(new Error('The phone did not answer in time.'));
    }, timeoutMs);
    const list = waiters.get(type) ?? [];
    list.push({ resolve, reject, timer });
    waiters.set(type, list);
  });
}

function parseResult(data: string): { ok: boolean; error?: string; value?: string } {
  try {
    const parsed = JSON.parse(data) as { ok?: boolean; error?: string; value?: string };
    return { ok: parsed.ok === true, error: typeof parsed.error === 'string' ? parsed.error : undefined, value: typeof parsed.value === 'string' ? parsed.value : undefined };
  } catch {
    return { ok: false, error: 'The phone returned an unknown answer.' };
  }
}

export function biometricAvailable(): boolean {
  const api = bridge();
  if (!api) return false;
  try {
    return Boolean(api.biometricAvailable());
  } catch {
    return false;
  }
}

export function biometricIsEnabled(): boolean {
  const api = bridge();
  if (!api) return false;
  try {
    return Boolean(api.biometricIsEnabled());
  } catch {
    return false;
  }
}

export async function biometricEnable(password: string): Promise<{ ok: boolean; error?: string }> {
  const api = bridge();
  if (!api) return { ok: false, error: 'Unlock with fingerprint or Face ID is only available in the mobile app.' };
  installDispatcher();
  const pending = waitForEvent('biometric-enabled', 120_000).then(parseResult);
  try {
    api.biometricEnable(password);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Fingerprint unlock could not be set up.' };
  }
  try {
    return await pending;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Fingerprint unlock could not be set up.' };
  }
}

export async function biometricUnlock(): Promise<{ ok: boolean; password?: string; error?: string }> {
  const api = bridge();
  if (!api) return { ok: false, error: 'Unlock with fingerprint or Face ID is only available in the mobile app.' };
  installDispatcher();
  const pending = waitForEvent('biometric-unlock', 120_000).then(parseResult);
  try {
    api.biometricUnlock();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Fingerprint unlock failed.' };
  }
  try {
    const result = await pending;
    return { ok: result.ok && Boolean(result.value), password: result.value, error: result.error };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Fingerprint unlock failed.' };
  }
}

/** Remove the stored fingerprint unlock data (for example after the wallet is replaced or deleted). */
export function biometricDisable(): void {
  const api = bridge();
  if (!api) return;
  try {
    api.biometricDisable();
  } catch {
    // Best effort.
  }
}

export function startBackgroundSync(): void {
  try {
    bridge()?.startBackgroundSync();
  } catch {
    // Background sync is optional.
  }
}

export function stopBackgroundSync(): void {
  try {
    bridge()?.stopBackgroundSync();
  } catch {
    // Best effort.
  }
}

export function requestNotificationPermission(): void {
  try {
    bridge()?.requestNotificationPermission();
  } catch {
    // Best effort.
  }
}

export function notifyPayment(title: string, body: string): void {
  try {
    bridge()?.notify(title, body);
  } catch {
    // A missing notification is not fatal.
  }
}

export function shareTextNative(filename: string, text: string): boolean {
  const api = bridge();
  if (!api) return false;
  try {
    api.shareText(filename, text);
    return true;
  } catch {
    return false;
  }
}

export function openExternalUrl(url: string): void {
  const api = bridge();
  if (api) {
    try {
      api.openUrl(url);
      return;
    } catch {
      // Fall through to the browser path.
    }
  }
  if (typeof window !== 'undefined') {
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      // The browser blocked the new tab.
    }
  }
}

export function setSecureScreen(enabled: boolean): void {
  try {
    bridge()?.setSecureScreen(enabled);
  } catch {
    // Best effort.
  }
}

export type NativeHttpResult =
  | { ok: true; status: number; body: string }
  | { ok: false; error: string; timedOut: boolean };

const NATIVE_HTTP_FALLBACK = 'Cannot reach the explorer. Check the address and your connection.';
let httpRequestCounter = 0;

/** True when the mobile app shell has the native GET bridge (Android and iPhone apps since 1.3.1). */
export function isNativeHttpGetAvailable(): boolean {
  const api = bridge();
  return Boolean(api && typeof api.httpGet === 'function');
}

/**
 * Read-only GET for the read-only Explorer tab, done by the phone's HTTP client.
 * The phone client does not apply the browser CORS rule, so an explorer that sends no
 * CORS headers still works in the app. Returns null when the app has no GET bridge.
 */
export async function nativeHttpGet(url: string, timeoutMs: number): Promise<NativeHttpResult | null> {
  const api = bridge();
  if (!api || typeof api.httpGet !== 'function') return null;
  installDispatcher();
  httpRequestCounter += 1;
  const eventType = `http-get-${httpRequestCounter}`;
  const pending = waitForEvent(eventType, timeoutMs);
  try {
    api.httpGet(eventType, url);
  } catch {
    // Make sure the pending waiter does not become an unhandled rejection.
    void pending.catch(() => undefined);
    return { ok: false, error: NATIVE_HTTP_FALLBACK, timedOut: false };
  }
  let data: string;
  try {
    data = await pending;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The explorer did not answer in time.', timedOut: true };
  }
  let parsed: { ok?: unknown; status?: unknown; body?: unknown; error?: unknown; timedOut?: unknown };
  try {
    parsed = JSON.parse(data) as typeof parsed;
  } catch {
    return { ok: false, error: 'The phone returned an unknown answer.', timedOut: false };
  }
  if (parsed && parsed.ok === true) {
    return {
      ok: true,
      status: typeof parsed.status === 'number' ? parsed.status : 0,
      body: typeof parsed.body === 'string' ? parsed.body : '',
    };
  }
  const error = parsed && typeof parsed.error === 'string' && parsed.error ? parsed.error : NATIVE_HTTP_FALLBACK;
  return { ok: false, error, timedOut: Boolean(parsed && parsed.timedOut === true) };
}
