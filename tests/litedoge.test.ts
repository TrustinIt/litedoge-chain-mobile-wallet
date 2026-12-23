import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  LDOGE,
  buildSignedTransaction,
  computeMerkleRoot,
  decodeAddress,
  decodeWif,
  encodeWif,
  feeForSize,
  findMaxSendAmount,
  formatLdoge,
  hash160,
  hexToBytes,
  isValidAddress,
  parseLdogeToSat,
  parseTx,
  p2pkhScript,
  p2pkhScriptFromHash,
  pubkeyToAddress,
  sha256d,
  signatureHash,
  txidFromRaw,
  verifyInputSignature,
  bytesToHex,
  concatBytes,
} from '../src/lib/litedoge';

describe('LiteDoge Chain primitives', () => {
  it('matches the published LiteDoge address test vector', () => {
    // From ldoge/Litedoge-Address-Generator README. This WIF is an uncompressed key.
    const priv = hexToBytes('c22de4bc71db1c83f10ede9657c8773757bad57862a64d714afb1974f11e3631');
    const uncompressedWif = '6kspDVAMm5WVVmBtF716jzQQTNKC6NrmqM6niqoNUoq9C6L6y95';
    expect(encodeWif(priv, false)).toBe(uncompressedWif);
    const decoded = decodeWif(uncompressedWif);
    expect(bytesToHex(decoded.privateKey)).toBe(bytesToHex(priv));
    expect(decoded.address).toBe('dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM');
    expect(decoded.compressed).toBe(false);
    expect(decoded.address).toBe(pubkeyToAddress(secp256k1.getPublicKey(priv, false)));

    const compressedWif = encodeWif(priv, true);
    expect(compressedWif.startsWith('S')).toBe(true);
    const compressed = decodeWif(compressedWif);
    expect(compressed.compressed).toBe(true);
    expect(compressed.address).toBe('dWLEmTQyHgBYV5omvjGPQzE3KMrHzKyjmE');
    expect(compressed.address).toBe(pubkeyToAddress(secp256k1.getPublicKey(priv, true)));
  });

  it('uses LiteDoge address and WIF prefixes', () => {
    expect(LDOGE.pubKeyHash).toBe(0x5a);
    expect(LDOGE.wif).toBe(0xab);
    const { hash160: h } = decodeAddress('dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM');
    expect(bytesToHex(h)).toBe('f4ecb153736dac530f7fb062adc0a8c490749e96');
    expect(bytesToHex(p2pkhScript('dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM'))).toBe('76a914' + bytesToHex(h) + '88ac');
    expect(isValidAddress('dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM')).toBe(true);
    expect(isValidAddress('1BoatSLRHtKNngkdXEeobR76b53LETtpyT')).toBe(false);
  });

  it('formats and parses LDOGE amounts exactly', () => {
    expect(parseLdogeToSat('12.34567891')).toBe(1234567891n);
    expect(parseLdogeToSat('0.00000001')).toBe(1n);
    expect(() => parseLdogeToSat('0.000000001')).toThrow();
    expect(formatLdoge(1234567890n)).toBe('12.3456789');
    expect(formatLdoge(-150000000n)).toBe('-1.50');
    expect(formatLdoge(0n)).toBe('0.00');
  });

  it('uses the post-594,999 fee schedule', () => {
    expect(feeForSize(226)).toBe(10_000_000n);
    expect(feeForSize(1000)).toBe(20_000_000n);
    expect(feeForSize(1001)).toBe(20_000_000n);
  });

  it('signs a Peercoin-style LiteDoge transaction with nTime and SIGHASH_ALL', () => {
    const priv = hexToBytes('c22de4bc71db1c83f10ede9657c8773757bad57862a64d714afb1974f11e3631');
    const address = pubkeyToAddress(secp256k1.getPublicKey(priv, true));
    const recipientPriv = hexToBytes('11'.repeat(32));
    const recipient = pubkeyToAddress(secp256k1.getPublicKey(recipientPriv, true));
    const built = buildSignedTransaction({
      utxos: [
        { txid: 'ab'.repeat(32), vout: 1, valueSat: 500_00000000n, address },
        { txid: 'cd'.repeat(32), vout: 0, valueSat: 60_00000000n, address },
      ],
      recipient,
      amountSat: 520_00000000n,
      changeAddress: address,
      getKey: () => ({ privateKey: priv, compressed: true }),
      nowSeconds: 1_700_000_000,
    });
    expect(built.feeSat).toBe(10_000_000n);
    expect(built.changeSat).toBe(39_90000000n);
    expect(built.outputs.map((o) => o.valueSat)).toEqual([520_00000000n, 39_90000000n]);

    const parsed = parseTx(built.raw);
    expect(parsed.version).toBe(1);
    expect(parsed.time).toBe(1_700_000_000);
    expect(parsed.lockTime).toBe(0);
    expect(parsed.inputs.length).toBe(2);
    expect(parsed.inputs[0].txid).toBe('ab'.repeat(32));
    expect(parsed.inputs[0].vout).toBe(1);
    expect(parsed.txid).toBe(built.txid);
    expect(txidFromRaw(built.raw)).toBe(built.txid);
    expect(verifyInputSignature(parsed, 0, address)).toBe(true);
    expect(verifyInputSignature(parsed, 1, address)).toBe(true);

    // SIGHASH_ALL byte is the last byte of the signature push.
    expect(parsed.inputs[0].scriptSig[1 + parsed.inputs[0].scriptSig[0] - 1]).toBe(0x01);
    expect(bytesToHex(parsed.outputs[0].scriptPubKey)).toBe(bytesToHex(p2pkhScript(recipient)));
  });

  it('signs each input independently and stays valid with several inputs', () => {
    const keys = [
      hexToBytes('22'.repeat(32)),
      hexToBytes('33'.repeat(32)),
      hexToBytes('44'.repeat(32)),
    ];
    const addresses = keys.map((k) => pubkeyToAddress(secp256k1.getPublicKey(k, true)));
    const keyByAddress = new Map(addresses.map((a, i) => [a, { privateKey: keys[i], compressed: true }]));
    const recipient = pubkeyToAddress(secp256k1.getPublicKey(hexToBytes('55'.repeat(32)), true));
    const built = buildSignedTransaction({
      utxos: addresses.map((address, i) => ({
        txid: String(i + 1).padStart(2, '0').repeat(32),
        vout: i,
        valueSat: 5_00000000n,
        address,
      })),
      recipient,
      amountSat: 12_00000000n,
      changeAddress: addresses[0],
      getKey: (a) => keyByAddress.get(a) ?? null,
      nowSeconds: 1_700_000_100,
    });
    const parsed = parseTx(built.raw);
    expect(parsed.inputs.length).toBe(3);
    parsed.inputs.forEach((_, i) => expect(verifyInputSignature(parsed, i, addresses[i])).toBe(true));
  });

  it('adds feeBoostSat to the fee when a failed payment is sent again', () => {
    const priv = hexToBytes('77'.repeat(32));
    const address = pubkeyToAddress(secp256k1.getPublicKey(priv, true));
    const utxos = [{ txid: '34'.repeat(32), vout: 0, valueSat: 100_00000000n, address }];
    const getKey = () => ({ privateKey: priv, compressed: true });
    const built = buildSignedTransaction({
      utxos,
      recipient: address,
      amountSat: 50_00000000n,
      changeAddress: address,
      getKey,
      nowSeconds: 1_700_000_300,
      feeBoostSat: 10_000_000n,
    });
    expect(built.feeSat).toBe(20_000_000n);
    expect(built.changeSat).toBe(49_80000000n);
    expect(100_00000000n - built.amountSat - built.changeSat).toBe(built.feeSat);
    const maxNormal = findMaxSendAmount({ utxos, changeAddress: address, getKey });
    const maxBoost = findMaxSendAmount({ utxos, changeAddress: address, getKey, feeBoostSat: 10_000_000n });
    expect(maxNormal).toBe(99_90000000n);
    expect(maxNormal - maxBoost).toBe(10_000_000n);
  });

  it('rejects a transaction when a signature byte changes', () => {
    const priv = hexToBytes('66'.repeat(32));
    const address = pubkeyToAddress(secp256k1.getPublicKey(priv, true));
    const built = buildSignedTransaction({
      utxos: [{ txid: '12'.repeat(32), vout: 0, valueSat: 2_00000000n, address }],
      recipient: address,
      amountSat: 1_00000000n,
      changeAddress: address,
      getKey: () => ({ privateKey: priv, compressed: true }),
      nowSeconds: 1_700_000_200,
    });
    const parsed = parseTx(built.raw);
    const bad = { ...parsed, inputs: [{ ...parsed.inputs[0], scriptSig: parsed.inputs[0].scriptSig.slice() }] };
    bad.inputs[0].scriptSig[10] ^= 0x01;
    expect(verifyInputSignature(bad, 0, address)).toBe(false);
  });

  it('computes merkle roots the same way as Core', () => {
    const a = sha256d(hexToBytes('01'));
    const b = sha256d(hexToBytes('02'));
    const c = sha256d(hexToBytes('03'));
    expect(bytesToHex(computeMerkleRoot([a]))).toBe(bytesToHex(a));
    expect(bytesToHex(computeMerkleRoot([a, b]))).toBe(bytesToHex(sha256d(concatBytes(a, b))));
    const ab = sha256d(concatBytes(a, b));
    const cc = sha256d(concatBytes(c, c));
    expect(bytesToHex(computeMerkleRoot([a, b, c]))).toBe(bytesToHex(sha256d(concatBytes(ab, cc))));
  });

  it('derives P2PKH scripts and hash160 consistently', () => {
    const h = hash160(hexToBytes('02' + '11'.repeat(32)));
    expect(bytesToHex(p2pkhScriptFromHash(h))).toBe('76a914' + bytesToHex(h) + '88ac');
    const sigHash = signatureHash(
      { version: 1, time: 1, inputs: [{ txid: '00'.repeat(32), vout: 0, scriptSig: new Uint8Array(), sequence: 0xffffffff }], outputs: [], lockTime: 0 },
      0,
      p2pkhScriptFromHash(h),
      1,
    );
    expect(sigHash.length).toBe(32);
  });
});
