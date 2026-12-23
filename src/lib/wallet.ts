import { gcm } from '@noble/ciphers/aes.js';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { HDKey } from '@scure/bip32';
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { LDOGE, decodeWif, encodeWif, pubkeyToAddress, type KeyMaterial } from './litedoge';

export const VAULT_STORAGE_KEY = 'litedoge.vault.v2';
export const SETTINGS_STORAGE_KEY = 'litedoge.settings.v2';
export const ADDRESS_GAP = 20;
/** Addresses derived on each chain at start: 100 receive and 100 change, so restore finds used addresses past the first 20. */
export const ADDRESS_LOOKAHEAD = 100;
export const ADDRESS_LIMIT = 2000;
export const MIN_PASSWORD_LENGTH = 8;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export type WalletSource = 'mnemonic' | 'wif';
export type RestoreStart = 'checkpoint' | 'new' | 'recent' | number;

export interface VaultMeta {
  version: 1;
  source: WalletSource;
  createdAt: number;
  addressHint: string;
  backupConfirmed: boolean;
  label: string;
  receiveIndex: number;
  /** Next change address index to use for payments. */
  changeIndex?: number;
  /** Block height at which a brand-new wallet was created, when known. */
  birthHeight?: number | null;
  /** For imported wallets: where block scanning should begin. */
  restoreStart?: RestoreStart;
  kdf: { name: 'pbkdf2-sha256'; iterations: number; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string };
  ciphertext: string;
}

export interface VaultSecret {
  mnemonic?: string;
  wif?: string;
}

export class WrongPasswordError extends Error {
  constructor() {
    super('That password is not correct.');
  }
}

export function newMnemonic12(): string {
  return generateMnemonic(wordlist, 128);
}

export function normalizeMnemonic(input: string): string {
  return input.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');
}

export function isValidMnemonic(input: string): boolean {
  return validateMnemonic(normalizeMnemonic(input), wordlist);
}

export function validateNewPassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  return null;
}

/** Encrypt a secret for local storage. The password never leaves the device. */
export async function encryptSecret(secret: VaultSecret, password: string, meta: Omit<VaultMeta, 'kdf' | 'cipher' | 'ciphertext' | 'version'>): Promise<VaultMeta> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const iterations = 600_000;
  const key = await pbkdf2Async(sha256, password, salt, { c: iterations, dkLen: 32 });
  const plaintext = new TextEncoder().encode(JSON.stringify(secret));
  const ciphertext = gcm(key, iv).encrypt(plaintext);
  return {
    version: 1,
    ...meta,
    kdf: { name: 'pbkdf2-sha256', iterations, salt: bytesToBase64(salt) },
    cipher: { name: 'aes-256-gcm', iv: bytesToBase64(iv) },
    ciphertext: bytesToBase64(ciphertext),
  };
}

export async function decryptSecret(meta: VaultMeta, password: string): Promise<VaultSecret> {
  try {
    // Use only the hardening this app knows. A damaged or edited vault header must not cause huge work.
    if (!meta || meta.kdf?.name !== 'pbkdf2-sha256' || meta.cipher?.name !== 'aes-256-gcm') throw new Error('Unsupported vault.');
    const iterations = meta.kdf.iterations;
    if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 2_000_000) throw new Error('Unsupported key derivation cost.');
    const salt = base64ToBytes(meta.kdf.salt);
    const iv = base64ToBytes(meta.cipher.iv);
    if (salt.length < 16 || iv.length !== 12) throw new Error('Invalid vault header.');
    const key = await pbkdf2Async(sha256, password, salt, { c: iterations, dkLen: 32 });
    const plaintext = gcm(key, iv).decrypt(base64ToBytes(meta.ciphertext));
    const secret = JSON.parse(new TextDecoder().decode(plaintext)) as VaultSecret;
    const hasMnemonic = typeof secret?.mnemonic === 'string' && secret.mnemonic.trim().length > 0;
    const hasWif = typeof secret?.wif === 'string' && secret.wif.trim().length > 0;
    if (!hasMnemonic && !hasWif) throw new Error('Empty vault.');
    return secret;
  } catch {
    throw new WrongPasswordError();
  }
}

/** Check the current password and encrypt the same vault secret with a new password. Keeps all vault metadata. */
export async function changeVaultPassword(meta: VaultMeta, currentPassword: string, newPassword: string): Promise<VaultMeta> {
  const passwordError = validateNewPassword(newPassword);
  if (passwordError) throw new Error(passwordError);
  const secret = await decryptSecret(meta, currentPassword);
  // Keep every metadata field; only the encryption (salt, iv, ciphertext) changes.
  const { kdf: _kdf, cipher: _cipher, ciphertext: _ciphertext, version: _version, ...metadata } = meta;
  return encryptSecret(secret, newPassword, metadata);
}

