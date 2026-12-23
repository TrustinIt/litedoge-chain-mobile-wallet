import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Coins,
  Copy,
  Eye,
  EyeOff,
  RotateCcw,
  Send,
  ShieldAlert,
  UserPlus,
} from 'lucide-react';
import {
  InsufficientFundsError,
  buildSignedTransaction,
  decodeAddress,
  findMaxSendAmount,
  formatLdoge,
  isValidAddress,
  parseLdogeToSat,
  satToInputString,
  shortAddress,
  type BuiltTransaction,
} from '../lib/litedoge';
import { decryptSecret, type VaultMeta, type WalletKeys } from '../lib/wallet';
import type { WalletData } from '../lib/chain';
import { contactNameFor, type Contact } from '../lib/addressbook';
import { freezeKey } from '../lib/coincontrol';
import { copyText } from '../lib/format';
import { parsePaymentQr } from '../lib/qr';
import { QrScanner } from './QrScanner';
import { Notice, Sheet, Spinner, useToast } from './ui';

type SendStep = 'form' | 'review' | 'confirm' | 'sent';

const STEP_TITLES: Record<SendStep, string> = {
  form: 'Send LDOGE',
  review: 'Review payment',
  confirm: 'Confirm payment',
  sent: 'Payment sent',
};

const STEP_SUBTITLES: Record<SendStep, string> = {
  form: 'Send coins to a LiteDoge address. Very send. Much coin. Wow.',
  review: 'Check every detail before you continue. Much careful.',
  confirm: 'Enter your wallet password to sign and send. Such safe.',
  sent: 'The transaction is on its way to the network. To the moon!',
};

export interface SendPrefill {
  recipient?: string;
  amount?: string;
  /** Extra fee on top of the normal fee, in satoshis. */
  feeBoostSat?: bigint;
  /** Changes each time a new prefill is made, so the same values apply again. */
  nonce?: number;
}

