import type { ChainHistoryTx, ChainUtxo, WalletData } from './chain';

/** Combine several address-chunk answers from a chain service into one wallet view. */
export function mergeWalletData(parts: WalletData[]): WalletData {
  if (parts.length === 1) return parts[0];
  const synced = parts.length > 0 && parts.every((part) => part.synced);
  if (!synced) {
    return {
      synced: false,
      balanceSat: 0n,
      spendableSat: 0n,
      immatureSat: 0n,
      utxos: [],
      txs: [],
      chainHeight: parts.reduce<number | null>((max, part) => (part.chainHeight === null ? max : max === null ? part.chainHeight : Math.max(max, part.chainHeight)), null),
      scannedHeight: parts.reduce<number | null>((min, part) => (part.scannedHeight === null ? min : min === null ? part.scannedHeight : Math.min(min, part.scannedHeight)), null),
      usedAddresses: [],
    };
  }
  let balanceSat = 0n;
  let spendableSat = 0n;
  let immatureSat = 0n;
  const utxos = new Map<string, ChainUtxo>();
  const txs = new Map<string, ChainHistoryTx>();
  const used = new Set<string>();
  let chainHeight: number | null = null;
  let scannedHeight: number | null = null;
  for (const part of parts) {
    balanceSat += part.balanceSat;
    spendableSat += part.spendableSat;
    immatureSat += part.immatureSat;
    for (const utxo of part.utxos) utxos.set(`${utxo.txid}:${utxo.vout}`, utxo);
    for (const tx of part.txs) {
      const existing = txs.get(tx.txid);
      if (!existing) {
        txs.set(tx.txid, { ...tx });
      } else {
        // Each chunk sums only its own addresses, so adding the deltas gives the full wallet delta.
        existing.deltaSat += tx.deltaSat;
        existing.confirmations = Math.max(existing.confirmations, tx.confirmations);
        existing.pending = existing.pending || tx.pending;
        existing.failed = Boolean(existing.failed || tx.failed);
        existing.feeSat = existing.feeSat ?? tx.feeSat;
        existing.rawHex = existing.rawHex ?? tx.rawHex;
        existing.rejectReason = existing.rejectReason ?? tx.rejectReason;
      }
    }
    for (const address of part.usedAddresses ?? []) used.add(address);
    if (part.chainHeight !== null) chainHeight = chainHeight === null ? part.chainHeight : Math.max(chainHeight, part.chainHeight);
    if (part.scannedHeight !== null) scannedHeight = scannedHeight === null ? part.scannedHeight : Math.min(scannedHeight, part.scannedHeight);
  }
  return {
    synced: true,
    balanceSat,
    spendableSat,
    immatureSat,
    utxos: Array.from(utxos.values()),
    txs: Array.from(txs.values()).sort((a, b) => Number(Boolean(b.pending)) - Number(Boolean(a.pending)) || b.height - a.height || b.time - a.time).slice(0, 80),
    chainHeight,
    scannedHeight,
    usedAddresses: Array.from(used),
  };
}
