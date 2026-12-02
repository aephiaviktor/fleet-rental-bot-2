const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const HANDOVER_DELAY_MS = 10_000;
const HANDOVER_RETRY_WINDOW_MS = 5 * MINUTE_MS;
export const BONUS_RPC_RETRY_MS = 15 * MINUTE_MS;

export interface BonusCheck {
  nextAtMs: number;
  handoverAtMs: number | null;
}

/** Rental end and polling time are both expressed in local-clock milliseconds. */
export function nextBonusCheck(nowMs: number, rentalEndMs: number | null, previous?: BonusCheck, rpcFailed = false): BonusCheck {
  const handoverAtMs = rentalEndMs === null ? previous?.handoverAtMs ?? null : Math.ceil(rentalEndMs) + HANDOVER_DELAY_MS;
  const regularAtMs = nowMs + (rpcFailed ? BONUS_RPC_RETRY_MS : DAY_MS);
  if (handoverAtMs === null) return { nextAtMs: regularAtMs, handoverAtMs };
  if (nowMs < handoverAtMs) return { nextAtMs: Math.min(regularAtMs, handoverAtMs), handoverAtMs };
  if (nowMs + MINUTE_MS <= handoverAtMs + HANDOVER_RETRY_WINDOW_MS) {
    return { nextAtMs: nowMs + MINUTE_MS, handoverAtMs };
  }
  return { nextAtMs: regularAtMs, handoverAtMs: null };
}
