import { useMemo, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Blocks,
  Check,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileUp,
  KeyRound,
  LockKeyhole,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import { LDOGE } from '../lib/litedoge';
import {
  WalletKeys,
  createMeta,
  encryptSecret,
  isValidMnemonic,
  newMnemonic12,
  normalizeMnemonic,
  validateNewPassword,
  type VaultMeta,
  type VaultSecret,
} from '../lib/wallet';
import { copyText } from '../lib/format';
import { Logo, Notice, Spinner, WordGrid, cx, useToast } from './ui';
import { RestoreSheet } from './RestoreSheet';

interface OnboardingProps {
  onReady: (meta: VaultMeta, secret: VaultSecret) => void;
  onRestore: (meta: VaultMeta, secret: VaultSecret) => void;
}

type OnboardingMode = 'welcome' | 'create' | 'import';

export function Onboarding({ onReady, onRestore }: OnboardingProps) {
  const [mode, setMode] = useState<OnboardingMode>('welcome');
  if (mode === 'create') return <CreateWallet onBack={() => setMode('welcome')} onReady={onReady} />;
  if (mode === 'import') return <ImportWallet onBack={() => setMode('welcome')} onReady={onReady} />;
  return <Welcome onCreate={() => setMode('create')} onImport={() => setMode('import')} onRestore={onRestore} />;
}

function Welcome({ onCreate, onImport, onRestore }: { onCreate: () => void; onImport: () => void; onRestore: OnboardingProps['onRestore'] }) {
  const [restoreOpen, setRestoreOpen] = useState(false);
  return (
    <div className="onboarding">
      <div className="onboarding-top">
        <Logo size={84} />
        <div>
          <p className="eyebrow">LiteDoge Chain wallet · much wow</p>
          <h1 className="onboarding-title">LiteDoge-Chain Mobile Wallet</h1>
        </div>
        <p className="onboarding-lead">A simple self-custody wallet for LiteDoge Chain. Your keys stay on your phone. No RPC setup. Such wow.</p>
      </div>

      <ul className="feature-list">
        <li>
          <span className="feature-icon"><ShieldCheck size={19} /></span>
          <div>
            <strong>Such self-custody</strong>
            <span>Your recovery phrase and keys never leave this device. Very safe.</span>
          </div>
        </li>
        <li>
          <span className="feature-icon"><Zap size={19} /></span>
          <div>
            <strong>No RPC client · wow</strong>
            <span>Use a chain service, or the built-in light node that talks to LiteDoge peers.</span>
          </div>
        </li>
        <li>
          <span className="feature-icon"><Blocks size={19} /></span>
          <div>
            <strong>Much coin: hold, receive and send LDOGE</strong>
            <span>Sign payments on your device and track them in one place.</span>
          </div>
        </li>
      </ul>

      <div className="onboarding-actions">
        <button type="button" className="btn btn-primary btn-lg" onClick={onCreate}>
          <Sparkles size={19} /> Create a new wallet
        </button>
        <button type="button" className="btn btn-secondary btn-lg" onClick={onImport}>
          <KeyRound size={19} /> Import a wallet
        </button>
        <button type="button" className="btn btn-ghost btn-lg" onClick={() => setRestoreOpen(true)}>
          <FileUp size={19} /> Restore from backup file
        </button>
      </div>
      <p className="footnote">{LDOGE.name} mainnet · {LDOGE.ticker} · This app never shows RPC screens or asks for node credentials. Much safe.</p>
      <RestoreSheet open={restoreOpen} onClose={() => setRestoreOpen(false)} onRestore={onRestore} />
    </div>
  );
}

function shuffle<T>(items: T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function PasswordInput({
  id,
  label,
  value,
  onChange,
  placeholder,
  autoComplete = 'new-password',
  autoFocus = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoComplete?: string;
  autoFocus?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <label className="field" htmlFor={id}>
      <span className="field-label">{label}</span>
      <span className="input-wrap">
        <input
          id={id}
          className="input input-with-action"
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder || 'At least 8 characters'}
          autoComplete={autoComplete}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={autoFocus}
        />
        <button
          type="button"
          className="input-action"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? 'Hide password' : 'Show password'}
          tabIndex={-1}
        >
          {visible ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </span>
    </label>
  );
}

// ------------------------------------------------------------- create wallet

type CreateStep = 'phrase' | 'verify' | 'password';

function CreateWallet({ onBack, onReady }: { onBack: () => void; onReady: OnboardingProps['onReady'] }) {
  const { notify } = useToast();
  const words = useMemo(() => newMnemonic12().split(' '), []);
  const mnemonic = words.join(' ');
  const [step, setStep] = useState<CreateStep>('phrase');
  const [saved, setSaved] = useState(false);
  const [quizError, setQuizError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<number, string>>({});

  const quiz = useMemo(() => {
    const indexes = shuffle(words.map((_, i) => i)).slice(0, 3).sort((a, b) => a - b);
    return indexes.map((index) => {
      const others = shuffle(words.filter((w) => w !== words[index])).slice(0, 3);
      return { index, options: shuffle([words[index], ...others]) };
    });
  }, [words]);

  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleCopy() {
    const ok = await copyText(mnemonic);
    notify(ok ? 'Recovery phrase copied. Keep it secret.' : 'Copy failed. Select the words and copy them manually.', ok ? 'success' : 'error');
  }

  function submitQuiz() {
    const wrong = quiz.some((item) => answers[item.index] !== words[item.index]);
    if (wrong) {
      setQuizError('One or more words are wrong. Check your paper backup and try again.');
      return;
    }
    setQuizError(null);
    setStep('password');
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const passwordError = validateNewPassword(password);
    if (passwordError) return setError(passwordError);
    if (password !== confirm) return setError('The two passwords do not match.');
    setBusy(true);
    try {
      // Let the button paint its busy state before the key derivation starts.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const secret: VaultSecret = { mnemonic };
      const keys = new WalletKeys(secret);
      const addressHint = keys.receiveAddresses[0];
      keys.destroy();
      const meta = await encryptSecret(
        secret,
        password,
        createMeta({ source: 'mnemonic', addressHint, backupConfirmed: true, restoreStart: 'new' }),
      );
      onReady(meta, secret);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : 'Could not create the wallet.');
      setBusy(false);
    }
  }

  return (
    <div className="onboarding">
      <button type="button" className="back-link" onClick={() => (step === 'phrase' ? onBack() : step === 'verify' ? setStep('phrase') : setStep('verify'))} disabled={busy}>
        <ArrowLeft size={17} /> Back
      </button>

      {step === 'phrase' && (
        <div className="onboarding-step">
          <p className="eyebrow">Step 1 of 3 · such secret</p>
          <h1>Your recovery phrase</h1>
          <p className="step-lead">
            These 12 words can restore your wallet on any device. Write them on paper, in this order. Keep them private. Much secret.
          </p>
          <WordGrid words={words} />
          <div className="row-between">
            <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopy}>
              <Copy size={16} /> Copy words
            </button>
          </div>
          <Notice tone="warn">
            Anyone with these words can take your coins. Never share them. LiteDoge-Chain Mobile Wallet staff will never ask for them.
          </Notice>
          <label className="check-row">
            <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} />
            <span>I wrote down all 12 words on paper.</span>
          </label>
          <button type="button" className="btn btn-primary btn-lg btn-block" disabled={!saved} onClick={() => setStep('verify')}>
            Continue <ChevronRight size={18} />
          </button>
        </div>
      )}

      {step === 'verify' && (
        <div className="onboarding-step">
          <p className="eyebrow">Step 2 of 3 · much careful</p>
          <h1>Check your backup</h1>
          <p className="step-lead">Choose the correct word from your paper backup for each position. Very shibe.</p>
          <div className="quiz-list">
            {quiz.map((item) => (
              <div className="quiz-card" key={item.index}>
                <div className="quiz-label">Word #{item.index + 1}</div>
                <div className="quiz-options">
                  {item.options.map((option) => {
                    const selected = answers[item.index] === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        className={cx('chip', selected && 'chip-selected')}
                        onClick={() => setAnswers((prev) => ({ ...prev, [item.index]: option }))}
                      >
                        {selected ? <Check size={15} /> : null}
                        {option}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          {quizError ? <Notice tone="error">{quizError}</Notice> : null}
          <button type="button" className="btn btn-primary btn-lg btn-block" onClick={submitQuiz} disabled={quiz.some((item) => !answers[item.index])}>
            Continue <ChevronRight size={18} />
          </button>
        </div>
      )}

      {step === 'password' && (
        <form className="onboarding-step" onSubmit={handleCreate}>
          <p className="eyebrow">Step 3 of 3 · such safe</p>
          <h1>Set a wallet password</h1>
          <p className="step-lead">This password locks your wallet on this device. It does not leave your phone and is never sent to a server.</p>
          <PasswordInput id="create-password" label="New password" value={password} onChange={setPassword} autoFocus />
          <PasswordInput id="create-confirm" label="Confirm password" value={confirm} onChange={setConfirm} placeholder="Type the password again" />
          <Notice tone="warn">
            LiteDoge-Chain Mobile Wallet cannot reset this password. If you forget it, delete the wallet and restore it with your recovery phrase.
          </Notice>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy || !password || !confirm}>
            {busy ? <Spinner size={18} light /> : <LockKeyhole size={18} />}
            {busy ? 'Creating your wallet…' : 'Create wallet'}
          </button>
          <p className="footnote">Your keys are encrypted with AES-256-GCM on this device. Key derivation takes a few seconds on some phones.</p>
        </form>
      )}

      <p className="step-dots" aria-hidden="true">
        <span className={cx(step === 'phrase' && 'dot-active')} />
        <span className={cx(step === 'verify' && 'dot-active')} />
        <span className={cx(step === 'password' && 'dot-active')} />
      </p>
    </div>
  );
}

// ------------------------------------------------------------- import wallet

function ImportWallet({ onBack, onReady }: { onBack: () => void; onReady: OnboardingProps['onReady'] }) {
  const [source, setSource] = useState<'mnemonic' | 'wif'>('mnemonic');
  const [phrase, setPhrase] = useState('');
  const [wif, setWif] = useState('');
  const [showWif, setShowWif] = useState(false);
  const [scan, setScan] = useState<'checkpoint' | 'recent'>('checkpoint');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function switchSource(next: 'mnemonic' | 'wif') {
    setSource(next);
    setError(null);
  }

  async function handleImport(event: FormEvent) {
    event.preventDefault();
    setError(null);
    let secret: VaultSecret;
    let addressHint: string;
    if (source === 'mnemonic') {
      const normalized = normalizeMnemonic(phrase);
      if (!normalized) return setError('Enter your recovery phrase.');
      if (!isValidMnemonic(normalized)) return setError('That recovery phrase is not valid. Check the spelling and word order.');
      secret = { mnemonic: normalized };
      try {
        const keys = new WalletKeys(secret);
        addressHint = keys.receiveAddresses[0];
        keys.destroy();
      } catch (keyError) {
        return setError(keyError instanceof Error ? keyError.message : 'Cannot use this recovery phrase.');
      }
    } else {
      const trimmed = wif.trim();
      if (!trimmed) return setError('Enter your private key (WIF).');
      secret = { wif: trimmed };
      try {
        const keys = new WalletKeys(secret);
        addressHint = keys.receiveAddresses[0];
        keys.destroy();
      } catch (keyError) {
        return setError(keyError instanceof Error ? keyError.message : 'This is not a valid LiteDoge private key.');
      }
    }
    const passwordError = validateNewPassword(password);
    if (passwordError) return setError(passwordError);
    if (password !== confirm) return setError('The two passwords do not match.');

    setBusy(true);
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const meta = await encryptSecret(
        secret,
        password,
        createMeta({
          source,
          addressHint,
          backupConfirmed: true,
          restoreStart: scan === 'recent' ? 'recent' : 'checkpoint',
        }),
      );
      onReady(meta, secret);
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : 'Could not import the wallet.');
      setBusy(false);
    }
  }

  return (
    <div className="onboarding">
      <button type="button" className="back-link" onClick={onBack} disabled={busy}>
        <ArrowLeft size={17} /> Back
      </button>
      <form className="onboarding-step" onSubmit={handleImport}>
        <p className="eyebrow">Import wallet · much wow</p>
        <h1>Use an existing wallet</h1>
        <p className="step-lead">Enter a recovery phrase or a private key. The secret is encrypted on this device before it is saved. Such restore.</p>

        <div className="segmented" role="tablist" aria-label="Import type">
          <button type="button" role="tab" aria-selected={source === 'mnemonic'} className={cx(source === 'mnemonic' && 'segmented-active')} onClick={() => switchSource('mnemonic')}>
            Recovery phrase
          </button>
          <button type="button" role="tab" aria-selected={source === 'wif'} className={cx(source === 'wif' && 'segmented-active')} onClick={() => switchSource('wif')}>
            Private key (WIF)
          </button>
        </div>

        {source === 'mnemonic' ? (
          <label className="field" htmlFor="import-phrase">
            <span className="field-label">Recovery phrase</span>
            <textarea
              id="import-phrase"
              className="input textarea"
              rows={3}
              value={phrase}
              onChange={(event) => setPhrase(event.target.value)}
              placeholder="Enter 12 or 24 words, separated by spaces"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
            />
            <span className="field-hint">Usually 12 words. Order and spelling must be exact.</span>
          </label>
        ) : (
          <label className="field" htmlFor="import-wif">
            <span className="field-label">Private key (WIF)</span>
            <span className="input-wrap">
              <input
                id="import-wif"
                className="input input-with-action mono"
                type={showWif ? 'text' : 'password'}
                value={wif}
                onChange={(event) => setWif(event.target.value)}
                placeholder="Starts with S, 6, T or Q"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={busy}
              />
              <button type="button" className="input-action" onClick={() => setShowWif((v) => !v)} aria-label={showWif ? 'Hide private key' : 'Show private key'} tabIndex={-1}>
                {showWif ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </span>
            <span className="field-hint">A WIF key controls one address. Keep it secret.</span>
          </label>
        )}

        <fieldset className="choice-group">
          <legend className="field-label">Where should scanning start?</legend>
          <label className={cx('choice-card', scan === 'checkpoint' && 'choice-card-active')}>
            <input type="radio" name="scan" value="checkpoint" checked={scan === 'checkpoint'} onChange={() => setScan('checkpoint')} disabled={busy} />
            <span>
              <strong>Full scan from the built-in checkpoint</strong>
              <small>Best for old wallets. Finds older coins. It can take a long time and a lot of data.</small>
            </span>
          </label>
          <label className={cx('choice-card', scan === 'recent' && 'choice-card-active')}>
            <input type="radio" name="scan" value="recent" checked={scan === 'recent'} onChange={() => setScan('recent')} disabled={busy} />
            <span>
              <strong>Recent blocks only <em>Fast</em></strong>
              <small>Use this only for a wallet made recently. Coins received before the newest blocks will not show.</small>
            </span>
          </label>
          <p className="field-hint">This setting applies to the built-in light node. A chain service always checks all blocks.</p>
        </fieldset>

        <PasswordInput id="import-password" label="New wallet password" value={password} onChange={setPassword} />
        <PasswordInput id="import-confirm" label="Confirm password" value={confirm} onChange={setConfirm} placeholder="Type the password again" />

        {error ? <Notice tone="error">{error}</Notice> : null}

        <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy || !password || !confirm}>
          {busy ? <Spinner size={18} light /> : <KeyRound size={18} />}
          {busy ? 'Encrypting your wallet…' : 'Import wallet'}
        </button>
      </form>
    </div>
  );
}
