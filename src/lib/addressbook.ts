import { isValidAddress } from './litedoge';

/** Saved addresses with short names. Stored on this device only. */
export interface Contact {
  address: string;
  name: string;
}

const STORAGE_KEY = 'litedoge.addressbook.v1';
export const CONTACT_NAME_MAX = 40;
export const CONTACT_LIMIT = 200;

export function cleanContactName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, CONTACT_NAME_MAX);
}

export function loadContacts(): Contact[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: Contact[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const address = typeof (item as Contact).address === 'string' ? (item as Contact).address.trim() : '';
      const name = typeof (item as Contact).name === 'string' ? cleanContactName((item as Contact).name) : '';
      if (!name || !isValidAddress(address) || seen.has(address)) continue;
      seen.add(address);
      out.push({ address, name });
      if (out.length >= CONTACT_LIMIT) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveContacts(contacts: Contact[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts.slice(0, CONTACT_LIMIT)));
  } catch {
    // The address book is optional.
  }
}

/** Add a contact or change the name of an existing address. Returns the new list. */
export function upsertContact(contacts: Contact[], address: string, name: string): Contact[] {
  const cleanAddress = address.trim();
  const cleanName = cleanContactName(name);
  if (!isValidAddress(cleanAddress)) throw new Error('This is not a valid LiteDoge address.');
  if (!cleanName) throw new Error('Enter a name for this address.');
  const next = contacts.filter((c) => c.address !== cleanAddress);
  next.unshift({ address: cleanAddress, name: cleanName });
  const limited = next.slice(0, CONTACT_LIMIT);
  saveContacts(limited);
  return limited;
}

export function removeContact(contacts: Contact[], address: string): Contact[] {
  const next = contacts.filter((c) => c.address !== address);
  saveContacts(next);
  return next;
}

export function contactNameFor(contacts: Contact[], address: string): string | undefined {
  return contacts.find((c) => c.address === address)?.name;
}
