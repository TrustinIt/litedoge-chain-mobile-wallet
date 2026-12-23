import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FileUp, KeyRound } from 'lucide-react';
import { parseVaultBackup } from '../lib/backup';
import { decryptSecret, type VaultMeta, type VaultSecret } from '../lib/wallet';
import { shortAddress } from '../lib/litedoge';
import { Notice, Sheet, Spinner } from './ui';

/** Open an encrypted LiteDoge-Chain Mobile Wallet backup file and unlock it with its wallet password. */
export function RestoreSheet({
  open,
  onClose,
  onRestore,
  replaceWarning = false,
}: {
  open: boolean;
  onClose: () => void;
  onRestore: (meta: VaultMeta, secret: VaultSecret) => void;
  replaceWarning?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [meta, setMeta] = useState<VaultMeta | null>(null);
  const [fileName, setFileName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMeta(null);
    setFileName('');
    setPassword('');
    setError(null);
    setBusy(false);
    if (fileRef.current) fileRef.current.value = '';
  }, [open]);

  async function handleFile(file: File | null | undefined) {
    setError(null);
    setMeta(null);
    setFileName('');
    if (!file) return;
    if (file.size > 2_000_000) {
      setError('This file is too large to be a wallet backup.');
      return;
    }
    try {
      const text = await file.text();
      const parsed = parseVaultBackup(text);
      setMeta(parsed);
      setFileName(file.name || 'backup file');
    } catch (fileError) {
      setError(fileError instanceof Error ? fileError.message : 'This file is not a LiteDoge-Chain Mobile Wallet backup.');
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!meta || !password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const secret = await decryptSecret(meta, password);
      onRestore(meta, secret);
      onClose();
    } catch (unlockError) {
      setError(unlockError instanceof Error ? unlockError.message : 'That password is not correct.');
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} title="Restore from backup file" subtitle="Open an encrypted wallet backup and enter its password. Such restore." onClose={onClose} closeDisabled={busy}>
      <form className="send-form" onSubmit={handleSubmit}>
        {replaceWarning ? (
          <Notice tone="warn">
            <strong>This replaces the wallet on this device.</strong> Without the old recovery phrase you cannot get the old wallet back. The backup must belong to the wallet you want to use.
          </Notice>
        ) : null}

        <label className="field" htmlFor="restore-file">
          <span className="field-label">Wallet backup file (.json)</span>
          <input
            ref={fileRef}
            id="restore-file"
            className="input restore-file-input"
            type="file"
            accept=".json,application/json,text/plain"
            onChange={(event) => void handleFile(event.target.files?.[0])}
            disabled={busy}
          />
          <span className="field-hint">Use the file saved with "Save wallet backup file" in Settings. It is encrypted with your wallet password.</span>
        </label>

        {meta ? (
          <div className="restore-summary">
            <span className="restore-file-name"><FileUp size={16} /> {fileName}</span>
            <span>
              {meta.source === 'mnemonic' ? 'Recovery phrase wallet' : 'Private key (WIF) wallet'} · <span className="mono">{shortAddress(meta.addressHint, 10, 8)}</span>
            </span>
          </div>
        ) : null}

        {meta ? (
          <label className="field" htmlFor="restore-password">
            <span className="field-label">Wallet password for this backup</span>
            <input
              id="restore-password"
              className="input"
              type="password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Enter the wallet password"
              autoComplete="current-password"
              disabled={busy}
            />
          </label>
        ) : null}

        {error ? <Notice tone="error">{error}</Notice> : null}

        <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={!meta || !password || busy}>
          {busy ? <Spinner size={18} light /> : <KeyRound size={18} />}
          {busy ? 'Checking…' : 'Restore wallet'}
        </button>
      </form>
    </Sheet>
  );
}
