import { useEffect, useState, type FormEvent } from 'react';
import { Eye, EyeOff, FileUp, Fingerprint, LockOpen, ShieldCheck } from 'lucide-react';
import { biometricAvailable, biometricIsEnabled, biometricName, biometricUnlock, isNativeAppAvailable } from '../lib/native';
import type { VaultMeta, VaultSecret } from '../lib/wallet';
import { shortAddress } from '../lib/litedoge';
import { RestoreSheet } from './RestoreSheet';
import { ConfirmDialog, Logo, Notice, Spinner } from './ui';

export function Unlock({
  meta,
  onUnlock,
  onForget,
  onRestore,
}: {
  meta: VaultMeta;
  onUnlock: (password: string) => Promise<void>;
  onForget: () => void;
  onRestore: (meta: VaultMeta, secret: VaultSecret) => void;
}) {
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forgotOpen, setForgotOpen] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [bioReady, setBioReady] = useState(false);
  const [bioBusy, setBioBusy] = useState(false);
  // "fingerprint" on Android, "Face ID" or "Touch ID" on iPhone.
  const bioName = biometricName();
  const bioTitle = bioName.charAt(0).toUpperCase() + bioName.slice(1);

  useEffect(() => {
    setBioReady(isNativeAppAvailable() && biometricAvailable() && biometricIsEnabled());
  }, []);

  async function handleBiometric() {
    if (bioBusy || busy) return;
    setBioBusy(true);
    setError(null);
    try {
      const result = await biometricUnlock();
      if (!result.ok || !result.password) {
        setError(result.error || `${bioTitle} unlock failed. Use your wallet password.`);
        setBioBusy(false);
        return;
      }
      setBusy(true);
      try {
        await onUnlock(result.password);
      } catch (unlockError) {
        setError(unlockError instanceof Error ? unlockError.message : 'Could not unlock the wallet. Use your wallet password.');
        setBusy(false);
      }
    } finally {
      setBioBusy(false);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onUnlock(password);
    } catch (unlockError) {
      setError(unlockError instanceof Error ? unlockError.message : 'Could not unlock the wallet.');
      setBusy(false);
    }
  }

  return (
    <div className="unlock-screen">
      <div className="unlock-card">
        <div className="unlock-head">
          <Logo size={72} />
          <p className="eyebrow">LiteDoge-Chain Mobile Wallet · such wow</p>
          <h1>Welcome back, shibe</h1>
          <p className="unlock-wallet">
            {meta.label} · <span className="mono">{shortAddress(meta.addressHint, 10, 8)}</span>
          </p>
        </div>

        <form onSubmit={handleSubmit} className="unlock-form">
          <label className="field" htmlFor="unlock-password">
            <span className="field-label">Wallet password</span>
            <span className="input-wrap">
              <input
                id="unlock-password"
                className="input input-with-action"
                type={visible ? 'text' : 'password'}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="Enter your password"
                autoComplete="current-password"
                autoFocus
                disabled={busy}
              />
              <button type="button" className="input-action" onClick={() => setVisible((v) => !v)} aria-label={visible ? 'Hide password' : 'Show password'} tabIndex={-1}>
                {visible ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </span>
          </label>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={!password || busy}>
            {busy ? <Spinner size={18} light /> : <LockOpen size={18} />}
            {busy ? 'Unlocking…' : 'Unlock wallet'}
          </button>
        </form>

        {bioReady ? (
          <button type="button" className="btn btn-secondary btn-lg btn-block unlock-bio" onClick={() => void handleBiometric()} disabled={busy || bioBusy}>
            {bioBusy ? <Spinner size={18} /> : <Fingerprint size={19} />}
            {bioBusy ? `Waiting for ${bioName}…` : `Unlock with ${bioName}`}
          </button>
        ) : null}

        <p className="unlock-note">
          <ShieldCheck size={15} /> Your password unlocks the encrypted wallet on this device only. Very safe.
        </p>

        <div className="unlock-links">
          <button type="button" className="link-btn" onClick={() => setForgotOpen(true)} disabled={busy}>
            Forgot password?
          </button>
          <button type="button" className="link-btn" onClick={() => setRestoreOpen(true)} disabled={busy}>
            <FileUp size={15} /> Restore from backup file
          </button>
        </div>
      </div>

      <p className="footnote unlock-footer">Keys never leave this device. No RPC client, no server login. Much safe.</p>

      <RestoreSheet open={restoreOpen} onClose={() => setRestoreOpen(false)} onRestore={onRestore} replaceWarning />

      <ConfirmDialog
        open={forgotOpen}
        title="Delete this wallet?"
        message={
          <>
            <p>Your password cannot be recovered. To use this wallet again, you must restore it with its recovery phrase or private key.</p>
            <p className="confirm-strong">Delete the wallet from this device?</p>
          </>
        }
        confirmLabel="Delete wallet"
        danger
        onCancel={() => setForgotOpen(false)}
        onConfirm={() => {
          setForgotOpen(false);
          onForget();
        }}
      />
    </div>
  );
}
