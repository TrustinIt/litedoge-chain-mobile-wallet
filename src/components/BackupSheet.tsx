import { useEffect, useState, type FormEvent } from 'react';
import { Copy, Eye, EyeOff, KeyRound } from 'lucide-react';
import { decryptSecret, type VaultMeta, type VaultSecret } from '../lib/wallet';
import { copyText } from '../lib/format';
import { Notice, Sheet, Spinner, WordGrid, useToast } from './ui';

export function BackupSheet({ open, onClose, meta }: { open: boolean; onClose: () => void; meta: VaultMeta }) {
  const { notify } = useToast();
  const isMnemonic = meta.source === 'mnemonic';
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<VaultSecret | null>(null);

  useEffect(() => {
    setPassword('');
    setVisible(false);
    setBusy(false);
    setError(null);
    setSecret(null);
  }, [open]);

  async function handleReveal(event: FormEvent) {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const decrypted = await decryptSecret(meta, password);
      setSecret(decrypted);
      setPassword('');
    } catch {
      setError('That password is not correct.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCopy() {
    const text = isMnemonic ? secret?.mnemonic : secret?.wif;
    if (!text) return;
    const ok = await copyText(text);
    notify(ok ? (isMnemonic ? 'Recovery phrase copied. Keep it secret.' : 'Private key copied. Keep it secret.') : 'Copy failed. Select the text and copy it manually.', ok ? 'success' : 'error');
  }

  return (
    <Sheet
      open={open}
      title={isMnemonic ? 'Recovery phrase' : 'Private key'}
      subtitle={secret ? 'Keep this secret. Anyone who sees it can take your coins. Much secret.' : 'Confirm your password to view your backup. Very safe.'}
      onClose={() => {
        setSecret(null);
        setPassword('');
        onClose();
      }}
      size="tall"
    >
      {!secret ? (
        <form className="send-form" onSubmit={handleReveal}>
          <Notice tone="warn">
            <strong>Make sure nobody can see your screen.</strong> Do not show this on a video call, stream or shared screen.
          </Notice>
          <label className="field" htmlFor="backup-password">
            <span className="field-label">Wallet password</span>
            <span className="input-wrap">
              <input
                id="backup-password"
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
            {busy ? <Spinner size={18} light /> : <KeyRound size={18} />}
            {busy ? 'Checking…' : isMnemonic ? 'Show recovery phrase' : 'Show private key'}
          </button>
        </form>
      ) : (
        <div className="send-form">
          {isMnemonic && secret.mnemonic ? (
            <>
              <p className="field-label">Write these words on paper, in this order:</p>
              <WordGrid words={secret.mnemonic.split(' ')} />
            </>
          ) : (
            <>
              <p className="field-label">Your private key (WIF)</p>
              <div className="secret-box mono wrap">{secret.wif}</div>
            </>
          )}
          <button type="button" className="btn btn-secondary btn-block" onClick={handleCopy}>
            <Copy size={17} /> Copy {isMnemonic ? 'words' : 'private key'}
          </button>
          <Notice tone="warn">
            Never type these words or this key into a website, chat or message. LiteDoge-Chain Mobile Wallet staff will never ask for them.
          </Notice>
          <button type="button" className="btn btn-primary btn-lg btn-block" onClick={onClose}>
            Done
          </button>
        </div>
      )}
    </Sheet>
  );
}
