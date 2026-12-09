import { createRequire } from 'node:module';
import { address, createNoopSigner, createSolanaRpc } from '@solana/kit';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';
import { rentalSdk } from './rental-sdk.js';

const { parseAnchorEvents } = createRequire(import.meta.url)('@sly-rentals/core/audit') as typeof import('@sly-rentals/core/audit');
const OPPONENT_HISTORY_LIMIT = 1_000;
const CONTRACT_HISTORY_LIMIT = 120;
const HISTORY_TIMEOUT_MS = 12_000;
const opponentCache = new Map<string, { expiresAt: number; signatures: Promise<Set<string>> }>();

function recentOpponentSignatures(rpc: ReturnType<typeof createSolanaRpc>, rpcUrl: string, opponent: string) {
  const key = `${rpcUrl}|${opponent}`;
  const cached = opponentCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.signatures;
  const signatures = rentalSdk().deriveBorrowerState(createNoopSigner(address(opponent)), NEXT_GEN_SRSLY_PROGRAM_ID)
    .then(borrower => rpc.getSignaturesForAddress(borrower, { commitment: 'finalized', limit: OPPONENT_HISTORY_LIMIT })
      .send({ abortSignal: AbortSignal.timeout(HISTORY_TIMEOUT_MS) }))
    .then(rows => new Set<string>(rows.filter(row => row.err === null).map(row => row.signature)));
  const entry = { expiresAt: Date.now() + 60_000, signatures };
  opponentCache.set(key, entry);
  void signatures.catch(() => { if (opponentCache.get(key) === entry) opponentCache.delete(key); });
  return signatures;
}

/** Match signature indexes first so unrelated contract activity needs no transaction reads. */
export async function hasRecentOpponentBid(rpcUrl: string, contractAddress: string, opponent: string): Promise<boolean> {
  const rpc = createSolanaRpc(rpcUrl);
  const abortSignal = AbortSignal.timeout(HISTORY_TIMEOUT_MS);
  const [opponentSignatures, contractSignatures] = await Promise.all([
    recentOpponentSignatures(rpc, rpcUrl, opponent),
    rpc.getSignaturesForAddress(address(contractAddress), { commitment: 'finalized', limit: CONTRACT_HISTORY_LIMIT }).send({ abortSignal }),
  ]);
  for (const { signature, err } of contractSignatures) {
    if (err !== null || !opponentSignatures.has(signature)) continue;
    const tx = await rpc.getTransaction(signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }).send({ abortSignal });
    if (tx?.meta?.err !== null || !tx.meta.logMessages) continue;
    const events = parseAnchorEvents(tx.meta.logMessages, NEXT_GEN_SRSLY_PROGRAM_ID, tx.slot, signature);
    if (events.some(event => event.type === 'ReservationPlaced' && event.contract === contractAddress && event.borrower === opponent)) return true;
  }
  return false;
}
