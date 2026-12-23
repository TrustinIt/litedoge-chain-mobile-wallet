import { P2P_PORT } from './protocol';

export interface PeerTarget {
  host: string;
  port: number;
}

/** Parse "host", "host:port" or "[ipv6]:port" into a peer target. */
export function parsePeerTarget(raw: string): PeerTarget | null {
  let text = raw.trim().replace(/^(tcp|wss?|https?):\/\//i, '').replace(/\/.*$/, '');
  if (!text) return null;
  let host = text;
  let port = P2P_PORT;
  const bracket = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/.exec(text);
  if (bracket) {
    host = bracket[1];
    if (bracket[2]) port = Number(bracket[2]);
  } else if (text.split(':').length === 2) {
    const [h, p] = text.split(':');
    host = h;
    if (!/^\d{1,5}$/.test(p)) return null;
    port = Number(p);
  } else if (text.includes(':')) {
    return null;
  }
  if (!host || host.length > 253) return null;
  if (!/^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host) && !/^[0-9a-fA-F:]+$/.test(host)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export function normalizePeers(list: string[]): PeerTarget[] {
  const seen = new Set<string>();
  const out: PeerTarget[] = [];
  for (const item of list) {
    const parsed = parsePeerTarget(item);
    if (!parsed) continue;
    const key = `${parsed.host.toLowerCase()}:${parsed.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

export function formatPeer(peer: PeerTarget): string {
  return `${peer.host}:${peer.port}`;
}
