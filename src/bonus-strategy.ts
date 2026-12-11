import {
  address, createSolanaRpc, fetchEncodedAccounts, getSignatureFromTransaction, getTransactionDecoder,
  type Address, type Base64EncodedWireTransaction, type Instruction,
} from '@solana/kit';
import type { ContractSnapshot } from '@sly-rentals/core';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { bonusDemandContext, type BonusDemandContext } from './bonus-demand.js';
import { clearPendingBonusBid, readPendingBonusBid, savePendingBonusBid, isPendingBonusBid, type BonusRule } from './bonus-store.js';
import { loadAtlasBalance, recordPendingFunding, requiredAtlasFunding, withFundingLock } from './funding.js';
import { lcfsSchedule, prepareSenderTransaction, submitPreparedTransaction } from './lcfs.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID, type FleetContractSnapshot, type FleetWatchEntry } from './model.js';
import type { AtlasReservationPlan } from './reservation-plan.js';
import { loadRawContractSnapshot, mapContractSnapshot } from './protocol-snapshot.js';
import { resolvePlayerFaction, type PlayerFaction } from './profile-faction.js';
import { MAINNET_SAGE_PROGRAM, rentalSdk } from './rental-sdk.js';
import { recordBidIntent } from './rental-history.js';
import { withRpcDeadline } from './rpc-fetch-limiter.js';
import type { AppSettings } from './settings-store.js';
import { buildUnsignedAtlasReservation } from './unsigned-reservation.js';

export const BONUS_OVERBID_MIN_REMAINING_MS = 24 * 60 * 60 * 1_000;
const NO_RENTAL = '11111111111111111111111111111111';
const { fetchAllMaybeContractState, fetchAllMaybeRentalState, getFleetDecoder, RentalStatus } = createRequire(import.meta.url)(
  '@sly-rentals/core/codama',
) as typeof import('@sly-rentals/core/codama');
type BonusEntry = Pick<FleetWatchEntry, 'contractAddress' | 'enabled' | 'canSafelyOperate'>
  & Partial<Pick<FleetWatchEntry, 'lcfs' | 'requestedDurationSeconds' | 'maximumRentalRateAtlasPerDay' | 'maximumReservationBidAtlas'>>;

export function selectBonusEntries(rules: readonly BonusRule[], watchlist: readonly BonusEntry[]) {
  const watched = new Map(watchlist.map(entry => [entry.contractAddress, entry]));
  return rules.flatMap(rule => {
    if (!rule.fcfs) return [];
    const entry = watched.get(rule.contractAddress);
    if (entry) return entry.enabled && entry.canSafelyOperate ? [{ entry, rule }] : [];
    // Pre-market rules were inactive if their watchlist contract had been removed.
    return rule.market ? [{ entry: { contractAddress: rule.contractAddress, enabled: true, canSafelyOperate: true }, rule }] : [];
  });
}

type ReadyPlan = Extract<AtlasReservationPlan, { kind: 'ready' }> & { requiredAtlas: number; overbid: boolean; sendDeadlineMs: number };
type BonusPlan = ReadyPlan | { kind: 'blocked'; detail: string };

