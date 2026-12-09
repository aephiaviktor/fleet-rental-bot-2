import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createSolanaRpc, signature } from '@solana/kit';

export async function appendLcfsDiagnostic(directory: string, event: Record<string, unknown>): Promise<void> {
  const at = new Date().toISOString();
  const folder = path.join(directory, 'lcfs-diagnostics');
  await mkdir(folder, { recursive: true });
  // Error strings may contain provider URLs. Never persist URL credentials/query keys.
  const json = JSON.stringify({ at, ...event }).replace(/https?:\/\/[^\s"\\]+/g, '[provider URL redacted]');
  await appendFile(path.join(folder, `${at.slice(0, 10)}.jsonl`), json + '\n', { mode: 0o600 });
}

interface Confirmation {
  status: 'confirmed' | 'failed-on-chain' | 'confirmation-unknown';
  signature: string;
  observedAtMs: number;
  confirmationLatencyMs: number;
  firstObservedAtMs?: number;
  firstObservedLatencyMs?: number;
  firstObservedSlot?: string;
  slot?: string;
  blockTimeMs?: number | null;
  error?: unknown;
}
/** Runs in the background: confirmation latency is not asserted to be execution latency. */
export async function observeLcfsConfirmation(rpcUrl: string, sig: string, sentAtMs: number, record: (result: Confirmation) => Promise<unknown>): Promise<void> {
  const rpc = createSolanaRpc(rpcUrl);
  const transactionSignature = signature(sig);
  const startedAtMs = Date.now();
  const deadlineMs = startedAtMs + 90_000;
  let firstObserved: Pick<Confirmation, 'firstObservedAtMs' | 'firstObservedLatencyMs' | 'firstObservedSlot'> = {};
  while (Date.now() < deadlineMs) {
    try {
      const fastPoll = Date.now() - startedAtMs < 2_000;
      const result = await rpc.getSignatureStatuses([transactionSignature], { searchTransactionHistory: !fastPoll }).send();
      const observedAtMs = Date.now();
      const status = result.value[0];
      if (status && firstObserved.firstObservedAtMs === undefined) {
        firstObserved = { firstObservedAtMs: observedAtMs, firstObservedLatencyMs: observedAtMs - sentAtMs, firstObservedSlot: String(status.slot) };
      }
      if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
        let blockTimeMs: number | null = null;
        try {
          const tx = await rpc.getTransaction(transactionSignature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }).send();
          if (tx?.blockTime != null) blockTimeMs = Number(tx.blockTime) * 1_000;
        } catch { /* Confirmation remains valid even if the block timestamp is unavailable. */ }
        await record({ ...firstObserved, blockTimeMs, status: status.err ? 'failed-on-chain' : 'confirmed', signature: sig,
          observedAtMs, confirmationLatencyMs: observedAtMs - sentAtMs, slot: String(status.slot), error: status.err });
        return;
      }
    } catch { /* Keep trying without interrupting the bidding window. */ }
    const delayMs = firstObserved.firstObservedAtMs === undefined && Date.now() - startedAtMs < 2_000 ? 250 : 5_000;
    await new Promise(resolve => setTimeout(resolve, Math.min(delayMs, Math.max(0, deadlineMs - Date.now()))));
  }
  await record({ ...firstObserved, status: 'confirmation-unknown', signature: sig, observedAtMs: Date.now(), confirmationLatencyMs: Date.now() - sentAtMs });
}
