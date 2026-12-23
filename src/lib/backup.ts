import { isValidVaultMeta, type VaultMeta } from './wallet';
import { shareTextNative } from './native';

export const BACKUP_FORMAT = 'litedoge-pocket-backup';

/** Encrypted vault as a portable JSON file. The wallet password is still needed to open it. */
export function exportVaultBackup(meta: VaultMeta): string {
  return JSON.stringify(
    {
      format: BACKUP_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      vault: meta,
    },
    null,
    2,
  );
}

export function parseVaultBackup(text: string): VaultMeta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('This file is not a LiteDoge-Chain Mobile Wallet backup.');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('This file is not a LiteDoge-Chain Mobile Wallet backup.');
  const file = parsed as { format?: unknown; version?: unknown; vault?: unknown };
  if (file.format !== BACKUP_FORMAT || file.version !== 1) throw new Error('This file is not a LiteDoge-Chain Mobile Wallet backup.');
  if (!isValidVaultMeta(file.vault)) throw new Error('This backup file is damaged or not supported.');
  return file.vault;
}

export function backupFilename(date = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `litedoge-pocket-backup-${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}.json`;
}

/**
 * Save the backup text. In the Android app it opens the share sheet (so the user can
 * pick Files, Drive or a chat app with "Keep in chat" disabled). On the web it downloads a file.
 */
export function saveBackupText(filename: string, text: string): 'shared' | 'downloaded' | 'failed' {
  if (shareTextNative(filename, text)) return 'shared';
  try {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') return 'failed';
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return 'downloaded';
  } catch {
    return 'failed';
  }
}
