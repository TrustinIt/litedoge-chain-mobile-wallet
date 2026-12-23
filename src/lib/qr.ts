import { isValidAddress, parseLdogeToSat } from './litedoge';

export interface PaymentQr {
  address: string;
  amountText?: string;
}

/** Text for a "pay me" QR code: a plain address, or litedoge:ADDRESS?amount=X when an amount is set. */
export function makePaymentUri(address: string, amountText?: string): string {
  const cleanAmount = (amountText || '').trim().replace(/,/g, '');
  if (!cleanAmount) return address;
  try {
    parseLdogeToSat(cleanAmount);
  } catch {
    return address;
  }
  return `litedoge:${address}?amount=${encodeURIComponent(cleanAmount)}`;
}

/** Read a payment QR code. Accepts a plain LiteDoge address or a litedoge: payment link. */
export function parsePaymentQr(text: string): PaymentQr {
  const raw = (text || '').trim();
  if (!raw) throw new Error('The QR code is empty.');
  if (isValidAddress(raw)) return { address: raw };
  const match = /^litedoge:([^?]+)(?:\?(.*))?$/i.exec(raw);
  if (!match) throw new Error('This QR code does not contain a LiteDoge address.');
  const address = match[1].trim();
  if (!isValidAddress(address)) throw new Error('This QR code does not contain a valid LiteDoge address.');
  let amountText: string | undefined;
  const query = match[2] || '';
  if (query) {
    try {
      const params = new URLSearchParams(query);
      const amount = params.get('amount');
      if (amount) {
        const clean = amount.trim().replace(/,/g, '');
        parseLdogeToSat(clean);
        amountText = clean;
      }
    } catch {
      // A bad amount does not hide a valid address.
    }
  }
  return { address, amountText };
}
