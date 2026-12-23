import { Check, Copy, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ChainHistoryTx } from '../lib/chain';
import { confirmationsText, copyText, formatDateTime, formatSignedLdoge } from '../lib/format';
import { formatLdoge, LDOGE } from '../lib/litedoge';
import { ConfirmDialog, Notice, Sheet, useToast } from './ui';

export function TxDetailSheet({
  tx,
  onClose,
  hidden = false,
  onDismiss,
  onRetry,
}: {
  tx: ChainHistoryTx | null;
  onClose: () => void;
  hidden?: boolean;
  onDismiss?: (txid: string) => Promise<void>;
  onRetry?: (tx: ChainHistoryTx) => void;
}) {
  const { notify } = useToast();
  const [copied, setCopied] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setCopied(false);
    setConfirmOpen(false);
    setBusy(false);
  }, [tx?.txid]);

  if (!tx) return null;
  const failed = Boolean(tx.failed);
  const pending = tx.pending && !failed;
  const incoming = tx.deltaSat > 0n;
  const heading = failed ? 'Payment failed' : pending ? 'Pending payment' : incoming ? 'Received' : 'Sent';

  async function handleCopy() {
    if (!tx) return;
    const ok = await copyText(tx.txid);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
    notify(ok ? 'Transaction ID copied.' : 'Copy failed.', ok ? 'success' : 'error');
  }

  async function handleDismiss() {
    if (!onDismiss || !tx) return;
    setBusy(true);
    try {
      await onDismiss(tx.txid);
      setConfirmOpen(false);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not remove the payment.', 'error');
      setBusy(false);
      setConfirmOpen(false);
    }
  }

  return (
    <>
      <Sheet open={Boolean(tx)} title="Transaction details" onClose={onClose} size="tall">
        <div className="tx-detail">
          <div className="tx-detail-head">
            <span className="field-label">{heading}</span>
            <strong className={incoming && !tx.pending && !failed ? 'amount-in' : ''}>
              {formatSignedLdoge(tx.deltaSat, hidden)} <small>LDOGE</small>
            </strong>
            <p>{formatDateTime(tx.time)}</p>
          </div>

          <div className="review-card">
            <div className="kv">
              <span className="kv-key">Status</span>
              <span className="kv-value strong">{failed ? 'Failed' : pending ? 'Pending' : tx.confirmations > 0 ? 'Confirmed' : 'Not confirmed'}</span>
            </div>
            <div className="kv">
              <span className="kv-key">Confirmations</span>
              <span className="kv-value">{failed ? '0' : confirmationsText(tx)}</span>
            </div>
            <div className="kv">
              <span className="kv-key">Block height</span>
              <span className="kv-value">{failed || pending ? 'Not in a block yet' : tx.height.toLocaleString('en-US')}</span>
            </div>
            <div className="kv">
              <span className="kv-key">Balance change</span>
              <span className="kv-value">
                {hidden ? '••••' : `${tx.deltaSat > 0n ? '+' : tx.deltaSat < 0n ? '−' : ''}${formatLdoge(tx.deltaSat < 0n ? -tx.deltaSat : tx.deltaSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE`}
              </span>
            </div>
            {tx.feeSat !== undefined ? (
              <div className="kv">
                <span className="kv-key">Network fee</span>
                <span className="kv-value">{formatLdoge(tx.feeSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE</span>
              </div>
            ) : null}
          </div>

          <div className="txid-card">
            <span className="field-label">Transaction ID</span>
            <p className="mono wrap">{tx.txid}</p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopy}>
              {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? 'Copied' : 'Copy transaction ID'}
            </button>
          </div>

          {failed ? (
            <Notice tone="error">
              <strong>The network did not accept this payment.</strong> {tx.rejectReason ? `${tx.rejectReason.replace(/\.?$/, '.')} ` : ''}
              Your coins are free again. Send it again with a higher fee to help it get through.
            </Notice>
          ) : pending ? (
            <Notice tone="info">
              This payment is waiting for a block. It usually confirms in about one minute. Your balance already includes it. If it stays stuck, you can stop tracking it; the coins become spendable again, but the payment may still confirm on the network.
            </Notice>
          ) : (
            <Notice tone="info">
              More confirmations make a transaction harder to reverse. For large payments, wait for several confirmations.
            </Notice>
          )}

          {failed && onRetry ? (
            <button type="button" className="btn btn-primary btn-block" onClick={() => onRetry(tx)}>
              <RotateCcw size={16} /> Send again with a higher fee (+{formatLdoge(LDOGE.feePerKb, { minDecimals: 1, maxDecimals: 2 })} LDOGE)
            </button>
          ) : null}
          {onDismiss && (failed || pending) ? (
            <button type="button" className="btn btn-secondary btn-block" onClick={() => setConfirmOpen(true)}>
              <Trash2 size={16} /> {failed ? 'Dismiss failed payment' : 'Stop tracking this payment'}
            </button>
          ) : null}
          <p className="privacy-line">Much detail. Such chain. Wow.</p>
        </div>
      </Sheet>

      <ConfirmDialog
        open={confirmOpen}
        title={failed ? 'Dismiss failed payment?' : 'Stop tracking this payment?'}
        message={
          failed ? (
            <p>This removes the failed payment from your list. Its coins are already free. The transaction is still on the chain record if it was seen anywhere.</p>
          ) : (
            <>
              <p>This removes the payment from your list and frees its coins, so you can spend them again.</p>
              <p className="confirm-strong">If the network still has this payment, it can still confirm later. You could then pay twice.</p>
            </>
          )
        }
        confirmLabel={failed ? 'Dismiss' : 'Stop tracking'}
        cancelLabel="Keep"
        danger
        busy={busy}
        onCancel={() => {
          if (!busy) setConfirmOpen(false);
        }}
        onConfirm={() => void handleDismiss()}
      />
    </>
  );
}
