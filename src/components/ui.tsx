import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, Info, X, AlertTriangle } from 'lucide-react';

export function cx(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(' ');
}

// ------------------------------------------------------------------- toasts

type ToastTone = 'info' | 'success' | 'error';
interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}
interface ToastContextValue {
  notify: (message: string, tone?: ToastTone) => void;
}
const ToastContext = createContext<ToastContextValue>({ notify: () => {} });

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const notify = useCallback((message: string, tone: ToastTone = 'info') => {
    const id = nextId.current++;
    setItems((current) => [...current.slice(-2), { id, message, tone }]);
    const timer = setTimeout(() => {
      setItems((current) => current.filter((item) => item.id !== id));
      timers.current.delete(id);
    }, 3200);
    timers.current.set(id, timer);
  }, []);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const timer of map.values()) clearTimeout(timer);
      map.clear();
    };
  }, []);

  const value = useMemo(() => ({ notify }), [notify]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-host" role="status" aria-live="polite">
        {items.map((item) => (
          <div key={item.id} className={cx('toast', `toast-${item.tone}`)}>
            {item.tone === 'success' ? <CheckCircle2 size={17} /> : item.tone === 'error' ? <AlertTriangle size={17} /> : <Info size={17} />}
            <span>{item.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// ------------------------------------------------------------------ spinner

export function Spinner({ size = 18, light = false }: { size?: number; light?: boolean }) {
  return <span className={cx('spinner', light && 'spinner-light')} style={{ width: size, height: size }} aria-hidden="true" />;
}

export function ProgressBar({ value, tone = 'gold' }: { value: number; tone?: 'gold' | 'navy' }) {
  const pct = Math.max(0, Math.min(100, Math.round((Number.isFinite(value) ? value : 0) * 100)));
  return (
    <div className={cx('progress', `progress-${tone}`)} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <div className="progress-fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

// -------------------------------------------------------------------- sheet

export function Sheet({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  size = 'auto',
  closeDisabled = false,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'auto' | 'tall';
  closeDisabled?: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // A new step (new title) or a new sheet starts at the top, never at the last scroll position.
  useEffect(() => {
    if (open && bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [open, title]);

  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !closeDisabled) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, closeDisabled]);

  if (!open) return null;
  return (
    <div className="sheet-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !closeDisabled) onClose(); }}>
      <section className={cx('sheet', size === 'tall' && 'sheet-tall')} role="dialog" aria-modal="true" aria-label={title}>
        <div className="sheet-grab" aria-hidden="true" />
        <header className="sheet-head">
          <div className="sheet-head-text">
            <h2>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={closeDisabled} aria-label="Close">
            <X size={20} />
          </button>
        </header>
        <div className="sheet-body" ref={bodyRef}>{children}</div>
        {footer ? <footer className="sheet-footer">{footer}</footer> : null}
      </section>
    </div>
  );
}

// ------------------------------------------------------------ confirm dialog

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <Sheet
      open={open}
      title={title}
      onClose={onCancel}
      closeDisabled={busy}
      footer={
        <div className="btn-row">
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          <button type="button" className={cx('btn', danger ? 'btn-danger' : 'btn-primary')} onClick={onConfirm} disabled={busy}>
            {busy ? <Spinner size={17} light /> : null}
            {confirmLabel}
          </button>
        </div>
      }
    >
      <div className="confirm-message">{message}</div>
      {children}
    </Sheet>
  );
}

// --------------------------------------------------------------------- logo

export function Logo({ size = 40 }: { size?: number }) {
  return <img className="logo-img" src="./img/litedoge-coin.png" width={size} height={size} alt="LiteDoge-Chain Mobile Wallet logo — official LiteDoge coin" />;
}

// ----------------------------------------------------------------- word grid

export function WordGrid({ words, compact = false }: { words: string[]; compact?: boolean }) {
  return (
    <ol className={cx('word-grid', compact && 'word-grid-compact')}>
      {words.map((word, index) => (
        <li key={`${index}-${word}`}>
          <span className="word-index">{index + 1}</span>
          <span className="word-text">{word}</span>
        </li>
      ))}
    </ol>
  );
}

// -------------------------------------------------------------- summary tile

export function Notice({
  tone = 'info',
  children,
  icon,
}: {
  tone?: 'info' | 'warn' | 'error' | 'success' | 'demo';
  children: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className={cx('notice', `notice-${tone}`)}>
      <span className="notice-icon" aria-hidden="true">
        {icon ?? (tone === 'warn' || tone === 'error' ? <AlertTriangle size={17} /> : tone === 'success' ? <CheckCircle2 size={17} /> : <Info size={17} />)}
      </span>
      <div className="notice-body">{children}</div>
    </div>
  );
}
