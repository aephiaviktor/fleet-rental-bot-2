import { getRpcRoutes, type RpcRoutes } from './rpc-routes.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { deferNormalRpcUntil, deferRpcUntil, recordRpcUsageAttempt, tryClaimRpcSlot } from './fleet-database.js';

type FetchImplementation = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface LimitedFetchDependencies {
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
  maxReadAttempts?: number;
  routes?: RpcRoutes;
}

const rpcPriority = new AsyncLocalStorage<'normal' | 'urgent'>();
const rpcDeadline = new AsyncLocalStorage<AbortSignal>();

/** Bound background work, including SDK reads without a caller-provided signal. */
export function withRpcDeadline<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  return rpcDeadline.run(signal, operation);
}

export async function withUrgentRpcPriority<T>(databasePath: string, operation: () => Promise<T>): Promise<T> {
  deferNormalRpcUntil(databasePath, Date.now() + 30_000);
  return rpcPriority.run('urgent', operation);
}

function isDatabaseBusy(error: unknown): boolean {
  // Extended SQLite result codes retain the primary code in the low byte.
  const sqlite = error as { code?: string; errcode?: number } | null;
  if (sqlite?.code !== 'ERR_SQLITE_ERROR' || typeof sqlite.errcode !== 'number') return false;
  const primary = sqlite.errcode & 0xff;
  return primary === 5 || primary === 6; // SQLITE_BUSY / SQLITE_LOCKED
}

function rpcMethod(init?: RequestInit): string | null {
  if (typeof init?.body !== 'string') return null;
  try {
    const payload = JSON.parse(init.body) as { jsonrpc?: unknown; method?: unknown };
    return payload.jsonrpc === '2.0' && typeof payload.method === 'string' ? payload.method : null;
  } catch {
    return null;
  }
}

function safeRpcMethod(method: string): string {
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(method) ? method : 'unknown';
}

function rpcProvider(input: RequestInfo | URL): string {
  try {
    const value = input instanceof Request ? input.url : String(input);
    const url = new URL(value);
    return url.hostname === 'beta.helius-rpc.com' && url.pathname === '/fast' ? 'Helius Sender' : 'Direct RPC';
  } catch {
    return 'Direct RPC';
  }
}

function retryAfterMs(response: Response, nowMs: number): number | null {
  const value = response.headers.get('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - nowMs) : null;
}

export function createLimitedRpcFetch(
  databasePath: string,
  instance: string,
  fetchImplementation: FetchImplementation = globalThis.fetch.bind(globalThis),
  dependencies: LimitedFetchDependencies = {},
): FetchImplementation {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((delayMs: number) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  const maxReadAttempts = dependencies.maxReadAttempts ?? 3;

  return async (input, init) => {
    const parsedMethod = rpcMethod(init);
    if (!parsedMethod) return fetchImplementation(input, init);
    const deadline = rpcDeadline.getStore();
    const signal = deadline && init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline ?? init?.signal;
    if (deadline) init = { ...init, signal };
    const method = safeRpcMethod(parsedMethod);
    const provider = rpcProvider(input);
    const config = dependencies.routes ?? getRpcRoutes();
    const routes = provider === 'Direct RPC' && config?.matches(input) ? config : undefined;
    const mayRetry = method !== 'sendTransaction';
    const attempts = mayRetry ? maxReadAttempts : 1;
    let response: Response | null = null;

    const claimSlot = async () => {
      const urgent = rpcPriority.getStore() === 'urgent';
      let lockWaitRemaining = urgent ? 500 : 8000;
      let backoff = 10;
      for (;;) {
        signal?.throwIfAborted();
        let claim;
        try {
          claim = tryClaimRpcSlot(databasePath, now(), urgent);
        } catch (error) {
          if (!isDatabaseBusy(error)) throw error;
          if (!lockWaitRemaining) throw new Error('Local RPC limiter database is busy. Retry the fleet refresh.', { cause: error });
          // Only repeat local admission. No network request has started yet.
          const delay = Math.min(backoff, lockWaitRemaining);
          await sleep(delay);
          lockWaitRemaining -= delay;
          backoff = Math.min(urgent ? 40 : 200, backoff * 2);
          continue;
        }
        if (claim.claimed) break;
        await sleep(Math.max(1, claim.waitMs));
      }
    };
    let lastTarget: string | undefined;
    const wire = (target: RequestInfo | URL, options: RequestInit | undefined, retry: boolean) => {
      if (routes) lastTarget = String(target);
      const pending = fetchImplementation(target, options);
      try {
        recordRpcUsageAttempt(databasePath, instance, method, provider, retry, now());
      } catch {
        // Usage telemetry must never change RPC behavior after a wire attempt starts.
      }
      return pending;
    };
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (routes) {
        response = await routes.send(init!.body as string, signal, now, claimSlot,
          (url, wireSignal, retry) => wire(url, { ...init, signal: wireSignal }, retry || attempt > 0),
          rpcPriority.getStore() === 'urgent' ? 1000 : 8000, lastTarget);
      } else {
        await claimSlot();
        response = await wire(input, init, attempt > 0);
      }
      if (response.status !== 429) return response;

      const delayMs = retryAfterMs(response, now()) ?? Math.min(30_000, 1_000 * (2 ** attempt));
      deferRpcUntil(databasePath, now() + delayMs);
      if (!mayRetry || attempt === attempts - 1) return response;
      await response.body?.cancel().catch(() => {});
    }
    return response!;
  };
}

const INSTALLATION_MARK = Symbol.for('fleet-rental-bot-2.rpc-fetch-limiter');

export function installLimitedRpcFetch(databasePath: string, instance: string): void {
  const state = globalThis as typeof globalThis & { [INSTALLATION_MARK]?: boolean };
  if (state[INSTALLATION_MARK]) return;
  globalThis.fetch = createLimitedRpcFetch(databasePath, instance, globalThis.fetch.bind(globalThis));
  state[INSTALLATION_MARK] = true;
}
