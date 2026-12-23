import { describe, expect, it } from 'vitest';
import {
  ADDRESS_GAP,
  ADDRESS_LOOKAHEAD,
  VaultMeta,
  WalletKeys,
  WrongPasswordError,
  changeVaultPassword,
  createMeta,
  decryptSecret,
  encryptSecret,
  isValidMnemonic,
  isValidVaultMeta,
  newMnemonic12,
  normalizeMnemonic,
  parsePeerList,
  validateNewPassword,
} from '../src/lib/wallet';
import { encodeWif, isValidAddress } from '../src/lib/litedoge';

describe('wallet vault and key derivation', () => {
  it('creates valid 12-word seed phrases', () => {
    const m = newMnemonic12();
    expect(m.split(' ').length).toBe(12);
    expect(isValidMnemonic(m)).toBe(true);
    expect(isValidMnemonic('not a real seed phrase')).toBe(false);
    expect(normalizeMnemonic('  ABANDON   ability  ')).toBe('abandon ability');
  });

  it('requires a reasonable new password', () => {
    expect(validateNewPassword('short')).not.toBeNull();
    expect(validateNewPassword('longenough')).toBeNull();
  });

  it('encrypts and decrypts the vault with the right password only', async () => {
    const mnemonic = newMnemonic12();
    const meta = await encryptSecret({ mnemonic }, 'correct horse battery', createMeta({ source: 'mnemonic', addressHint: 'D...' }));
    expect(meta.ciphertext).not.toContain(mnemonic.split(' ')[0]);
    expect(meta.kdf.iterations).toBe(600000);
    const secret = await decryptSecret(meta, 'correct horse battery');
    expect(secret.mnemonic).toBe(mnemonic);
    await expect(decryptSecret(meta, 'wrong password')).rejects.toBeInstanceOf(WrongPasswordError);
    // A tampered ciphertext must fail authentication.
    const tampered: VaultMeta = { ...meta, ciphertext: meta.ciphertext.slice(0, -4) + 'AAAA' };
    await expect(decryptSecret(tampered, 'correct horse battery')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('changes the vault password, keeps the secret and metadata, and rejects a wrong current password', async () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const meta = await encryptSecret(
      { mnemonic },
      'old password 123',
      { ...createMeta({ source: 'mnemonic', addressHint: 'D...', label: 'Savings', restoreStart: 'recent' }), changeIndex: 4, birthHeight: 5_500_000 },
    );
    await expect(changeVaultPassword(meta, 'wrong password 999', 'new password 456')).rejects.toBeInstanceOf(WrongPasswordError);
    await expect(changeVaultPassword(meta, 'old password 123', 'short')).rejects.toThrow(/at least 8/i);
    const next = await changeVaultPassword(meta, 'old password 123', 'new password 456');
    expect(next.addressHint).toBe(meta.addressHint);
    expect(next.createdAt).toBe(meta.createdAt);
    expect(next.label).toBe('Savings');
    expect(next.restoreStart).toBe('recent');
    expect(next.changeIndex).toBe(4);
    expect(next.birthHeight).toBe(5_500_000);
    expect(next.ciphertext).not.toBe(meta.ciphertext);
    expect(next.kdf.salt).not.toBe(meta.kdf.salt);
    expect(isValidVaultMeta(next)).toBe(true);
    expect((await decryptSecret(next, 'new password 456')).mnemonic).toBe(mnemonic);
    await expect(decryptSecret(next, 'old password 123')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('derives 100 receive and 100 change addresses, deterministically, and extends on demand', () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const a = new WalletKeys({ mnemonic });
    const b = new WalletKeys({ mnemonic });
    expect(a.receiveAddresses).toEqual(b.receiveAddresses);
    expect(a.changeAddresses).toEqual(b.changeAddresses);
    expect(ADDRESS_LOOKAHEAD).toBe(100);
    expect(ADDRESS_GAP).toBe(20);
    expect(a.receiveAddresses.length).toBe(ADDRESS_LOOKAHEAD);
    expect(a.changeAddresses.length).toBe(ADDRESS_LOOKAHEAD);
    expect(a.receiveAddresses[0]).not.toBe(a.receiveAddresses[1]);
    expect(a.receiveAddresses[0]).not.toBe(a.changeAddresses[0]);
    expect(a.receiveAddresses.every(isValidAddress)).toBe(true);
    expect(a.changeAddresses.every(isValidAddress)).toBe(true);
    expect(a.allAddresses.length).toBe(200);
    const key = a.getKey(a.receiveAddresses[0]);
    expect(key?.privateKey.length).toBe(32);
    expect(key?.compressed).toBe(true);
    expect(a.wifForAddress(a.receiveAddresses[0])).toMatch(/^S/);
    expect(a.getKey('not-an-address')).toBeNull();

    // Change addresses are used one by one.
    expect(a.changeAddressAt(0)).toBe(a.changeAddresses[0]);
    expect(a.changeAddressAt(57)).toBe(a.changeAddresses[57]);
    expect(a.changeAddressAt(999)).toBe(a.changeAddresses[99]);

    // Extension adds more addresses that match a fresh wallet at the same indexes.
    expect(a.ensureReceiveAddressCount(50)).toBe(100);
    expect(a.ensureReceiveAddressCount(120)).toBe(120);
    expect(a.receiveAddresses.length).toBe(120);
    expect(a.allAddresses.length).toBe(220);
    expect(a.getKey(a.receiveAddresses[119])?.privateKey.length).toBe(32);
    const c = new WalletKeys({ mnemonic });
    expect(c.receiveAddresses[104]).toBeUndefined();
    c.ensureReceiveAddressCount(105);
    expect(c.receiveAddresses[104]).toBe(a.receiveAddresses[104]);
    expect(a.ensureChangeAddressCount(300)).toBe(300);
    expect(a.changeAddresses.length).toBe(300);
    expect(a.getKey(a.changeAddresses[299])).not.toBeNull();
    // A WIF wallet controls one address and cannot extend.
    const wif = new WalletKeys({ wif: '6kspDVAMm5WVVmBtF716jzQQTNKC6NrmqM6niqoNUoq9C6L6y95' });
    expect(wif.ensureReceiveAddressCount(50)).toBe(1);
    expect(wif.ensureChangeAddressCount(50)).toBe(1);
  });

  it('imports a LiteDoge WIF, including the published uncompressed vector', () => {
    const wallet = new WalletKeys({ wif: '6kspDVAMm5WVVmBtF716jzQQTNKC6NrmqM6niqoNUoq9C6L6y95' });
    expect(wallet.source).toBe('wif');
    expect(wallet.receiveAddresses).toEqual(['dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM']);
    expect(wallet.changeAddresses).toEqual(['dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM']);
    expect(wallet.getKey(wallet.receiveAddresses[0])?.compressed).toBe(false);
    expect(wallet.wifForAddress(wallet.receiveAddresses[0])).toBe('6kspDVAMm5WVVmBtF716jzQQTNKC6NrmqM6niqoNUoq9C6L6y95');
  });

  it('round-trips a compressed WIF through encodeWif', () => {
    const priv = new Uint8Array(32).fill(7);
    const wif = encodeWif(priv, true);
    const wallet = new WalletKeys({ wif });
    expect(wallet.receiveAddresses[0]).toMatch(/^[Dd]/);
    expect(wallet.wifForAddress(wallet.receiveAddresses[0])).toBe(wif);
  });

  it('wipes private key bytes and secret strings on destroy', () => {
    const wallet = new WalletKeys({ mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' });
    const address = wallet.receiveAddresses[0];
    const key = wallet.getKey(address)!;
    expect(Array.from(key.privateKey).some((b) => b !== 0)).toBe(true);
    wallet.destroy();
    expect(Array.from(key.privateKey).every((b) => b === 0)).toBe(true);
    expect(wallet.getKey(address)).toBeNull();
    expect(wallet.wifForAddress(address)).toBeNull();
    expect(wallet.mnemonic).toBeUndefined();
    expect(wallet.wif).toBeUndefined();
    wallet.destroy(); // Calling it again is safe.
  });

  it('rejects edited vault headers and keeps only valid peer entries', async () => {
    const meta = await encryptSecret(
      { wif: '6kspDVAMm5WVVmBtF716jzQQTNKC6NrmqM6niqoNUoq9C6L6y95' },
      'password-123',
      createMeta({ source: 'wif', addressHint: 'dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM' }),
    );
    expect(isValidVaultMeta(meta)).toBe(true);
    expect(isValidVaultMeta({ ...meta, source: 'other' })).toBe(false);
    expect(isValidVaultMeta({ ...meta, kdf: undefined })).toBe(false);
    expect(isValidVaultMeta(null)).toBe(false);
    expect(isValidVaultMeta('vault')).toBe(false);
    const tooCheap: VaultMeta = { ...meta, kdf: { ...meta.kdf, iterations: 1 } };
    await expect(decryptSecret(tooCheap, 'password-123')).rejects.toBeInstanceOf(WrongPasswordError);
    const tooSlow: VaultMeta = { ...meta, kdf: { ...meta.kdf, iterations: 999_999_999 } };
    await expect(decryptSecret(tooSlow, 'password-123')).rejects.toBeInstanceOf(WrongPasswordError);
    const badCipher: VaultMeta = { ...meta, cipher: { ...meta.cipher, name: 'none' as 'aes-256-gcm' } };
    await expect(decryptSecret(badCipher, 'password-123')).rejects.toBeInstanceOf(WrongPasswordError);
    expect(parsePeerList('45.86.162.135\nPeer.Example:17014 bad_host host:70000 host:0 https://Seed.Example/ dupe.test:17014 dupe.test tcp://node.test:17015 a..b -x.test x-.test')).toEqual([
      '45.86.162.135',
      'peer.example:17014',
      'seed.example',
      'dupe.test:17014',
      'node.test:17015',
    ]);
  });
});