export function planBonusReservation(
  entry: BonusEntry, rule: BonusRule, snapshot: FleetContractSnapshot, ours: boolean, nowMs: number, lcfsLeadTimeSeconds = 5,
): BonusPlan {
  const blocked = (detail: string): BonusPlan => ({ kind: 'blocked', detail });
  if (!entry.enabled || !rule.fcfs) return blocked('FCFS paused');
  if (!entry.canSafelyOperate) return blocked('Fleet marked unsafe');
  if (!snapshot.reservationsAllowed) return blocked('Reservations closed');
  const endMs = snapshot.activeRentalEndsAtMs;
  if (endMs == null || endMs <= nowMs) return blocked('Waiting for the next rental cycle');
  if (ours) return blocked('Our bid is holding');
  const overbid = snapshot.reservationDefender !== null;
  const bonusDeadlineMs = overbid ? endMs - BONUS_OVERBID_MIN_REMAINING_MS : endMs - 1;
  const sendDeadlineMs = entry.lcfs ? Math.min(bonusDeadlineMs, lcfsSchedule(endMs, lcfsLeadTimeSeconds).prepareAtMs - 1) : bonusDeadlineMs;
  if (entry.lcfs && nowMs > sendDeadlineMs && nowMs <= bonusDeadlineMs) return blocked('Fleet Reservations is handling the closing window');
  if (nowMs > sendDeadlineMs) return blocked('Overbidding closed · under 24h left');
  const durationSeconds = entry.lcfs ? entry.requestedDurationSeconds : snapshot.minimumDurationSeconds;
  if (durationSeconds == null || !Number.isSafeInteger(durationSeconds) || durationSeconds <= 0
    || durationSeconds < snapshot.minimumDurationSeconds || durationSeconds > snapshot.maximumDurationSeconds) {
    return blocked(entry.lcfs ? 'Fleet Reservations duration is outside Allowed Days' : 'Minimum rental duration unavailable');
  }
  const rate = snapshot.rentalRateAtlasPerDay;
  const minimum = snapshot.currentMinimumBidAtlas ?? snapshot.minimumTakeoverBidAtlas;
  if (!Number.isFinite(rate) || rate <= 0 || minimum == null || !Number.isFinite(minimum) || minimum < 0) return blocked('Live bid quote unavailable');
  const maximumRentalRateAtlasPerDay = entry.lcfs ? entry.maximumRentalRateAtlasPerDay : rule.maximumBidAtlas;
  if (maximumRentalRateAtlasPerDay == null || (entry.lcfs && rate > maximumRentalRateAtlasPerDay)) return blocked('Rental rate exceeds Fleet Reservations Max rate/d');
  const maximumBidAtlas = entry.lcfs ? Math.min(rule.maximumBidAtlas, entry.maximumReservationBidAtlas ?? 0) : rule.maximumBidAtlas;
  const bidAtlas = Math.max(rate, minimum);
  if (bidAtlas > maximumBidAtlas) return blocked('Required premium exceeds Max bid');
  return {
    kind: 'ready',
    action: 'reserve',
    contractAddress: entry.contractAddress,
    bidAtlas,
    requestedDurationSeconds: durationSeconds,
    maximumBidAtlas,
    maximumRentalRateAtlasPerDay,
    activeRentalEndsAtMs: endMs,
    expiresAtMs: endMs,
    requiredAtlas: requiredAtlasFunding(rate, durationSeconds, bidAtlas),
    overbid,
    sendDeadlineMs,
  };
}

export async function readBonusFleet(contractAddress: string, rpcUrl: string) {
  const receivedAtMs = performance.now();
  const raw = await loadRawContractSnapshot(contractAddress, rpcUrl);
  if ((raw.activeRental && (raw.activeRental.data.contract !== contractAddress || raw.activeRental.data.status !== RentalStatus.Active))
    || (raw.queuedRental && (raw.queuedRental.data.contract !== contractAddress || raw.queuedRental.data.status !== RentalStatus.Queued))) {
    throw new Error('Rental accounts changed during the FCFS snapshot');
  }
  return { raw, snapshot: mapContractSnapshot(raw), receivedAtMs };
}

type BonusFleet = Awaited<ReturnType<typeof readBonusFleet>>;
export type BonusFaction = Exclude<PlayerFaction, 'UNALIGNED'>;
const FACTION_IDS = { MUD: 1, ONI: 2, USTUR: 3 } as const;
type RuntimeSettings = AppSettings & { hotWalletSecret: string; faction: BonusFaction };

export async function resolveBonusFaction(playerProfile: string, rpcUrl: string): Promise<BonusFaction> {
  const { faction } = await resolvePlayerFaction(playerProfile, rpcUrl);
  if (faction === 'UNALIGNED') throw new Error('Bonus Strategy requires an aligned Player Profile');
  return faction;
}

type ContractAccount = ContractSnapshot['contract'];
type Rpc = ReturnType<typeof createSolanaRpc>;
const BATCH_SIZE = 50;

async function readBonusSnapshots(
  rpc: Rpc, contracts: ContractAccount[], config: ContractSnapshot['config'], nowSeconds: number, receivedAtMs: number,
): Promise<Map<string, BonusFleet>> {
  const sdk = rentalSdk();
  const rentalAddresses = [...new Set(contracts.flatMap(({ data }) => [data.activeRental, data.queuedRental]))]
    .filter(rental => rental !== NO_RENTAL);
  const rentals = rentalAddresses.length
    ? await fetchAllMaybeRentalState(rpc, rentalAddresses, { commitment: 'finalized' }) : [];
  const byAddress = new Map(rentals.filter(account => account.exists).filter(account => account.programAddress === NEXT_GEN_SRSLY_PROGRAM_ID)
    .map(account => [account.address, account]));
  const fleets = new Map<string, BonusFleet>();
  for (const contract of contracts) {
    const { activeRental: active, queuedRental: queued } = contract.data;
    const activeRental = byAddress.get(active) ?? null;
    const queuedRental = byAddress.get(queued) ?? null;
    if ((active !== NO_RENTAL && (activeRental?.data.contract !== contract.address || activeRental.data.status !== RentalStatus.Active))
      || (queued !== NO_RENTAL && (queuedRental?.data.contract !== contract.address || queuedRental.data.status !== RentalStatus.Queued))) continue;
    const state = { config, contract, activeRental, queuedRental, nowSeconds };
    const raw = {
      ...state, minimumBid: sdk.computeMinimumBidFromSnapshot(state),
      effectiveRate: sdk.rateAfterStaleDecay(contract.data, config.data, nowSeconds),
    };
    fleets.set(contract.address, { raw, snapshot: mapContractSnapshot(raw), receivedAtMs });
  }
  return fleets;
}

