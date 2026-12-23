import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, QrCode, RefreshCw, Share2, ShieldCheck } from 'lucide-react';
import type { WalletKeys } from '../lib/wallet';
import { copyText } from '../lib/format';
import { makePaymentUri } from '../lib/qr';
import { parseLdogeToSat } from '../lib/litedoge';
import { Notice, Sheet, Spinner, useToast } from './ui';

export function ReceiveSheet({
  open,
  onClose,
  keys,
  receiveIndex,
  onIndexChange,
  demo = false,
}: {
  open: boolean;
  onClose: () => void;
  keys: WalletKeys;
  receiveIndex: number;
  onIndexChange: (index: number) => void;
  demo?: boolean;
}) {
  const { notify } = useToast();
  const total = keys.receiveAddresses.length;
  const index = Math.max(0, Math.min(receiveIndex, total - 1));
  const address = keys.receiveAddresses[index];
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [amount, setAmount] = useState('');

  const cleanAmount = amount.trim().replace(/,/g, '');
  let amountError: string | null = null;
  if (cleanAmount) {
    try {
      parseLdogeToSat(cleanAmount);
    } catch (error) {
      amountError = error instanceof Error ? error.message : 'Enter a valid amount.';
    }
  }
  const withAmount = Boolean(cleanAmount) && !amountError;
  const qrText = withAmount ? makePaymentUri(address, cleanAmount) : address;

  useEffect(() => {
    setAmount('');
    setCopied(false);
  }, [open, address]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setQr(null);
    QRCode.toDataURL(qrText, { width: 520, margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b1220', light: '#ffffff' } })
      .then((url) => {
        if (!cancelled) setQr(url);
      })
      .catch(() => {
        if (!cancelled) setQr(null);
      });
    return () => {
      cancelled = true;
    };
  }, [qrText, open]);

  async function handleCopy() {
    const ok = await copyText(address);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
    notify(ok ? 'Address copied.' : 'Copy failed. Select the address and copy it manually.', ok ? 'success' : 'error');
  }

  async function handleShare() {
    try {
      if (navigator.share) await navigator.share({ title: 'My LiteDoge address', text: address });
    } catch (error) {
      if ((error as Error)?.name !== 'AbortError') notify('Could not open the share sheet.', 'error');
    }
  }

  return (
    <Sheet open={open} title="Receive LDOGE" subtitle="Much receive. Such address. Share it to get paid. Wow." onClose={onClose} size="tall">
      <div className="receive-layout">
        {demo ? <Notice tone="demo">Demo network. This address is real, but demo coins have no value.</Notice> : null}

        <div className="qr-card">
          <div className="qr-frame">
            {qr ? <img src={qr} alt={`QR code for LiteDoge address ${address}`} width={248} height={248} /> : <Spinner size={28} />}
          </div>
          <p className="qr-caption">
            <QrCode size={15} /> {withAmount ? `Scan to pay ${cleanAmount} LDOGE · such wow` : 'Scan to get your LiteDoge address · much wow'}
          </p>
        </div>

        <label className="field" htmlFor="receive-amount">
          <span className="field-label">Ask for an amount (optional)</span>
          <span className="amount-wrap">
            <input
              id="receive-amount"
              className="input input-amount"
              value={amount}
              onChange={(event) => setAmount(event.target.value.replace(/,/g, ''))}
              placeholder="0.00"
              inputMode="decimal"
              autoComplete="off"
            />
            <span className="amount-suffix">LDOGE</span>
          </span>
          <span className="field-hint">When set, the QR code asks the sender to pay this amount. A LiteDoge-Chain Mobile Wallet sender fills it in when they scan the code. Such easy.</span>
          {amountError ? <span className="field-error">{amountError}</span> : null}
        </label>

        <div className="address-card">
          <span className="field-label">Your LiteDoge address</span>
          <p className="address-text mono">{address}</p>
          <div className="address-actions">
            <button type="button" className="btn btn-primary btn-block" onClick={handleCopy}>
              {copied ? <Check size={18} /> : <Copy size={18} />}
              {copied ? 'Copied' : 'Copy address'}
            </button>
            {typeof navigator !== 'undefined' && 'share' in navigator ? (
              <button type="button" className="btn btn-secondary icon-only" onClick={handleShare} aria-label="Share address">
                <Share2 size={18} />
              </button>
            ) : null}
          </div>
        </div>

        {total > 1 ? (
          <div className="address-nav">
            <p className="address-index">
              Address {index + 1} of {total}
            </p>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onIndexChange(index > 0 ? index - 1 : total - 1)}
                aria-label="Previous address"
              >
                Previous
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onIndexChange(index + 1)}>
                <RefreshCw size={15} /> New address
              </button>
            </div>
          </div>
        ) : null}

        <div className="receive-notes">
          <p>
            <ShieldCheck size={15} /> This address belongs to your wallet. You can use it again, or make a new one for each payment. Much safe.
          </p>
          <p>Send only LiteDoge Chain coins (LDOGE) to this address. Coins sent from another network can be lost.</p>
          {total > 1 ? <p>New addresses stay private from people who only know your older addresses. The wallet can find payments to the first {total} receive addresses and {keys.changeAddresses.length} change addresses.</p> : null}
        </div>
      </div>
    </Sheet>
  );
}