export interface DerivedAddress {
  address: string;
  path?: string;
  index: number;
  kind: 'receive' | 'change';
}

/** In-memory wallet keys. Cleared when the wallet locks. */
export class WalletKeys {
  readonly source: WalletSource;
  readonly receiveAddresses: string[];
  readonly changeAddresses: string[];
  private readonly keys = new Map<string, KeyMaterial>();
  private secretMnemonic?: string;
  private secretWif?: string;
  private destroyed = false;

  get mnemonic(): string | undefined {
    return this.secretMnemonic;
  }

  get wif(): string | undefined {
    return this.secretWif;
  }

  constructor(secret: VaultSecret) {
    if (secret.mnemonic) {
      const normalized = normalizeMnemonic(secret.mnemonic);
      if (!validateMnemonic(normalized, wordlist)) throw new Error('The seed phrase is not valid.');
      this.source = 'mnemonic';
      this.secretMnemonic = normalized;
      const seed = mnemonicToSeedSync(normalized);
      this.receiveAddresses = [];
      this.changeAddresses = [];
      this.deriveRange(seed, 0, 0, ADDRESS_LOOKAHEAD);
      this.deriveRange(seed, 1, 0, ADDRESS_LOOKAHEAD);
      seed.fill(0);
    } else if (secret.wif) {
      const decoded = decodeWif(secret.wif);
      this.source = 'wif';
      this.secretWif = encodeWif(decoded.privateKey, decoded.compressed);
      this.receiveAddresses = [decoded.address];
      this.changeAddresses = [decoded.address];
      this.keys.set(decoded.address, { privateKey: decoded.privateKey, compressed: decoded.compressed });
    } else {
      throw new Error('The wallet has no key material.');
    }
  }

  /** Derive a range of addresses for one chain from the seed. The caller wipes the seed. */
  private deriveRange(seed: Uint8Array, chain: 0 | 1, from: number, count: number): void {
    const root = HDKey.fromMasterSeed(seed);
    try {
      const account = root.derive(`${LDOGE.derivationPath}/${chain}`);
      const list = chain === 0 ? this.receiveAddresses : this.changeAddresses;
      for (let i = from; i < from + count; i++) {
        const child = account.deriveChild(i);
        const privateKey = child.privateKey!;
        const address = pubkeyToAddress(child.publicKey!);
        list.push(address);
        this.keys.set(address, { privateKey, compressed: true });
      }
      account.wipePrivateData();
    } finally {
      root.wipePrivateData();
    }
  }

  private extendChain(kind: 'receive' | 'change', count: number): number {
    const list = kind === 'receive' ? this.receiveAddresses : this.changeAddresses;
    if (this.source !== 'mnemonic' || !this.secretMnemonic) return list.length;
    if (this.destroyed) return list.length;
    const wanted = Number.isFinite(count) ? Math.floor(count) : list.length;
    const target = Math.max(ADDRESS_GAP, Math.min(ADDRESS_LIMIT, wanted));
    if (target <= list.length) return list.length;
    const seed = mnemonicToSeedSync(this.secretMnemonic);
    try {
      this.deriveRange(seed, kind === 'receive' ? 0 : 1, list.length, target - list.length);
    } finally {
      seed.fill(0);
    }
    return list.length;
  }

  /** Derive more receive addresses when the user reaches the end of the list. Returns the new count. */
  ensureReceiveAddressCount(count: number): number {
    return this.extendChain('receive', count);
  }

  /** Derive more change addresses when a payment needs one past the end of the list. Returns the new count. */
  ensureChangeAddressCount(count: number): number {
    return this.extendChain('change', count);
  }

