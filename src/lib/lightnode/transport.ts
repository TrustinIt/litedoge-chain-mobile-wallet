/**
 * TCP transport abstraction for the in-app light node.
 *
 * Browsers cannot open raw TCP sockets, so the PWA uses the chain-data service.
 * The Android wrapper injects `window.LiteDogeNative` with a small TCP bridge;
 * the light node uses that bridge to talk to LiteDoge peers on port 17014.
 */

export interface P2PTransport {
  onData?: (chunk: Uint8Array) => void;
  onClose?: () => void;
  onError?: (message: string) => void;
  connect(host: string, port: number): Promise<void>;
  write(data: Uint8Array): void;
  close(): void;
  isOpen(): boolean;
}

export type TransportFactory = (host: string, port: number) => P2PTransport;

export class TransportUnavailableError extends Error {
  constructor(message = 'The built-in light node needs the LiteDoge-Chain Mobile Wallet mobile app (Android or iPhone), because web browsers cannot open peer connections. Use chain service mode here, or install the mobile app.') {
    super(message);
    this.name = 'TransportUnavailableError';
  }
}

interface NativeTcpBridge {
  tcpConnect(id: string, host: string, port: number): void;
  tcpWrite(id: string, base64: string): boolean;
  tcpClose(id: string): void;
}

interface TcpEventSink {
  handle(id: string, event: string, data: string): void;
}

type NativeWindow = Window & {
  LiteDogeNative?: NativeTcpBridge;
  __litedogeTcp?: { onEvent: (id: string, event: string, data: string) => void };
};

const sinks = new Map<string, TcpEventSink>();
let transportCounter = 0;

export function isNativeTransportAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean((window as NativeWindow).LiteDogeNative);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function installDispatcher(): void {
  const w = window as NativeWindow;
  if (w.__litedogeTcp) return;
  w.__litedogeTcp = {
    onEvent(id: string, event: string, data: string) {
      const sink = sinks.get(id);
      if (sink) sink.handle(id, event, data);
    },
  };
}

class AndroidTcpTransport implements P2PTransport {
  onData?: (chunk: Uint8Array) => void;
  onClose?: () => void;
  onError?: (message: string) => void;
  private readonly id: string;
  private open = false;
  private closed = false;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((error: Error) => void) | null = null;

  constructor() {
    installDispatcher();
    this.id = `tcp${++transportCounter}`;
    sinks.set(this.id, this);
  }

  handle(id: string, event: string, data: string): void {
    if (id !== this.id) return;
    if (event === 'connected') {
      this.open = true;
      const resolve = this.connectResolve;
      this.connectResolve = null;
      this.connectReject = null;
      resolve?.();
    } else if (event === 'data') {
      if (!this.onData || !data) return;
      try {
        this.onData(base64ToBytes(data));
      } catch (error) {
        this.onError?.(error instanceof Error ? error.message : 'Cannot decode peer data.');
      }
    } else if (event === 'error') {
      const message = data || 'Peer connection failed.';
      if (this.connectReject) {
        const reject = this.connectReject;
        this.connectResolve = null;
        this.connectReject = null;
        reject(new Error(message));
      } else {
        this.onError?.(message);
      }
    } else if (event === 'closed') {
      this.markClosed();
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    sinks.delete(this.id);
    if (this.connectReject) {
      const reject = this.connectReject;
      this.connectResolve = null;
      this.connectReject = null;
      reject(new Error('The peer closed the connection.'));
    }
    this.onClose?.();
  }

  connect(host: string, port: number): Promise<void> {
    const bridge = (window as NativeWindow).LiteDogeNative;
    if (!bridge) return Promise.reject(new TransportUnavailableError());
    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
      try {
        bridge.tcpConnect(this.id, host, port);
      } catch (error) {
        this.connectResolve = null;
        this.connectReject = null;
        reject(new Error(error instanceof Error ? error.message : 'Cannot start the peer connection.'));
      }
    });
  }

  write(data: Uint8Array): void {
    const bridge = (window as NativeWindow).LiteDogeNative;
    if (!bridge || !this.open) throw new Error('Peer connection is not open.');
    const ok = bridge.tcpWrite(this.id, bytesToBase64(data));
    if (!ok) throw new Error('The peer connection closed while sending.');
  }

  close(): void {
    const bridge = (window as NativeWindow).LiteDogeNative;
    try {
      bridge?.tcpClose(this.id);
    } catch {
      // Ignore close errors.
    }
    this.open = false;
    if (!this.closed) {
      this.closed = true;
      sinks.delete(this.id);
      // A connect that is still waiting must fail now, not after the native timeout.
      const reject = this.connectReject;
      this.connectResolve = null;
      this.connectReject = null;
      reject?.(new Error('The peer connection closed.'));
      this.onClose?.();
    }
  }

  isOpen(): boolean {
    return this.open;
  }
}

export const nativeTransportFactory: TransportFactory = () => new AndroidTcpTransport();

export function defaultTransportFactory(): TransportFactory {
  if (isNativeTransportAvailable()) return nativeTransportFactory;
  return () => {
    throw new TransportUnavailableError();
  };
}
