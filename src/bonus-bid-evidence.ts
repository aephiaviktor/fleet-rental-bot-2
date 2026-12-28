import { createRequire } from 'node:module';
import { createSolanaRpc } from '@solana/kit';
import type { ContractSnapshot } from '@sly-rentals/core';
import { readPendingBonusBid } from './bonus-store.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID, type FleetContractSnapshot, type FleetWatchEntry } from './model.js';
import { readMatchingBidIntents } from './rental-history.js';
import type { AppSettings } from './settings-store.js';

const { parseAnchorEvents } = createRequire(import.meta.url)('@sly-rentals/core/audit') as typeof import('@sly-rentals/core/audit');

export type BonusProof = { verified: true } | { verified: false; reason: string; retryable?: boolean };
const reject = (reason: string): BonusProof => ({ verified: false, reason });
const retry = (reason: string): BonusProof => ({ verified: false, reason, retryable: true });
const historyOptions = { commitment: 'confirmed', limit: 1_000 } as const;

/** Match the live queue to a finalized, locally recorded Bonus Strategy bid. */
export async function verifyBonusReservation(
  raw: ContractSnapshot, snapshot: Pick<FleetContractSnapshot, 'reservationBidAtlas' | 'minimumDurationSeconds'>,
  entry: Pick<FleetWatchEntry, 'lcfs' | 'contractAddress' | 'requestedDurationSeconds'>,
  settings: Pick<AppSettings, 'walletAddress' | 'playerProfile' | 'rpcUrl'>,
  dataDirectory: string, historyFile: string, legacyLcfsPrepareAtMs: number,
  stage: (name: string) => void = () => {},
): Promise<BonusProof> {
  const queued = raw.queuedRental;
  if (!queued || !entry.lcfs || queued.data.borrower !== settings.walletAddress
    || queued.data.borrowerProfile !== settings.playerProfile || snapshot.reservationBidAtlas == null) {
    return reject('Holding reservation does not match the Bonus wallet and profile');
  }
  const duration = Number(queued.data.endTime - queued.data.startTime);
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration >= entry.requestedDurationSeconds) {
    return reject('Holding reservation does not need a duration increase');
  }

  const { walletAddress, playerProfile, rpcUrl } = settings;
  stage(`local bid history`);
  const pending = await readPendingBonusBid(dataDirectory, walletAddress, entry.contractAddress);
  const intents = readMatchingBidIntents(historyFile, playerProfile, entry.contractAddress, walletAddress, snapshot.reservationBidAtlas);
  // Old Bonus bids requested the contract minimum. An untagged automated bid
  // from before LCFS preparation can be recovered after its pending file clears.
  const legacyBonus = duration === snapshot.minimumDurationSeconds
    && Number(queued.data.createdAt) * 1_000 < legacyLcfsPrepareAtMs;
  const candidates = new Set(intents.filter(intent => intent.source === 'bonus' || (!intent.source && legacyBonus))
    .map(intent => intent.signature));
  if (pending && !intents.some(intent => intent.signature === pending.signature && intent.source === 'lcfs')) candidates.add(pending.signature);
  if (!candidates.size) return reject('No matching local Bonus Strategy bid record');
  const rpc = createSolanaRpc(rpcUrl);
  stage(`reservation signatures`);
  const recent = await rpc.getSignaturesForAddress(queued.address, historyOptions).send();
  const index = recent.findIndex(item => item.err === null && candidates.has(item.signature));
  if (index < 0) return retry('Recorded Bonus bid not found in the reservation history');
  const receipt = recent[index];
  const newer = recent.slice(0, index).filter(item => item.err === null);

  // The queue is reused. Every later placement by this borrower must also touch
  // its SRSLY borrower state. Daily payments normally touch only the queue.
  // Require coverage back to the receipt before excluding unrelated signatures.
  // During a renewal the active borrower's state can also appear in every
  // settlement. The borrower wallet itself is required on every ReserveRental.
  const borrowerIndex = raw.activeRental?.data.borrower === walletAddress
    ? queued.data.borrower : queued.data.borrowerState;
  const borrowerOptions = { ...historyOptions, minContextSlot: newer[0]?.slot };
  stage(`finalized receipt and borrower history`);
  const [tx, borrowerHistory] = await Promise.all([
    rpc.getTransaction(receipt.signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }).send(),
    newer.length ? rpc.getSignaturesForAddress(borrowerIndex, borrowerOptions).send() : null,
  ]);
  if (tx?.meta?.err !== null || !tx.meta.logMessages || tx.meta.logMessages.includes('Log truncated')) {
    return retry('Finalized Bonus bid receipt unavailable or incomplete');
  }
  stage(`receipt decoding`);
  const event = parseAnchorEvents(tx.meta.logMessages, NEXT_GEN_SRSLY_PROGRAM_ID, tx.slot, receipt.signature)
    .reverse().find(e => e.type === 'ReservationPlaced' && e.contract === entry.contractAddress && e.rentalState === queued.address);
  if (event?.type !== 'ReservationPlaced' || event.borrower !== walletAddress || event.bidAtlas !== queued.data.bidAtlas
    || event.bidPoints !== queued.data.bidPoints || event.escrow !== queued.data.escrow) {
    return reject('Recorded Bonus bid differs from the current reservation');
  }
  if (borrowerHistory) {
    // Keep only queue activity, even when the wallet has thousands of unrelated transactions.
    const relevant = new Set(newer.map(item => item.signature));
    relevant.add(receipt.signature);
    const shared = new Set<string>();
    const cursors = new Set<string>();
    let page = borrowerHistory;
    while (true) {
      for (const item of page) {
        if (item.err === null && relevant.has(item.signature)) shared.add(item.signature);
      }
      if (shared.has(receipt.signature)) break;
      const last = page.at(-1);
      // A single slot can span pages. Only stop after passing the receipt slot.
      if (!last || page.length < historyOptions.limit || last.slot < receipt.slot || cursors.has(last.signature)) {
        return retry('Borrower history does not cover the recorded Bonus bid');
      }
      cursors.add(last.signature);
      stage(`borrower history page ${cursors.size + 1}`);
      page = await rpc.getSignaturesForAddress(borrowerIndex, {
        ...borrowerOptions, before: last.signature,
      }).send();
    }
    for (const item of newer) {
      if (!shared.has(item.signature)) continue;
      stage(`newer transaction`);
      const change = await rpc.getTransaction(item.signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }).send();
      if (change?.meta?.err !== null || !change.meta.logMessages || change.meta.logMessages.includes('Log truncated')) {
        return retry('Cannot verify a newer reservation transaction');
      }
      const events = parseAnchorEvents(change.meta.logMessages, NEXT_GEN_SRSLY_PROGRAM_ID, change.slot, item.signature);
      if (events.some(e => e.type === 'ReservationPlaced' && e.contract === entry.contractAddress && e.rentalState === queued.address)) {
        return reject('A newer reservation replaced the recorded Bonus bid');
      }
      // Only a positively identified settlement can be ignored on both accounts.
      if (!events.some(e => e.type === 'RentalSettled' && e.contract === entry.contractAddress)) {
        return reject('Unrecognized activity after the recorded Bonus bid');
      }
    }
  }
  return { verified: true };
}
