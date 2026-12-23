/**
 * Small on-device connection log for real-network tests.
 * It keeps the newest 200 lines in local storage and never stores keys or passwords.
 */

export interface DiagEntry {
  at: number;
  scope: string;
  message: string;
}

const STORAGE_KEY = 'litedoge.diag.v1';
const MAX_ENTRIES = 200;

function readStored(): DiagEntry[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is DiagEntry => Boolean(item) && typeof item === 'object' && typeof (item as DiagEntry).at === 'number' && typeof (item as DiagEntry).scope === 'string' && typeof (item as DiagEntry).message === 'string')
      .slice(-MAX_ENTRIES);
  } catch {
    return [];
  }
}

let entries: DiagEntry[] = readStored();

function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function persist(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    // The log is optional. Keep it in memory if storage is full or blocked.
  }
}

export function diagLog(scope: string, message: string): void {
  const entry: DiagEntry = { at: Date.now(), scope: clean(scope) || 'app', message: clean(message) || '(empty)' };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
  persist();
}

export function diagError(scope: string, error: unknown): void {
  diagLog(scope, error instanceof Error ? error.message : String(error));
}

export function getDiagEntries(): DiagEntry[] {
  return entries.slice();
}

export function clearDiagnostics(): void {
  entries = [];
  persist();
}

function two(n: number): string {
  return String(n).padStart(2, '0');
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** Plain-text log for copying or sharing with a tester. Info lines come first. */
export function formatDiagnostics(info: string[] = []): string {
  const lines = [...info, ''];
  if (!entries.length) lines.push('(no log lines yet)');
  for (const entry of entries) lines.push(`${formatTime(entry.at)} [${entry.scope}] ${entry.message}`);
  return lines.join('\n');
}