/** Poll armed fleets in batches. A bid still requires an individual fresh read. */
export async function pollBonusFleets(contracts: string[], rpcUrl: string, faction: BonusFaction) {
  const rpc = createSolanaRpc(rpcUrl);
  const sdk = rentalSdk();
  const receivedAtMs = performance.now();
  const [config, nowSeconds] = await Promise.all([sdk.fetchConfig(rpcUrl), sdk.fetchChainNowSeconds(rpcUrl)]);
  const fleets = new Map<string, BonusFleet>();
  const outsideFaction = new Set<string>();
  for (let offset = 0; offset < contracts.length; offset += BATCH_SIZE) {
    const accounts = await fetchAllMaybeContractState(rpc, contracts.slice(offset, offset + BATCH_SIZE).map(address), { commitment: 'finalized' });
    const valid = accounts.filter(account => account.exists).filter(account => account.programAddress === NEXT_GEN_SRSLY_PROGRAM_ID);
    const metadata = await readBonusFleetMetadata(rpc, valid.map(({ data }) => data.fleet));
    const matched = valid.filter(contract => {
      const fleet = metadata.get(contract.data.fleet);
      if (fleet && fleet.faction !== FACTION_IDS[faction]) outsideFaction.add(contract.address);
      return fleet?.faction === FACTION_IDS[faction];
    });
    for (const [contract, fleet] of await readBonusSnapshots(rpc, matched, config, nowSeconds, receivedAtMs)) {
      fleet.snapshot.fleetName = metadata.get(fleet.raw.contract.data.fleet)?.name;
      fleets.set(contract, fleet);
    }
  }
  return { fleets, outsideFaction };
}

export interface BonusMarketFleet {
  contractAddress: string;
  fleetName: string;
  rate: number;
  minimumSeconds: number;
  endsAtMs: number;
  bidAtlas: number | null;
  position: 'ours' | 'other' | 'empty';
  demand: BonusDemandContext;
}

const FLEET_DISCRIMINATOR = createHash('sha256').update('account:Fleet').digest().subarray(0, 8);

async function readBonusFleetMetadata(rpc: Rpc, addresses: Address[]) {
  const metadata = new Map<Address, { name: string; faction: number }>();
  if (!addresses.length) return metadata;
  const fleets = await fetchEncodedAccounts(rpc, [...new Set(addresses)], { commitment: 'finalized' });
  for (const fleet of fleets) {
    if (!fleet.exists || fleet.programAddress !== MAINNET_SAGE_PROGRAM) continue;
    const bytes = Buffer.from(fleet.data);
    if (!bytes.subarray(0, 8).equals(FLEET_DISCRIMINATOR)) continue;
    try {
      const { fleetLabel, faction } = getFleetDecoder().decode(bytes.subarray(8));
      const name = Buffer.from(fleetLabel).toString('utf8').replace(/\0/g, '').trim() || fleet.address;
      metadata.set(fleet.address, { name, faction });
    } catch { /* An unreadable fleet cannot be verified for faction-specific FCFS. */ }
  }
  return metadata;
}

