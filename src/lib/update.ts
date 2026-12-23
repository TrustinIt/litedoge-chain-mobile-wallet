/** Compare dotted numeric versions like "1.2.0" and "1.10.0". Returns -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  return 0;
}

export interface UpdateResult {
  updateAvailable: boolean;
  latest?: string;
  url?: string;
  notes?: string;
}

/**
 * Read an update.json file: { "version": "1.2.0", "url": "https://...", "notes": "..." }.
 * With an empty address the app looks for update.json next to itself (web deployments).
 */
export async function checkForUpdate(currentVersion: string, updateUrl: string): Promise<UpdateResult> {
  const raw = (updateUrl || '').trim();
  let target: URL;
  try {
    if (raw) {
      target = new URL(raw);
    } else {
      if (typeof document === 'undefined') throw new Error('No update address.');
      target = new URL('update.json', document.baseURI);
    }
  } catch {
    throw new Error('Enter a full http:// or https:// address for the update file.');
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('The update address must start with http:// or https://.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  let response: Response;
  try {
    response = await fetch(target.toString(), { cache: 'no-store', signal: controller.signal, headers: { accept: 'application/json' } });
  } catch {
    clearTimeout(timer);
    throw new Error('Cannot reach the update file. Check your connection and the address.');
  }
  clearTimeout(timer);
  if (!response.ok) throw new Error(`The update file did not load (HTTP ${response.status}).`);
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error('The update file is not valid JSON.');
  }
  const info = data as { version?: unknown; url?: unknown; notes?: unknown };
  if (typeof info.version !== 'string' || !/^\d+(\.\d+){1,3}$/.test(info.version)) {
    throw new Error('The update file has no valid version.');
  }
  const url = typeof info.url === 'string' && /^https?:\/\//i.test(info.url) ? info.url : undefined;
  return {
    updateAvailable: compareVersions(info.version, currentVersion) > 0,
    latest: info.version,
    url,
    notes: typeof info.notes === 'string' ? info.notes.slice(0, 500) : undefined,
  };
}
