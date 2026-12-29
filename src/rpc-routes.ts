function restricted(message: unknown) {
  return /\b(401|402|403|429)\b|rate[ _-]?limit|too many requests|max usage|quota|credits?|unauthori[sz]ed|forbidden|payment required|invalid api.?key|access denied|usage limit|budget exhausted/i.test(String(message));
}

function terminalError(value: unknown) {
  const error = value as { message?: string; code?: number } | null;
  if (restricted(error?.message ?? error) || restricted(error?.code)) return false;
  return /simulation failed|transaction rejected|preflight failure|instruction error|custom program error|blockhash not found|block height exceeded|insufficient funds|invalid param|already processed|signature verification failed/i.test(String(error?.message ?? value))
    || [-32600, -32601, -32602, -32002, -32003, -32006, -32010, -32012, -32013, -32015].includes(Number(error?.code));
}

// 'stop' propagates a refusal without reporting successful recovery.
async function inspectRpc(response: Response, body: string) {
  if (!response) return 'Missing response';
  if ([401, 402, 403, 429].includes(response.status)) return 'HTTP ' + response.status;
  let request;
  try { request = JSON.parse(body); } catch { /* opaque body */ }
  let payload;
  if (typeof response.clone !== 'function') return 'Invalid RPC response';
  const raw = await response.clone().text();
  try { payload = JSON.parse(raw); }
  catch { return restricted(raw) ? 'RPC provider refused request' : 'Invalid RPC response'; }
  const replies = Array.isArray(payload) ? payload : [payload];
  if (replies.some((item: any) => item?.error && terminalError(item.error))) return 'stop';
  if (!response.ok) return restricted(raw) ? 'RPC provider refused request' : 'HTTP ' + response.status;
  const requests = Array.isArray(request) ? request : [request];
  if (!replies.length || Array.isArray(payload) !== Array.isArray(request) || requests.length !== replies.length) return 'Incomplete RPC response';
  const expected = new Map<unknown, {method?: string}>(requests.map((item: any): [unknown, {method?: string}] => [item?.id, item]));
  for (const reply of replies) {
    if (!reply || typeof reply !== 'object' || (reply.jsonrpc !== undefined && reply.jsonrpc !== '2.0')) return 'Malformed RPC response';
    if (reply.error) return restricted(reply.error.message) ? 'RPC provider refused request' : 'RPC node unavailable';
    if (!Object.hasOwn(reply, 'result')) return 'Missing RPC result';
    if (expected.has(undefined)) continue;
    if (!expected.has(reply.id)) return 'Unmatched RPC response';
    const method = expected.get(reply.id)?.method ?? '';
    expected.delete(reply.id);
    const result = reply.result;
    if (method === 'sendTransaction' && (typeof result !== 'string' || !result.trim())) return 'Missing transaction signature';
    if (result != null && ['getBalance', 'getMultipleAccounts', 'getAccountInfo', 'getLatestBlockhash', 'getSignatureStatuses', 'getTokenAccountBalance', 'getTokenAccountsByOwner', 'simulateTransaction'].includes(method)
        && (typeof result !== 'object' || !Object.hasOwn(result, 'value'))) return 'Missing RPC value';
  }
  return 'ok';
}

const labels = ['Main', 'Fallback 1', 'Fallback 2'];

function endpoint(value: string) {
  if (!value.trim()) return '';
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error('Invalid RPC URL'); }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Use an HTTP or HTTPS RPC URL without login credentials.');
  }
  parsed.hash = '';
  return parsed.href;
}

export class RpcRoutes {
  readonly urls: string[];
  private cooldown = new Map<string, number>();
  private active: string | null = null;
  private lastSwitch: { reason: string; at: number } | null = null;

  constructor(main: string, first = '', second = '') {
    this.urls = [main, first, second].map(endpoint);
    if (!this.urls[0]) throw new Error('Main RPC URL is required');
  }

  matches(input: RequestInfo | URL): boolean {
    const value = input instanceof Request ? input.url : String(input);
    try { return endpoint(value) === this.urls[0]; } catch { return false; }
  }

  status() { return { active: this.active, lastSwitch: this.lastSwitch }; }

  private select(role: string | null, reason: string, at: number) {
    if (this.active === role) return;
    this.active = role;
    this.lastSwitch = { reason, at };
  }

  async send(body: string, signal: AbortSignal | null | undefined, now: () => number,
    claim: () => Promise<void>, invoke: (url: string, signal: AbortSignal, retry: boolean) => Promise<Response>,
    timeoutMs: number, pinned?: string): Promise<Response> {
    const seen = new Set<string>();
    let problem = '';
    for (const [index, url] of this.urls.entries()) {
      if (!url || (pinned && url !== pinned) || seen.has(url) || (this.cooldown.get(url) ?? 0) > now()) continue;
      seen.add(url);
      signal?.throwIfAborted();
      await claim();
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      const wireSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let reason: string;
      try {
        const response = await invoke(url, wireSignal, seen.size > 1);
        reason = await inspectRpc(response, body);
        if (reason === 'stop') return response;
        if (reason === 'ok') {
          this.cooldown.delete(url);
          this.select(labels[index], problem || (this.lastSwitch ? 'Endpoint recovered' : 'First response'), now());
          return response;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (terminalError(error)) throw error;
        reason = timeout.aborted ? 'Timeout' : 'No RPC response';
      }
      this.cooldown.set(url, now() + 30000);
      problem = labels[index] + ': ' + reason;
      if (this.active === labels[index]) this.select(null, problem, now());
    }
    throw new Error(problem || 'All configured RPC endpoints are temporarily unavailable');
  }
}

// One configuration per running instance. In-flight requests retain their original routes.
let current: RpcRoutes | undefined;
export function configureRpcRoutes(main: string, first = '', second = '') {
  const next = new RpcRoutes(main, first, second);
  if (!current || current.urls.some((url, i) => url !== next.urls[i])) current = next;
}
export function getRpcRoutes() { return current; }
