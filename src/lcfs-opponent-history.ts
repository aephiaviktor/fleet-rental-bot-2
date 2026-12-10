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

/** Use the active rental index because automatic promotion may omit the incoming borrower's state. */
export async function findRecentWarmUpRenter(rpcUrl: string, contractAddress: string, wallets: readonly string[]): Promise<string | null> {
  if (!wallets.length) return null;
  const rpc = createSolanaRpc(rpcUrl);
  const abortSignal = AbortSignal.timeout(HISTORY_TIMEOUT_MS);
  const activeRental = await rentalSdk().deriveActiveRental(address(contractAddress), NEXT_GEN_SRSLY_PROGRAM_ID);
  const signatures = await rpc.getSignaturesForAddress(activeRental, { commitment: 'finalized', limit: CONTRACT_HISTORY_LIMIT }).send({ abortSignal });
  const warmUpWallets = new Set(wallets);
  const candidates = signatures.filter(row => row.err === null);
  for (let i = 0; i < candidates.length; i += 4) {
    const matches = await Promise.all(candidates.slice(i, i + 4).map(async ({ signature }) => {
      const tx = await rpc.getTransaction(signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }).send({ abortSignal });
      if (tx?.meta?.err !== null || !tx.meta.logMessages) return null;
      const events = parseAnchorEvents(tx.meta.logMessages, NEXT_GEN_SRSLY_PROGRAM_ID, tx.slot, signature);
      const rental = events.reverse().find(event => (event.type === 'RentalAccepted' || event.type === 'RentalClosed')
        && event.contract === contractAddress && event.rentalState === activeRental && warmUpWallets.has(event.borrower));
      return rental && 'borrower' in rental ? rental.borrower : null;
    }));
    const renter = matches.find(match => match !== null);
    if (renter) return renter;
  }
  return null;
}
