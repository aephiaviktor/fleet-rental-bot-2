import type { ContractSnapshot } from '@sly-rentals/core';
import type { BonusProof } from './bonus-bid-evidence.js';
import type { FleetContractSnapshot, FleetWatchEntry } from './model.js';
import type { AppSettings } from './settings-store.js';
import { withRpcDeadline } from './rpc-fetch-limiter.js';

type Context = {
  entry: FleetWatchEntry;
  settings: Pick<AppSettings, 'walletAddress' | 'playerProfile' | 'rpcUrl'>;
  raw: ContractSnapshot;
  mapped: FleetContractSnapshot;
};
type Verify = (context: Context, stage: (name: string) => void) => Promise<BonusProof>;

function verificationError(error: unknown): string {
  // Avoid logging arbitrary provider bodies, URLs or request headers.
  const message = error instanceof Error ? error.message : String(error);
  const code = message.match(/\b(?:429|408|5\d\d|401|403|ECONNRESET|ETIMEDOUT|ENOTFOUND|SQLITE_BUSY)\b/i)?.[0];
  if (code) return code;
  if (/timeout|timed out|abort/i.test(message)) return 'request timeout or abort';
  if (/fetch failed|network/i.test(message)) return 'network error';
  if (/invalid json|unexpected token/i.test(message)) return 'invalid JSON response';
  if (error instanceof Error && ['TypeError','RangeError','SyntaxError','SolanaError'].includes(error.name)) return error.name;
  return 'unclassified error';
}

// One controller per LCFS timer. No signatures, balances or transaction plans are cached.
export function createBonusVerification(prepareAtMs: number, verify: Verify,
  report: (detail: { stage: string; elapsedMs: number; remainingToPrepareMs: number; result: string }) => void) {
  let verifiedKey: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let active: AbortController | undefined;
  const check = async (load: (stage: (name: string) => void) => Promise<Context | null>, timeoutMs = 15_000): Promise<BonusProof | null> => {
    const start = Date.now();
    const budget = Math.max(1, Math.min(15_000, Math.floor(timeoutMs)));
    const controller = new AbortController();
    active = controller;
    const { signal } = controller;
    let stage = 'load settings';
    const timeout = setTimeout(() => controller.abort(), budget);
    const expired = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once:true }));
    let proof: BonusProof | null;
    try {
      proof = await Promise.race([expired, withRpcDeadline(signal, async () => {
        const context = await load(name => { stage = name; });
        signal.throwIfAborted();
        if (!context) return null;
        const { entry, settings, mapped, raw } = context;
        const key = JSON.stringify([entry.contractAddress, entry.requestedDurationSeconds, settings.playerProfile,
          settings.walletAddress, settings.rpcUrl, mapped.activeRentalIdentity, mapped.activeRentalEndsAtMs,
          raw.queuedRental?.address, mapped.reservationIdentity]);
        if (mapped.reservationIdentity && key === verifiedKey) {
          // Hand the proof off once. LCFS invalidates it on any subsequent queue change.
          verifiedKey = undefined;
          stage = 'reuse verified reservation';
          return { verified: true } as const;
        }
        verifiedKey = undefined;
        if (timeoutMs <= 0) return { verified: false, reason: 'Too late to verify a changed Bonus reservation' } as const;
        stage = 'verify reservation';
        const result = await verify(context, name => { stage = name; });
        signal.throwIfAborted();
        if (!cancelled && result.verified && mapped.reservationIdentity) verifiedKey = key;
        return result;
      })]);
    } catch (error) {
      const cause = signal.aborted && signal.reason === 'cancelled' ? 'cancelled' : signal.aborted ? `timeout after ${budget} ms` : verificationError(error);
      proof = { verified: false, retryable: true, reason: `Bonus verification failed at ${stage} (${cause})` };
    } finally {
      if (active === controller) active = undefined;
      clearTimeout(timeout);
    }
    if (proof) report({ stage, elapsedMs: Date.now() - start, remainingToPrepareMs: prepareAtMs - start,
      result: proof.verified ? 'verified' : proof.reason });
    return proof;
  };

  // At the default T-30 preparation time these are T-120, T-90 and T-60.
  // Normal preparation always has the final opportunity, including after a restart.
  function schedule(load: (stage: (name: string) => void) => Promise<Context | null>) {
    const slots = [90_000, 60_000, 30_000].map(lead => prepareAtMs - lead);
    const arm = () => {
      const now = Date.now();
      if (cancelled || !slots.length || prepareAtMs - now < 16_000) return;
      while (slots.length > 1 && slots[1] <= now) slots.shift();
      const target = slots.shift()!;
      timer = setTimeout(async () => {
        if (cancelled || prepareAtMs - Date.now() < 16_000) return;
        const result = await check(load);
        if (!result || result.verified || !result.retryable) return;
        while (slots.length && slots[0] <= Date.now()) slots.shift();
        arm();
      }, Math.max(0, target - now));
    };
    arm();
  }
  return { check, schedule, cancel: () => { cancelled = true; clearTimeout(timer); active?.abort('cancelled'); } };
}
