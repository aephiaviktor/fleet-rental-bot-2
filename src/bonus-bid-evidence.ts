import { createRequire } from 'node:module';
import { createSolanaRpc } from '@solana/kit';
import type { ContractSnapshot } from '@sly-rentals/core';
import { readPendingBonusBid } from './bonus-store.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID, type FleetContractSnapshot, type FleetWatchEntry } from './model.js';
import { readMatchingBidIntents } from './rental-history.js';
import type { AppSettings } from './settings-store.js';

const { parseAnchorEvents } = createRequire(import.meta.url)('@sly-rentals/core/audit') as typeof import('@sly-rentals/core/audit');

/** Match the live queue to a finalized, locally recorded Bonus Strategy bid. */
export async function isShortBonusReservation(
  raw: ContractSnapshot, snapshot: Pick<FleetContractSnapshot, 'reservationBidAtlas' | 'minimumDurationSeconds'>,
  entry: Pick<FleetWatchEntry, 'lcfs' | 'contractAddress' | 'requestedDurationSeconds'>,
  settings: Pick<AppSettings, 'walletAddress' | 'playerProfile' | 'rpcUrl'>,
  dataDirectory: string, historyFile: string, legacyLcfsPrepareAtMs: number,
): Promise<boolean> {
  const queued = raw.queuedRental;
  if (!queued || !entry.lcfs || queued.data.borrower !== settings.walletAddress
    || queued.data.borrowerProfile !== settings.playerProfile || snapshot.reservationBidAtlas == null) return false;
  const duration = Number(queued.data.endTime - queued.data.startTime);
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration >= entry.requestedDurationSeconds) return false;

  const { walletAddress, playerProfile, rpcUrl } = settings;
  const pending = await readPendingBonusBid(dataDirectory, walletAddress, entry.contractAddress);
  const intents = readMatchingBidIntents(historyFile, playerProfile, entry.contractAddress, walletAddress, snapshot.reservationBidAtlas);
  // Old Bonus bids requested the contract minimum. An untagged automated bid
  // from before LCFS preparation can be recovered after its pending file clears.
  const legacyBonus = duration === snapshot.minimumDurationSeconds
    && Number(queued.data.createdAt) * 1_000 < legacyLcfsPrepareAtMs;
  const candidates = new Set(intents.filter(intent => intent.source === 'bonus' || (!intent.source && legacyBonus))
    .map(intent => intent.signature));
  if (pending && !intents.some(intent => intent.signature === pending.signature && intent.source === 'lcfs')) candidates.add(pending.signature);
  if (!candidates.size) return false;
  const rpc = createSolanaRpc(rpcUrl);
  // The queue address is reused across rental cycles. An older Bonus receipt
  // with the same amounts is insufficient if a newer bid replaced it.
  const recent = await rpc.getSignaturesForAddress(queued.address, { commitment: 'confirmed', limit: 8 }).send();
  for (const { signature: sig, err } of recent) {
    if (err !== null) continue;
    const tx = await rpc.getTransaction(sig, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }).send();
    if (tx?.meta?.err !== null || !tx.meta.logMessages || tx.meta.logMessages.includes('Log truncated')) return false;
    const event = parseAnchorEvents(tx.meta.logMessages, NEXT_GEN_SRSLY_PROGRAM_ID, tx.slot, sig).reverse().find(event =>
      event.type === 'ReservationPlaced' && event.contract === entry.contractAddress && event.rentalState === queued.address);
    if (event?.type !== 'ReservationPlaced') continue;
    return candidates.has(sig) && event.borrower === walletAddress && event.bidAtlas === queued.data.bidAtlas
      && event.bidPoints === queued.data.bidPoints && event.escrow === queued.data.escrow;
  }
  return false;
}
