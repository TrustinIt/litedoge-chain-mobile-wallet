/** Minimal JSON-RPC client for a LiteDoge Core node (operator side only). */
export class CoreRpcError extends Error {
  constructor(message, code, data) {
    super(message);
    this.name = 'CoreRpcError';
    this.code = code;
    this.data = data;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CoreRpc {
  constructor(url, username, password, timeoutMs = 20_000) {
    if (!url) throw new Error('LITEDOGE_RPC_URL is required.');
    this.url = url;
    this.auth = username || password ? 'Basic ' + Buffer.from(`${username || ''}:${password || ''}`).toString('base64') : null;
    this.timeoutMs = timeoutMs;
    this.id = 0;
  }

  /**
   * Call an RPC method. Transport failures and timeouts (code -1) are retried
   * twice with a short backoff. Errors sent by the node are not retried, and
   * sendrawtransaction is never retried.
   */
  async call(method, params = [], options = {}) {
    const retries = Number.isInteger(options.retries) ? options.retries : method === 'sendrawtransaction' ? 0 : 2;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.callOnce(method, params);
      } catch (error) {
        const retryable = error instanceof CoreRpcError && error.code === -1;
        if (!retryable || attempt >= retries) throw error;
        await sleep(200 * 2 ** attempt);
      }
    }
  }

  async callOnce(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.auth ? { authorization: this.auth } : {}),
        },
        body: JSON.stringify({ jsonrpc: '1.0', id: ++this.id, method, params }),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (error?.name === 'AbortError') throw new CoreRpcError(`LiteDoge node timed out on ${method}.`, -1);
      throw new CoreRpcError(`Cannot reach LiteDoge node: ${error?.message || error}`, -1);
    }
    clearTimeout(timer);
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new CoreRpcError(`LiteDoge node returned HTTP ${response.status}. Check the RPC URL and credentials.`, response.status);
    }
    if (body.error) {
      throw new CoreRpcError(body.error.message || 'LiteDoge node RPC error', body.error.code, body.error.data);
    }
    if (!response.ok) throw new CoreRpcError(`LiteDoge node returned HTTP ${response.status}.`, response.status);
    return body.result;
  }
}