  /** Wipe private key bytes and secret strings from memory. Call this on lock, delete and replace. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const key of this.keys.values()) key.privateKey.fill(0);
    this.keys.clear();
    this.secretMnemonic = undefined;
    this.secretWif = undefined;
  }

  get allAddresses(): string[] {
    return Array.from(new Set([...this.receiveAddresses, ...this.changeAddresses]));
  }

  getKey(address: string): KeyMaterial | null {
    return this.keys.get(address) ?? null;
  }

  wifForAddress(address: string): string | null {
    const key = this.keys.get(address);
    return key ? encodeWif(key.privateKey, key.compressed) : null;
  }

  receiveAddressAt(index: number): string {
    return this.receiveAddresses[Math.max(0, Math.min(index, this.receiveAddresses.length - 1))];
  }

  changeAddress(): string {
    return this.changeAddresses[0];
  }

  changeAddressAt(index: number): string {
    const safe = Number.isFinite(index) ? Math.max(0, Math.min(Math.floor(index), this.changeAddresses.length - 1)) : 0;
    return this.changeAddresses[safe] ?? this.changeAddresses[0];
  }

  changeAddressesForFirstAddress(): string[] {
    return this.changeAddresses;
  }
}

export function createMeta(params: {
  source: WalletSource;
  addressHint: string;
  backupConfirmed?: boolean;
  label?: string;
  birthHeight?: number | null;
  restoreStart?: RestoreStart;
  createdAt?: number;
}): Omit<VaultMeta, 'kdf' | 'cipher' | 'ciphertext' | 'version'> {
  return {
    source: params.source,
    createdAt: params.createdAt ?? Math.floor(Date.now() / 1000),
    addressHint: params.addressHint,
    backupConfirmed: params.backupConfirmed ?? false,
    label: params.label ?? 'Main wallet',
    receiveIndex: 0,
    birthHeight: params.birthHeight ?? null,
    restoreStart: params.restoreStart,
  };
}

export interface AppSettings {
  chainMode: 'service' | 'lightnode' | 'explorer';
  /** User-entered chain-data service address. Empty means the same address that serves the app. */
  customServiceUrl: string;
  /** Address of an eIquidus-style block explorer. Used as a read-only chain source. */
  explorerUrl: string;
  peers: string[];
  autoLockMinutes: number;
  /** Lock the wallet at once when the app leaves the screen (a short delay lets system prompts finish). */
  lockOnBackground: boolean;
  /** Android app: keep syncing in the background and while locked, and show payment notifications. */
  backgroundSync: boolean;
  /** Optional address of an update.json file for the "Check for updates" button. */
  updateUrl: string;
  /** Show the balance value in USD on Home, using the public CoinPaprika API. Off by default. */
  showFiatValue: boolean;
}

/**
 * Default light-node peers. The first 13 IPs come from the official explorer's Network page
 * (http://172.76.92.138:60001/network, endpoint /ext/getnetworkpeers/internal, checked
 * 21 Dec 2026 17:50 UTC). The explorer shows each connected peer's socket port; for inbound
 * peers that is a temporary port, so these entries use the IP only (default port 17014).
 * 45.86.162.135 was on the stale branch in the 21 Dec 2026 phone log, so it goes last.
 */
export const DEFAULT_PEERS = [
  '37.60.226.31',
  '4.1.228.165',
  '23.234.109.115',
  '23.234.111.179',
  '47.215.187.26',
  '47.6.168.230',
  '88.68.214.207',
  '45.8.148.63',
  '161.142.143.68',
  '62.47.128.165',
  '183.96.98.169',
  '98.97.136.209',
  '88.68.230.25',
  'seed01.litedogeofficial.org',
  'seed02.litedogeofficial.org',
  'seed03.litedogeofficial.org',
  'seed04.litedogeofficial.org',
  'seed05.litedogeofficial.org',
  'seed06.litedogeofficial.org',
  'seed07.litedogeofficial.org',
  'seed08.litedogeofficial.org',
  'ldoge.nerdlabs001.com',
  '45.86.162.135',
];

/** Default peer list before 1.3.3. Saved settings that still hold exactly this list move to DEFAULT_PEERS. */
const LEGACY_DEFAULT_PEERS = [
  '45.86.162.135',
  '37.60.226.31',
  '4.1.228.165',
  '88.68.230.25',
  'seed01.litedogeofficial.org',
  'seed02.litedogeofficial.org',
  'seed03.litedogeofficial.org',
  'seed04.litedogeofficial.org',
  'seed05.litedogeofficial.org',
  'seed06.litedogeofficial.org',
  'seed07.litedogeofficial.org',
  'seed08.litedogeofficial.org',
  'ldoge.nerdlabs001.com',
];

/** Default read-only LiteDoge block explorer. The address can be changed in Settings or the Explorer tab. */
export const DEFAULT_EXPLORER_URL = 'http://172.76.92.138:60001';