export async function discoverBonusMarket(rpcUrl: string, faction: BonusFaction, owner: Pick<AppSettings, 'playerProfile' | 'walletAddress'>): Promise<BonusMarketFleet[]> {
  const sdk = rentalSdk();
  const rpc = createSolanaRpc(rpcUrl);
  const receivedAtMs = performance.now();
  const [listed, config, nowSeconds] = await Promise.all([sdk.fetchAllContracts(rpcUrl), sdk.fetchConfig(rpcUrl), sdk.fetchChainNowSeconds(rpcUrl)]);
  if (!config.data.reservationsEnabled) return [];
  const contracts = listed.filter(({ data }) => !data.toClose && !data.reservationsDisabled && data.activeRental !== NO_RENTAL);
  const rows: BonusMarketFleet[] = [];
  const metadata = new Map<Address, { name: string; faction: number }>();
  const addresses = [...new Set(contracts.map(({ data }) => data.fleet))];
  for (let offset = 0; offset < addresses.length; offset += 100) {
    for (const [fleet, data] of await readBonusFleetMetadata(rpc, addresses.slice(offset, offset + 100))) metadata.set(fleet, data);
  }
  const matched = contracts.filter(({ data }) => metadata.get(data.fleet)?.faction === FACTION_IDS[faction]);
  for (let offset = 0; offset < matched.length; offset += BATCH_SIZE) {
    const batch = matched.slice(offset, offset + BATCH_SIZE);
    const snapshots = await readBonusSnapshots(rpc, batch, config, nowSeconds, receivedAtMs);
    for (const contract of batch) {
      const fleet = snapshots.get(contract.address);
      if (!fleet) continue;
      const { activeRentalEndsAtMs: endsAtMs, rentalRateAtlasPerDay: rate, currentMinimumBidAtlas: bidAtlas } = fleet.snapshot;
      if (endsAtMs == null || endsAtMs <= chainNow(fleet)) continue;
      rows.push({
        contractAddress: contract.address, fleetName: metadata.get(contract.data.fleet)?.name ?? contract.data.fleet,
        rate, minimumSeconds: Number(contract.data.durationMinSeconds), endsAtMs,
        bidAtlas: bidAtlas == null ? null : Math.max(rate, bidAtlas),
        position: bonusReservationPosition(fleet.raw, owner),
        demand: bonusDemandContext(fleet.raw),
      });
    }
  }
  return rows;
}

export function ourBonusDefender(raw: ContractSnapshot, settings: Pick<AppSettings, 'playerProfile' | 'walletAddress'>): boolean {
  const queued = raw.queuedRental?.data;
  return queued != null && (queued.borrowerProfile === settings.playerProfile || queued.borrower === settings.walletAddress);
}

export function bonusReservationPosition(raw: ContractSnapshot, owner: Pick<AppSettings, 'playerProfile' | 'walletAddress'>): BonusMarketFleet['position'] {
  if (!raw.queuedRental) return 'empty';
  return ourBonusDefender(raw, owner) ? 'ours' : 'other';
}

export function chainNow(fleet: BonusFleet): number {
  return fleet.raw.nowSeconds * 1_000 + (performance.now() - fleet.receivedAtMs);
}

type BonusAttemptResult = { status: 'waiting' | 'warning' | 'pending' | 'submitted'; detail: string };