export function SendSheet({
  open,
  onClose,
  keys,
  data,
  vaultMeta,
  demo,
  chainMode,
  changeAddress,
  initial,
  contacts,
  onSaveContact,
  frozen,
  onToggleFreeze,
  onBroadcast,
  onSent,
}: {
  open: boolean;
  onClose: () => void;
  keys: WalletKeys;
  data: WalletData | null;
  vaultMeta: VaultMeta;
  demo: boolean;
  chainMode: 'service' | 'lightnode' | 'explorer';
  changeAddress: string;
  initial?: SendPrefill | null;
  contacts: Contact[];
  onSaveContact: (name: string, address: string) => void;
  frozen: string[];
  onToggleFreeze: (key: string) => void;
  onBroadcast: (rawHex: string) => Promise<{ txid: string }>;
  onSent?: (txid: string) => void;
}) {
  const { notify } = useToast();
  const [step, setStep] = useState<SendStep>('form');
  const [recipient, setRecipient] = useState('');
  const [amountText, setAmountText] = useState('');
  const [feeBoostSat, setFeeBoostSat] = useState(0n);
  const [formError, setFormError] = useState<string | null>(null);
  const [built, setBuilt] = useState<BuiltTransaction | null>(null);
  const [maxBusy, setMaxBusy] = useState(false);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sentTxid, setSentTxid] = useState<string | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [showCoins, setShowCoins] = useState(false);
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [saveContactOpen, setSaveContactOpen] = useState(false);
  const [contactName, setContactName] = useState('');

  useEffect(() => {
    if (!open) {
      setScanOpen(false);
      return;
    }
    setStep('form');
    setRecipient(initial?.recipient ?? '');
    setAmountText(initial?.amount ?? '');
    setFeeBoostSat(initial?.feeBoostSat && initial.feeBoostSat > 0n ? initial.feeBoostSat : 0n);
    setFormError(null);
    setBuilt(null);
    setMaxBusy(false);
    setPassword('');
    setShowPassword(false);
    setConfirmError(null);
    setSending(false);
    setSentTxid(null);
    setScanOpen(false);
    setShowCoins(false);
    setSelected(null);
    setSaveContactOpen(false);
    setContactName('');
  }, [open, initial]);

  const frozenSet = useMemo(() => new Set(frozen), [frozen]);
  const allSpendableUtxos = useMemo(() => (data?.utxos ?? []).filter((u) => u.spendable && u.valueSat > 0n), [data]);
  // Frozen coins never take part in a payment.
  const spendableUtxos = useMemo(
    () => allSpendableUtxos.filter((u) => !frozenSet.has(freezeKey(u.txid, u.vout))),
    [allSpendableUtxos, frozenSet],
  );
  const coinKeys = useMemo(() => spendableUtxos.map((u) => freezeKey(u.txid, u.vout)), [spendableUtxos]);
  // null selection means "use every spendable coin".
  const activeUtxos = useMemo(() => {
    if (selected === null) return spendableUtxos;
    return spendableUtxos.filter((u) => selected.has(freezeKey(u.txid, u.vout)));
  }, [selected, spendableUtxos]);
  const spendableSat = useMemo(() => activeUtxos.reduce((sum, u) => sum + u.valueSat, 0n), [activeUtxos]);
  const totalSpendableSat = useMemo(() => spendableUtxos.reduce((sum, u) => sum + u.valueSat, 0n), [spendableUtxos]);
  const synced = Boolean(data?.synced);
  const selectionEmpty = selected !== null && activeUtxos.length === 0;
  const frozenCount = allSpendableUtxos.length - spendableUtxos.length;

  const cleanRecipient = recipient.trim();
  const recipientIsValid = isValidAddress(cleanRecipient);
  const ownAddresses = useMemo(() => new Set(keys.allAddresses), [keys]);
  const savedContactName = contactNameFor(contacts, cleanRecipient);
  const canSaveContact = recipientIsValid && !ownAddresses.has(cleanRecipient) && !savedContactName;

  function toggleCoin(key: string) {
    setSelected((current) => {
      const base = new Set(current === null ? coinKeys : coinKeys.filter((item) => current.has(item)));
      if (base.has(key)) base.delete(key);
      else base.add(key);
      return base;
    });
    if (formError) setFormError(null);
  }

  async function handlePaste() {
    try {
      if (!navigator.clipboard?.readText) throw new Error('Clipboard read is not available.');
      const text = (await navigator.clipboard.readText()).trim();
      try {
        const parsed = parsePaymentQr(text);
        setRecipient(parsed.address);
        if (parsed.amountText && !amountText.trim()) setAmountText(parsed.amountText);
        setFormError(null);
        if (parsed.amountText) notify('Payment request pasted with an amount.', 'info');
      } catch {
        notify('The clipboard does not contain a LiteDoge address.', 'error');
      }
    } catch {
      notify('Cannot read the clipboard. Long-press the field and paste with your keyboard.', 'error');
    }
  }

  function handleScanResult(text: string) {
    setScanOpen(false);
    try {
      const parsed = parsePaymentQr(text);
      setRecipient(parsed.address);
      if (parsed.amountText) {
        setAmountText(parsed.amountText);
        notify('QR code read. The amount was filled in.', 'success');
      } else {
        notify('QR code read. The address was filled in.', 'success');
      }
      setFormError(null);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'This QR code does not contain a LiteDoge address.', 'error');
    }
  }

  function handleSaveContact() {
    try {
      onSaveContact(contactName, cleanRecipient);
      setContactName('');
      setSaveContactOpen(false);
      notify('Address saved to your address book.', 'success');
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not save the contact.', 'error');
    }
  }

  async function handleMax() {
    if (maxBusy || !activeUtxos.length) return;
    setMaxBusy(true);
    setFormError(null);
    await new Promise((resolve) => setTimeout(resolve, 30));
    try {
      const max = findMaxSendAmount({
        utxos: activeUtxos,
        changeAddress,
        getKey: (address) => keys.getKey(address),
        feeBoostSat: feeBoostSat > 0n ? feeBoostSat : undefined,
      });
      if (max > 0n) {
        setAmountText(satToInputString(max));
      } else {
        setFormError('Not enough spendable LDOGE to cover the network fee.');
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Could not calculate the maximum amount.');
    } finally {
      setMaxBusy(false);
    }
  }

  function handleReview(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    if (!synced) {
      setFormError('Wait for the wallet to finish syncing.');
      return;
    }
    if (selectionEmpty) {
      setFormError('Select at least one coin to spend, or tap "Use all coins".');
      return;
    }
    const to = cleanRecipient;
    if (!to) {
      setFormError('Enter the recipient address.');
      return;
    }
    try {
      decodeAddress(to);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'This is not a valid LiteDoge address.');
      return;
    }
    let amountSat: bigint;
    try {
      amountSat = parseLdogeToSat(amountText);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : 'Enter a valid amount.');
      return;
    }
    if (amountSat > spendableSat) {
      setFormError(`Not enough spendable LDOGE with the selected coins. They hold ${formatLdoge(spendableSat)} LDOGE before the network fee.`);
      return;
    }
    try {
      const tx = buildSignedTransaction({
        utxos: activeUtxos,
        recipient: to,
        amountSat,
        changeAddress,
        getKey: (address) => keys.getKey(address),
        feeBoostSat: feeBoostSat > 0n ? feeBoostSat : undefined,
      });
      setBuilt(tx);
      setStep('review');
    } catch (error) {
      if (error instanceof InsufficientFundsError) {
        setFormError('Not enough spendable LDOGE for this payment and the network fee. Try a smaller amount or more coins.');
      } else {
        setFormError(error instanceof Error ? error.message : 'Could not build the transaction.');
      }
    }
  }

  function goConfirm() {
    setPassword('');
    setShowPassword(false);
    setConfirmError(null);
    setStep('confirm');
  }

  async function handleSend(event: FormEvent) {
    event.preventDefault();
    if (!built || sending) return;
    if (!password) {
      setConfirmError('Enter your wallet password.');
      return;
    }
    setSending(true);
    setConfirmError(null);
    try {
      try {
        await decryptSecret(vaultMeta, password);
      } catch {
        setConfirmError('That password is not correct.');
        setSending(false);
        return;
      }
      const result = await onBroadcast(built.rawHex);
      setSentTxid(result.txid);
      setPassword('');
      setStep('sent');
      onSent?.(result.txid);
    } catch (error) {
      setConfirmError(error instanceof Error ? error.message : 'The payment could not be sent.');
    } finally {
      setSending(false);
    }
  }

  async function copyTxid() {
    if (!sentTxid) return;
    const ok = await copyText(sentTxid);
    notify(ok ? 'Transaction ID copied.' : 'Copy failed.', ok ? 'success' : 'error');
  }

  const hasSpendable = synced && !selectionEmpty && spendableSat > 0n;
  const showZeroHint = synced && (spendableUtxos.length === 0 || selectionEmpty);
  const activeCount = activeUtxos.length;
  const totalCoinCount = spendableUtxos.length;
  const selectionLabel = selected === null ? `All spendable coins (${totalCoinCount})` : `${activeCount} of ${totalCoinCount} coins selected`;

  return (
    <>
      <Sheet
        open={open}
        title={STEP_TITLES[step]}
        subtitle={STEP_SUBTITLES[step]}
        onClose={() => {
          if (sending) return;
          setScanOpen(false);
          onClose();
        }}
        closeDisabled={sending}
        size="tall"
      >
        {step === 'form' && (
          <form className="send-form" onSubmit={handleReview}>
            {demo ? <Notice tone="demo">Demo network. This payment uses simulated coins and has no value.</Notice> : null}
            {!synced ? <Notice tone="info">Wait for the wallet to finish syncing before you send.</Notice> : null}
            {showZeroHint ? (
              <Notice tone="info">
                <strong>No spendable coins yet.</strong>
                {selectionEmpty
                  ? ' No coin is selected. Select coins below or tap "Use all coins".'
                  : frozenCount > 0 && spendableUtxos.length === 0
                    ? ' Your spendable coins are frozen. Unfreeze a coin in Coin control to use it.'
                    : (data?.immatureSat ?? 0n) > 0n
                      ? ' Some coins are still maturing. Coinbase and staking outputs need 501 confirmations before they can be spent.'
                      : ' Receive LDOGE first, then come back to send.'}
              </Notice>
            ) : null}

            {contacts.length > 0 ? (
              <div className="contact-chips" aria-label="Saved addresses">
                {contacts.map((contact) => (
                  <button
                    key={contact.address}
                    type="button"
                    className={`chip${cleanRecipient === contact.address ? ' chip-selected' : ''}`}
                    title={contact.address}
                    onClick={() => {
                      setRecipient(contact.address);
                      setFormError(null);
                    }}
                    disabled={sending}
                  >
                    {contact.name}
                  </button>
                ))}
              </div>
            ) : null}

            <label className="field" htmlFor="send-recipient">
              <span className="field-label">Recipient address</span>
              <span className="input-wrap">
                <input
                  id="send-recipient"
                  className="input input-with-action mono"
                  value={recipient}
                  onChange={(event) => {
                    setRecipient(event.target.value);
                    if (formError) setFormError(null);
                  }}
                  placeholder="LiteDoge address"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={sending}
                />
                <button type="button" className="input-action input-action-icon" onClick={() => setScanOpen(true)} aria-label="Scan QR code" title="Scan QR code" disabled={sending}>
                  <Camera size={18} />
                </button>
                <button type="button" className="input-action input-action-wide" onClick={handlePaste} aria-label="Paste address" tabIndex={-1}>
                  <ClipboardPaste size={17} /> <span>Paste</span>
                </button>
              </span>
              {savedContactName ? (
                <span className="field-hint">
                  Saved contact: <strong>{savedContactName}</strong>
                </span>
              ) : null}
            </label>

            {canSaveContact ? (
              saveContactOpen ? (
                <div className="save-contact-row">
                  <input
                    className="input"
                    value={contactName}
                    onChange={(event) => setContactName(event.target.value)}
                    placeholder="Name for this address"
                    maxLength={40}
                    aria-label="Contact name"
                    disabled={sending}
                  />
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleSaveContact} disabled={!contactName.trim()}>
                    Save
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSaveContactOpen(false)} disabled={sending}>
                    Cancel
                  </button>
                </div>
              ) : (
                <button type="button" className="link-btn save-contact-link" onClick={() => setSaveContactOpen(true)} disabled={sending}>
                  <UserPlus size={15} /> Save this address to your address book
                </button>
              )
            ) : null}

            <label className="field" htmlFor="send-amount">
              <span className="field-label">Amount</span>
              <span className="amount-wrap">
                <input
                  id="send-amount"
                  className="input input-amount"
                  value={amountText}
                  onChange={(event) => {
                    setAmountText(event.target.value.replace(/,/g, ''));
                    if (formError) setFormError(null);
                  }}
                  placeholder="0.00"
                  inputMode="decimal"
                  autoComplete="off"
                  disabled={sending}
                />
                <span className="amount-suffix">LDOGE</span>
                <button type="button" className="amount-max" onClick={handleMax} disabled={!hasSpendable || maxBusy} aria-label="Send the maximum amount">
                  {maxBusy ? <Spinner size={14} /> : 'MAX'}
                </button>
              </span>
            </label>

            <div className="balance-line">
              <span>{selected === null ? 'Available to spend' : 'Selected coins hold'}</span>
              <strong>
                {synced ? formatLdoge(spendableSat) : '—'} <small>LDOGE</small>
              </strong>
            </div>
            {selected !== null && totalSpendableSat !== spendableSat ? (
              <p className="field-hint fee-hint">
                All spendable coins hold {formatLdoge(totalSpendableSat)} LDOGE.
              </p>
            ) : null}

            {feeBoostSat > 0n ? (
              <Notice tone="info" icon={<RotateCcw size={17} />}>
                <strong>Higher fee for this retry.</strong> Adds {formatLdoge(feeBoostSat, { minDecimals: 1, maxDecimals: 8 })} LDOGE on top of the normal network fee, so the payment goes through faster.{' '}
                <button type="button" className="inline-link" onClick={() => setFeeBoostSat(0n)}>
                  Use the normal fee
                </button>
              </Notice>
            ) : null}

            <div className="coin-control">
              <button type="button" className="coin-toggle" onClick={() => setShowCoins((value) => !value)} aria-expanded={showCoins}>
                <Coins size={16} />
                <span className="coin-toggle-title">Coin control</span>
                <em>{selectionLabel}</em>
                {showCoins ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </button>
              {showCoins ? (
                <div className="coin-panel">
                  {allSpendableUtxos.length === 0 ? (
                    <p className="field-hint">No spendable coins yet.</p>
                  ) : (
                    <>
                      <div className="coin-list">
                        {allSpendableUtxos.map((utxo) => {
                          const key = freezeKey(utxo.txid, utxo.vout);
                          const isFrozen = frozenSet.has(key);
                          const checked = !isFrozen && (selected === null || selected.has(key));
                          return (
                            <div className={`coin-row${isFrozen ? ' coin-row-frozen' : ''}`} key={key}>
                              {isFrozen ? (
                                <span className="coin-check coin-check-frozen">
                                  <span className="coin-frozen-tag">Frozen</span>
                                  <span className="mono">
                                    {utxo.txid.slice(0, 8)}…:{utxo.vout}
                                  </span>
                                </span>
                              ) : (
                                <label className="coin-check">
                                  <input type="checkbox" checked={checked} onChange={() => toggleCoin(key)} disabled={sending} />
                                  <span className="mono">
                                    {utxo.txid.slice(0, 8)}…:{utxo.vout}
                                  </span>
                                </label>
                              )}
                              <span className="coin-value">{formatLdoge(utxo.valueSat, { minDecimals: 2, maxDecimals: 8 })}</span>
                              <button
                                type="button"
                                className="link-btn coin-freeze"
                                onClick={() => onToggleFreeze(key)}
                                disabled={sending}
                                title={isFrozen ? 'Unfreeze this coin so payments can use it again' : 'Freeze this coin so payments do not use it'}
                              >
                                {isFrozen ? 'Unfreeze' : 'Freeze'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                      {spendableUtxos.length === 0 ? (
                        <p className="field-hint">All spendable coins are frozen. Unfreeze a coin to use it.</p>
                      ) : (
                        <div className="coin-actions">
                          <span className="field-hint">
                            {selectionEmpty ? 'No coin selected.' : `${activeCount} coin${activeCount === 1 ? '' : 's'} will be spent.`}
                          </span>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelected(null)} disabled={selected === null || sending}>
                            Use all coins
                          </button>
                        </div>
                      )}
                    </>
                  )}
                  <p className="field-hint">Freeze keeps a coin out of payments and coin merge. Frozen coins stay in your wallet and still count in your balance.</p>
                </div>
              ) : null}
            </div>

            <p className="field-hint fee-hint">
              Network fee: 0.1 LDOGE per 1,000 bytes or part{feeBoostSat > 0n ? ', plus the extra fee shown above' : ''}. The exact fee shows on the review screen.
            </p>

            {formError ? <Notice tone="error">{formError}</Notice> : null}

            <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={!synced || !recipient.trim() || !amountText.trim() || selectionEmpty}>
              <Send size={18} /> Review payment
            </button>
          </form>
        )}

        {step === 'review' && built && (
          <div className="send-form">
            {demo ? <Notice tone="demo">Demo network. No real coins are sent.</Notice> : null}
            <div className="review-card">
              <div className="kv kv-stack">
                <span className="kv-key">To</span>
                <span className="kv-value mono wrap">{built.outputs[0].address}</span>
              </div>
              <div className="kv">
                <span className="kv-key">Amount</span>
                <span className="kv-value strong">{formatLdoge(built.amountSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE</span>
              </div>
              <div className="kv">
                <span className="kv-key">Network fee{feeBoostSat > 0n ? ' (with retry boost)' : ''}</span>
                <span className="kv-value">{formatLdoge(built.feeSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE</span>
              </div>
              <div className="kv">
                <span className="kv-key">Change back to you</span>
                <span className="kv-value">
                  {built.changeSat > 0n ? `${formatLdoge(built.changeSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE` : 'None (goes to fee)'}
                </span>
              </div>
              <div className="kv kv-total">
                <span className="kv-key">Total debit</span>
                <span className="kv-value strong">{formatLdoge(built.amountSat + built.feeSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE</span>
              </div>
            </div>

            <div className="review-from">
              <span className="field-label">Paying from</span>
              <p>
                {built.inputs.length} {built.inputs.length === 1 ? 'coin' : 'coins'} · {formatLdoge(built.inputs.reduce((sum, u) => sum + u.valueSat, 0n), { minDecimals: 2, maxDecimals: 8 })} LDOGE
              </p>
              <p className="field-hint">
                Change address: <span className="mono">{shortAddress(changeAddress, 10, 8)}</span>
              </p>
            </div>

            <Notice tone="warn">
              <strong>Payments cannot be cancelled.</strong> Check the address and amount. A payment can take a few minutes to confirm.
            </Notice>
            {chainMode === 'lightnode' ? (
              <Notice tone="warn">
                <strong>The built-in light node cannot fully check proof-of-stake blocks.</strong> It trusts peers after a peer check. For large payments, use your own chain service in Settings.
              </Notice>
            ) : null}

            <div className="btn-row">
              <button type="button" className="btn btn-secondary" onClick={() => setStep('form')}>
                <ArrowLeft size={17} /> Back
              </button>
              <button type="button" className="btn btn-primary" onClick={goConfirm}>
                Send payment <ChevronRight size={17} />
              </button>
            </div>
          </div>
        )}

        {step === 'confirm' && built && (
          <form className="send-form" onSubmit={handleSend}>
            <div className="confirm-summary">
              <span className="confirm-summary-icon" aria-hidden="true">
                <Send size={20} />
              </span>
              <div>
                <strong>
                  Send {formatLdoge(built.amountSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE
                </strong>
                <p>
                  to <span className="mono">{shortAddress(built.outputs[0].address, 12, 10)}</span>
                </p>
                <p className="field-hint">
                  Total debit {formatLdoge(built.amountSat + built.feeSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE, including the {formatLdoge(built.feeSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE fee.
                </p>
              </div>
            </div>

            <label className="field" htmlFor="send-password">
              <span className="field-label">Wallet password</span>
              <span className="input-wrap">
                <input
                  id="send-password"
                  className="input input-with-action"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    if (confirmError) setConfirmError(null);
                  }}
                  placeholder="Enter your password to authorize"
                  autoComplete="current-password"
                  autoFocus
                  disabled={sending}
                />
                <button type="button" className="input-action" onClick={() => setShowPassword((v) => !v)} aria-label={showPassword ? 'Hide password' : 'Show password'} tabIndex={-1}>
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </span>
            </label>

            {confirmError ? <Notice tone="error">{confirmError}</Notice> : null}

            <p className="sign-note">
              <ShieldAlert size={15} /> Your transaction is signed on this device. Your password and keys are never sent to the chain service or to peers.
            </p>

            <div className="btn-row">
              <button type="button" className="btn btn-secondary" onClick={() => setStep('review')} disabled={sending}>
                <ArrowLeft size={17} /> Back
              </button>
              <button type="submit" className="btn btn-primary" disabled={!password || sending}>
                {sending ? <Spinner size={17} light /> : <Send size={17} />}
                {sending ? 'Sending…' : 'Confirm and send'}
              </button>
            </div>
          </form>
        )}

        {step === 'sent' && built && sentTxid && (
          <div className="send-form sent-view">
            <div className="sent-check" aria-hidden="true">
              <CheckCircle2 size={40} />
            </div>
            <h3>{demo ? 'Demo payment sent · wow' : 'Payment sent · wow'}</h3>
            <p className="sent-amount">
              −{formatLdoge(built.amountSat + built.feeSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE
            </p>
            <p className="sent-detail">
              {formatLdoge(built.amountSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE to <span className="mono">{shortAddress(built.outputs[0].address, 10, 8)}</span>
            </p>

            <div className="txid-card">
              <span className="field-label">Transaction ID</span>
              <p className="mono wrap">{sentTxid}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={copyTxid}>
                <Copy size={15} /> Copy transaction ID
              </button>
            </div>

            <Notice tone="info">
              {demo
                ? 'The demo ledger confirmed this payment at once. No real coins moved.'
                : 'This payment shows as pending until the next block confirms it. LiteDoge blocks come about every 64 seconds.'}
            </Notice>

            <button type="button" className="btn btn-primary btn-lg btn-block" onClick={onClose}>
              Done
            </button>
          </div>
        )}
      </Sheet>

      <QrScanner open={scanOpen} onClose={() => setScanOpen(false)} onResult={handleScanResult} />
    </>
  );
}
