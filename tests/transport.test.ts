import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TransportUnavailableError,
  defaultTransportFactory,
  isNativeTransportAvailable,
  nativeTransportFactory,
} from '../src/lib/lightnode/transport';

const originalWindow = (globalThis as { window?: unknown }).window;

function bytes(values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

function installFakeBridge(writeResult = true) {
  const win: Record<string, unknown> = {
    LiteDogeNative: {
      tcpConnect: vi.fn(),
      tcpWrite: vi.fn(() => writeResult),
      tcpClose: vi.fn(),
    },
  };
  (globalThis as { window?: unknown }).window = win;
  return win as {
    LiteDogeNative: {
      tcpConnect: ReturnType<typeof vi.fn>;
      tcpWrite: ReturnType<typeof vi.fn>;
      tcpClose: ReturnType<typeof vi.fn>;
    };
    __litedogeTcp?: { onEvent: (id: string, event: string, data: string) => void };
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
});

describe('native TCP transport (Android bridge contract)', () => {
  it('uses the native transport only when window.LiteDogeNative exists', () => {
    delete (globalThis as { window?: unknown }).window;
    expect(isNativeTransportAvailable()).toBe(false);
    const unavailable = defaultTransportFactory();
    expect(() => unavailable('1.2.3.4', 17014)).toThrow(TransportUnavailableError);

    installFakeBridge();
    expect(isNativeTransportAvailable()).toBe(true);
    const factory = defaultTransportFactory();
    expect(typeof factory('1.2.3.4', 17014).connect).toBe('function');
  });

  it('connects, encodes writes, decodes data, and reports close', async () => {
    const win = installFakeBridge();
    const transport = nativeTransportFactory('45.86.162.135', 17014);
    const received: number[] = [];
    let closed = 0;
    transport.onData = (chunk) => received.push(...chunk);
    transport.onClose = () => {
      closed += 1;
    };

    expect(transport.isOpen()).toBe(false);
    const connected = transport.connect('45.86.162.135', 17014);
    const [id, host, port] = win.LiteDogeNative.tcpConnect.mock.calls[0] as [string, string, number];
    expect(typeof id).toBe('string');
    expect(host).toBe('45.86.162.135');
    expect(port).toBe(17014);
    expect(transport.isOpen()).toBe(false);

    win.__litedogeTcp!.onEvent(id, 'connected', '');
    await connected;
    expect(transport.isOpen()).toBe(true);

    transport.write(Uint8Array.from([0, 1, 2, 255]));
    const [writeId, base64] = win.LiteDogeNative.tcpWrite.mock.calls[0] as [string, string];
    expect(writeId).toBe(id);
    expect(Array.from(Buffer.from(base64, 'base64'))).toEqual([0, 1, 2, 255]);

    win.__litedogeTcp!.onEvent(id, 'data', Buffer.from([9, 8, 7, 0]).toString('base64'));
    expect(received).toEqual([9, 8, 7, 0]);

    win.__litedogeTcp!.onEvent(id, 'closed', '');
    expect(transport.isOpen()).toBe(false);
    expect(closed).toBe(1);
  });

  it('rejects connect on a native error event and forwards later errors', async () => {
    const win = installFakeBridge();
    const failing = nativeTransportFactory('1.2.3.4', 17014);
    const pending = failing.connect('1.2.3.4', 17014);
    const failId = win.LiteDogeNative.tcpConnect.mock.calls[0][0] as string;
    win.__litedogeTcp!.onEvent(failId, 'error', 'Connection refused');
    await expect(pending).rejects.toThrow('Connection refused');

    const transport = nativeTransportFactory('1.2.3.4', 17014);
    const errors: string[] = [];
    let closed = 0;
    transport.onError = (message) => errors.push(message);
    transport.onClose = () => {
      closed += 1;
    };
    const connected = transport.connect('1.2.3.4', 17014);
    const id = win.LiteDogeNative.tcpConnect.mock.calls[1][0] as string;
    win.__litedogeTcp!.onEvent(id, 'connected', '');
    await connected;
    win.__litedogeTcp!.onEvent(id, 'error', 'Reset by peer');
    expect(errors).toEqual(['Reset by peer']);

    transport.close();
    expect(win.LiteDogeNative.tcpClose).toHaveBeenCalledWith(id);
    expect(closed).toBe(1);
    // Events that arrive after close are ignored.
    win.__litedogeTcp!.onEvent(id, 'error', 'late');
    win.__litedogeTcp!.onEvent(id, 'closed', '');
    expect(errors).toHaveLength(1);
    expect(closed).toBe(1);
  });

  it('rejects a pending connect when the transport is closed', async () => {
    const win = installFakeBridge();
    const transport = nativeTransportFactory('1.2.3.4', 17014);
    let closed = 0;
    transport.onClose = () => {
      closed += 1;
    };
    const pending = transport.connect('1.2.3.4', 17014);
    const id = win.LiteDogeNative.tcpConnect.mock.calls[0][0] as string;
    transport.close();
    await expect(pending).rejects.toThrow(/closed/i);
    expect(win.LiteDogeNative.tcpClose).toHaveBeenCalledWith(id);
    expect(closed).toBe(1);
    // A late native event for the closed socket is ignored.
    win.__litedogeTcp!.onEvent(id, 'connected', '');
    expect(transport.isOpen()).toBe(false);
  });

  it('throws on write when the bridge reports a closed socket', async () => {
    const win = installFakeBridge(false);
    const transport = nativeTransportFactory('1.2.3.4', 17014);
    const connected = transport.connect('1.2.3.4', 17014);
    const id = win.LiteDogeNative.tcpConnect.mock.calls[0][0] as string;
    win.__litedogeTcp!.onEvent(id, 'connected', '');
    await connected;
    expect(() => transport.write(bytes([1]))).toThrow(/closed while sending/);
  });

  it('ignores events for unknown transport ids', async () => {
    const win = installFakeBridge();
    const transport = nativeTransportFactory('1.2.3.4', 17014);
    let closed = 0;
    transport.onClose = () => {
      closed += 1;
    };
    win.__litedogeTcp!.onEvent('someone-else', 'closed', '');
    win.__litedogeTcp!.onEvent('someone-else', 'error', 'nope');
    expect(closed).toBe(0);
    expect(transport.isOpen()).toBe(false);
  });
});