export function defaultSettings(): AppSettings {
  const isNative = typeof window !== 'undefined' && Boolean((window as unknown as { LiteDogeNative?: unknown }).LiteDogeNative);
  return {
    chainMode: isNative ? 'lightnode' : 'service',
    customServiceUrl: '',
    explorerUrl: DEFAULT_EXPLORER_URL,
    peers: [...DEFAULT_PEERS],
    autoLockMinutes: 5,
    lockOnBackground: true,
    backgroundSync: true,
    updateUrl: '',
    showFiatValue: false,
  };
}

/** Shape check for a vault record (saved wallet or backup file). Crypto names and sizes are checked again on decrypt. */
export function isValidVaultMeta(value: unknown): value is VaultMeta {
  if (!value || typeof value !== 'object') return false;
  const parsed = value as Partial<VaultMeta>;
  return (
    parsed.version === 1 &&
    (parsed.source === 'mnemonic' || parsed.source === 'wif') &&
    typeof parsed.ciphertext === 'string' &&
    typeof parsed.addressHint === 'string' &&
    typeof parsed.label === 'string' &&
    typeof parsed.receiveIndex === 'number' &&
    Boolean(parsed.kdf) &&
    parsed.kdf?.name === 'pbkdf2-sha256' &&
    typeof parsed.kdf.salt === 'string' &&
    Number.isInteger(parsed.kdf.iterations) &&
    Boolean(parsed.cipher) &&
    parsed.cipher?.name === 'aes-256-gcm' &&
    typeof parsed.cipher.iv === 'string'
  );
}

export function loadVault(): VaultMeta | null {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidVaultMeta(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveVault(meta: VaultMeta): void {
  localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(meta));
}

export function clearVault(): void {
  localStorage.removeItem(VAULT_STORAGE_KEY);
}

export function loadSettings(): AppSettings {
  const defaults = defaultSettings();
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return defaults;
    // Older builds stored the same address twice (serviceUrl and customServiceUrl). Read either.
    const parsed = JSON.parse(raw) as Partial<AppSettings> & { serviceUrl?: unknown };
    const legacyUrl = typeof parsed.serviceUrl === 'string' ? parsed.serviceUrl : '';
    const peers = Array.isArray(parsed.peers) ? parsed.peers.filter((p): p is string => typeof p === 'string') : [];
    // A saved peer list that is still exactly the old default list moves to the new default list.
    // A custom list stays as saved.
    const oldDefaults = peers.length === LEGACY_DEFAULT_PEERS.length && peers.every((p, i) => p === LEGACY_DEFAULT_PEERS[i]);
    return {
      chainMode: parsed.chainMode === 'lightnode' || parsed.chainMode === 'service' || parsed.chainMode === 'explorer' ? parsed.chainMode : defaults.chainMode,
      customServiceUrl: typeof parsed.customServiceUrl === 'string' ? parsed.customServiceUrl : legacyUrl,
      // An older build saved an empty explorerUrl. Use the default explorer then.
      explorerUrl: (typeof parsed.explorerUrl === 'string' ? parsed.explorerUrl.trim() : '') || defaults.explorerUrl,
      peers: peers.length && !oldDefaults ? peers : defaults.peers,
      autoLockMinutes: typeof parsed.autoLockMinutes === 'number' && parsed.autoLockMinutes >= 0 ? parsed.autoLockMinutes : defaults.autoLockMinutes,
      lockOnBackground: typeof parsed.lockOnBackground === 'boolean' ? parsed.lockOnBackground : defaults.lockOnBackground,
      backgroundSync: typeof parsed.backgroundSync === 'boolean' ? parsed.backgroundSync : defaults.backgroundSync,
      updateUrl: typeof parsed.updateUrl === 'string' ? parsed.updateUrl.trim() : defaults.updateUrl,
      showFiatValue: typeof parsed.showFiatValue === 'boolean' ? parsed.showFiatValue : defaults.showFiatValue,
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(settings: AppSettings): void {
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

const DEFAULT_PEER_PORT = 17014;

/** Keep only valid peer entries: host or host:port (port 1-65535). Duplicates are removed. */
export function parsePeerList(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/[\s,;]+/)) {
    const item = raw.trim().replace(/^(tcp|wss?|https?):\/\//i, '').replace(/\/.*$/, '');
    if (!item) continue;
    const match = /^([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?)(?::(\d{1,5}))?$/.exec(item);
    if (!match) continue;
    const host = match[1].toLowerCase();
    const labels = host.split('.');
    if (host.length > 253 || labels.some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) continue;
    const port = match[2] === undefined ? DEFAULT_PEER_PORT : Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const key = `${host}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(match[2] === undefined ? host : `${host}:${port}`);
  }
  return out;
}