export async function executeBonusBid(
  entry: BonusEntry, rule: BonusRule, fleet: BonusFleet, settings: RuntimeSettings,
  dataDirectory: string, historyFile: string, stillEnabled: () => Promise<boolean>,
): Promise<BonusAttemptResult> {
  const waiting = (detail: string): BonusAttemptResult => ({ status: 'waiting', detail });
  const warning = (detail: string): BonusAttemptResult => ({ status: 'warning', detail });
  const { walletAddress, playerProfile, rpcUrl } = settings;
  const senderSettings = { ...settings, ...settings.bonusSender };
  const contract = entry.contractAddress;
  const rpc = createSolanaRpc(rpcUrl);

  const pending = await readPendingBonusBid(dataDirectory, walletAddress, contract);
  if (pending) {
    if (await isPendingBonusBid(rpc, pending)) {
      return { status: 'pending', detail: 'Waiting for FCFS bid confirmation' };
    }
    await clearPendingBonusBid(dataDirectory, walletAddress, contract);
  }

  const initial = planBonusReservation(entry, rule, fleet.snapshot, ourBonusDefender(fleet.raw, settings), chainNow(fleet), settings.lcfsLeadTimeSeconds);
  if (initial.kind === 'blocked') return waiting(initial.detail);
  // The contest floor can rise while a transaction is signed and sent.
  const projected = initial.overbid
    ? Number(rentalSdk().computeMinimumBidFromSnapshot(fleet.raw, { nowSeconds: chainNow(fleet) / 1_000 + 5 }).atlas) / Number(fleet.raw.config.data.stardustToAtlas)
    : initial.bidAtlas;
  const bidAtlas = Number.isFinite(projected) && projected <= initial.maximumBidAtlas ? Math.max(initial.bidAtlas, projected) : initial.bidAtlas;
  const plan = { ...initial, bidAtlas };
  const built = await buildUnsignedAtlasReservation({ plan, walletAddress, challengerProfile: playerProfile, rpcUrl, snapshot: fleet.raw });
  if (!Array.isArray(built)) throw new Error('SDK did not return reservation instructions');
  const prepared = await prepareSenderTransaction(built as Instruction[], senderSettings, settings.hotWalletSecret);
  const required = requiredAtlasFunding(fleet.snapshot.rentalRateAtlasPerDay, plan.requestedDurationSeconds, bidAtlas);
  const simulation = await rpc.simulateTransaction(prepared.wire as Base64EncodedWireTransaction, {
    commitment: 'confirmed', encoding: 'base64', sigVerify: true,
  }).send();
  const fresh = await readBonusFleet(contract, rpcUrl);
  const fleetAddress = fresh.raw.contract.data.fleet;
  if (fleetAddress !== fleet.raw.contract.data.fleet) return waiting('Rental fleet changed · refreshing quote');
  const metadata = await readBonusFleetMetadata(rpc, [fleetAddress]);
  if (metadata.get(fleetAddress)?.faction !== FACTION_IDS[settings.faction]) {
    return warning('Fleet faction could not be verified for this profile');
  }
  const latest = planBonusReservation(entry, rule, fresh.snapshot, ourBonusDefender(fresh.raw, settings), chainNow(fresh), settings.lcfsLeadTimeSeconds);
  if (latest.kind === 'blocked') return waiting(latest.detail);
  if (fresh.snapshot.activeRentalIdentity !== fleet.snapshot.activeRentalIdentity
    || fresh.snapshot.reservationIdentity !== fleet.snapshot.reservationIdentity
    || fresh.raw.contract.data.rate !== fleet.raw.contract.data.rate
    || fresh.snapshot.rentalRateAtlasPerDay !== fleet.snapshot.rentalRateAtlasPerDay
    || latest.requestedDurationSeconds !== plan.requestedDurationSeconds
    || latest.bidAtlas > bidAtlas) return waiting('Rental or bid changed · refreshing quote');

  const checkedAtMs = performance.now();
  const stillValid = async () => await stillEnabled() && chainNow(fresh) <= latest.sendDeadlineMs
    && performance.now() - checkedAtMs <= 4_000;

  const submission = await withFundingLock(walletAddress, () => withRpcDeadline(AbortSignal.timeout(4_000), async () => {
    if (!await stillValid()) return waiting('FCFS rule, quote or bidding window changed');
    const available = await loadAtlasBalance(walletAddress, rpcUrl);
    if (available === null) return warning('ATLAS balance unavailable');
    if (available < required) return warning(`Insufficient ATLAS · need ${required.toLocaleString(undefined, { maximumFractionDigits: 2 })}`);
    if (simulation.value.err !== null) return warning(`Simulation failed · ${JSON.stringify(simulation.value.err)}`);
    if (!await stillValid()) return waiting('FCFS rule, quote or bidding window changed');

    const tx = getTransactionDecoder().decode(Buffer.from(prepared.wire, 'base64'));
    const bidSignature = getSignatureFromTransaction(tx);
    recordBidIntent(historyFile, playerProfile, { signature: bidSignature, contract, borrower: walletAddress, currency: 'Atlas', amount: bidAtlas, source: 'bonus' });
    await savePendingBonusBid(dataDirectory, walletAddress, contract, {
      signature: bidSignature, lastValidBlockHeight: prepared.lastValidBlockHeight.toString(),
    });
    if (!await stillValid()) {
      await clearPendingBonusBid(dataDirectory, walletAddress, contract);
      return waiting('FCFS rule, quote or bidding window changed');
    }

    recordPendingFunding(walletAddress, prepared.wire, required);
    // Funding is reserved before sending, so the wallet lock can be released while Sender responds.
    return { acknowledged: submitPreparedTransaction(prepared.wire, senderSettings).then(() => true, () => false) };
  }));
  if (!('acknowledged' in submission)) return submission;
  if (!await submission.acknowledged) {
    const sender = senderSettings.useHeliusSender ? 'Helius Sender' : 'Direct RPC';
    return { status: 'pending', detail: `${sender} did not acknowledge the bid · confirmation pending` };
  }
  return { status: 'submitted', detail: `FCFS bid submitted · ${bidAtlas.toLocaleString(undefined, { maximumFractionDigits: 2 })} ATLAS` };
}
