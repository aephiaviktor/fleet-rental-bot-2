import { createRequire } from 'node:module';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';
import type { BonusProof } from './bonus-bid-evidence.js';
import type { ContractSnapshot } from '@sly-rentals/core';
import { NEXT_GEN_SRSLY_PROGRAM_ID, type FleetContractSnapshot, type FleetWatchEntry, type WalletOwnership, type WalletPosition } from './model.js';
import { CLOCK_SYSVAR, createClosingSnapshotReader, deriveWalletPosition, loadRawContractSnapshot, mapContractSnapshot, type ClosingSnapshot } from './protocol-snapshot.js';
import { planAtlasReservation, type AtlasReservationPlan } from './reservation-plan.js';
import type { AppSettings } from './settings-store.js';
import { resolveWalletOwnership } from './player-profile.js';
import { buildUnsignedAtlasReservation, prepareAtlasReservationBuilder, type UnsignedReservationInput } from './unsigned-reservation.js';
import { rentalSdk } from './rental-sdk.js';
import { availableAtlasFromSnapshot, loadAtlasBalance, requiredAtlasFunding, withFundingLock, recordPendingFunding } from './funding.js';
import { findRecentWarmUpRenter, hasRecentOpponentBid } from './lcfs-opponent-history.js';
import { withRpcDeadline } from './rpc-fetch-limiter.js';

const { RentalStatus } = createRequire(import.meta.url)('@sly-rentals/core/codama') as typeof import('@sly-rentals/core/codama');
const HELIUS_SENDER_ENDPOINT = 'https://beta.helius-rpc.com/fast';
const HELIUS_TIP_ACCOUNT = '4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const LAMPORTS_PER_SOL = 1_000_000_000;
const PREPARE_MARGIN_SECONDS = 25;
const REFRESH_MARGIN_SECONDS = 5;
const FINAL_CHECK_MARGIN_SECONDS = 2;
const YAJQ_WALLET = 'YAJqXkPnL1RhudMERrUZ23ekVt891dL41GaYxcyZ5Bm';
const FINAL_STATE_READ_LEAD_MS = 500;
const MAX_REACTIVE_SNAPSHOT_AGE_MS = 150;
const PAIR_REFERENCE_LEAD_MS = 5_000;
const PAIR_CHECK_LEAD_MS = 2_000;
const PAIR_SEND_LEAD_MS = 1_000;
const YAJQ_ESTIMATED_MULTIPLIER = 1.11;
const YAJQ_ESTIMATED_CUSHION_ATLAS = 100;
const YAJQ_COUNTER_BID_FLOOR_MULTIPLIER = 1.25;

export interface LcfsSchedule {
  prepareAtMs: number;
  refreshAtMs: number;
  finalCheckAtMs: number;
  sendAtMs: number;
}

export type LcfsEligibility =
  | ({ kind: 'ready'; executeAtMs: number; plan: Extract<LcfsReservationPlan, { kind: 'ready' }> } & LcfsSchedule)
  | { kind: 'blocked'; reason: string };

export type LcfsAttemptResult =
  | { kind: 'submitted'; signature: string; attemptKey: string }
  | { kind: 'blocked'; reason: string };

type ReadyAtlasReservationPlan = Extract<AtlasReservationPlan, { kind: 'ready' }>;
export type LcfsReservationPlan =
  | Extract<AtlasReservationPlan, { kind: 'blocked' }>
  | (ReadyAtlasReservationPlan & { watchOnly?: boolean; replacesBonusReservation?: string });

interface PreparedLcfsCandidate {
  tipSol: number;
  maxWire?: string;
  fingerprint: string;
  wireTransaction: string;
  bidAtlas: number;
  defender: string | null;
  replacesBonusReservation?: string;
}

type PairLane = 'closing-defender' | 'closing-opponent';
type LcfsSubmissionLane = 'primary' | 'reactive' | 'warm' | PairLane;
type ReadyInspection = { raw: ClosingSnapshot; mapped: FleetContractSnapshot; plan: Extract<LcfsReservationPlan, { kind: 'ready' }> };

export interface WarmTransactionInput {
  warmUpAddress: string;
  bidAtlas: number;
  inspected: { raw: ContractSnapshot; mapped: FleetContractSnapshot; plan: Extract<LcfsReservationPlan, { kind: 'ready' }> };
  settings: AppSettings;
  hotWalletSecret: string;
}

export interface LcfsDependencies {
  bonusMaximumBidAtlas?: number;
  verifyShortBonusReservation?: (raw: ContractSnapshot, mapped: FleetContractSnapshot) => Promise<BonusProof>;
  canReplaceBonusReservation?: () => Promise<boolean>;
  hasPendingBonusBid?: () => Promise<boolean>;
  simulateBonusReplacement?: (wireTransaction: string) => Promise<boolean>;
  hasRecentOpponentBid?: typeof hasRecentOpponentBid;
  findRecentWarmUpRenter?: typeof findRecentWarmUpRenter;
  loadBalance?: typeof loadAtlasBalance;
  recordPendingFunding?: typeof recordPendingFunding;
  fetchBundle?: (contractAddress: string, rpcUrl: string) => Promise<{ raw: ClosingSnapshot; mapped: FleetContractSnapshot }>;
  resolveOwnedWallets?: (settings: AppSettings, rpcUrl: string) => Promise<WalletOwnership | string[]>;
  build?: (input: UnsignedReservationInput) => Promise<unknown>;
  prepareTransaction?: (instructions: Instruction[], settings: AppSettings, hotWalletSecret: string) => Promise<string>;
  recordIntent?: (wireTransaction:string, amount:number) => Promise<void>;
  submitPrepared?: (wireTransaction: string) => Promise<string>;
  now?: () => number;
  waitUntil?: (targetMs: number) => Promise<void>;
  validateAccess?: (force?: boolean) => Promise<unknown>;
  getSolanaUnixTime?: (rpcUrl: string) => Promise<number>;
  prepareWarmTransaction?: (input: WarmTransactionInput) => Promise<string>;
  monitorAfterPrimary?: boolean;
  monitorIntervalMs?: number;
  onTiming?: (event: { phase: string; localMs: number; solanaUnixSeconds?: number; offsetMs: number; targetMs?: number }) => Promise<void> | void;
  onSubmission?: (event: { lane: LcfsSubmissionLane; status: 'submitted' | 'failed' | 'skipped'; localMs?: number; chainMs?: number; remainingMs?: number; submitDurationMs?: number; fundingCheckMs?: number; finalStateCheckMs?: number; signature?: string; defender: string | null; bidAtlas: number; detail?: string }) => Promise<void> | void;
}

export function lcfsAttemptKey(entryId: string, activeRentalEndsAtMs: number): string {
  return `${entryId}:${activeRentalEndsAtMs}`;
}

export function lcfsSchedule(activeRentalEndsAtMs: number, configuredLeadTimeSeconds: number): LcfsSchedule {
  const sendLeadSeconds = Math.max(5, configuredLeadTimeSeconds);
  return {
    prepareAtMs: activeRentalEndsAtMs - Math.max(30, sendLeadSeconds + PREPARE_MARGIN_SECONDS) * 1_000,
    refreshAtMs: activeRentalEndsAtMs - Math.max(10, sendLeadSeconds + REFRESH_MARGIN_SECONDS) * 1_000,
    finalCheckAtMs: activeRentalEndsAtMs - (sendLeadSeconds + FINAL_CHECK_MARGIN_SECONDS) * 1_000,
    sendAtMs: activeRentalEndsAtMs - sendLeadSeconds * 1_000,
  };
}

function roundedAtlas(value: number): number {
  return Number(value.toFixed(8));
}

export function calculateSolanaClockOffsetMs(localNowMs: number, solanaUnixSeconds: number): number {
  return solanaUnixSeconds * 1_000 - Math.floor(localNowMs / 1_000) * 1_000;
}

export function calculateWarmUpBid(primaryBidAtlas: number, maximumBidAtlas: number):
  | { kind: 'ready'; bidAtlas: number }
  | { kind: 'blocked'; reason: string } {
  const bidAtlas = Math.ceil(Number((primaryBidAtlas * 1.35).toFixed(8)));
  return bidAtlas <= maximumBidAtlas
    ? { kind: 'ready', bidAtlas }
    : { kind: 'blocked', reason: `Warm-up bid ${bidAtlas} exceeds maximum ${maximumBidAtlas}` };
}

function roundedUpToWholeAtlas(value: number): number {
  return Math.ceil(roundedAtlas(value));
}

export function calculateYajqCounterBid(referenceBidAtlas: number, liveMinimumAtlas: number): number {
  const predictedYajqBid = roundedUpToWholeAtlas(referenceBidAtlas * YAJQ_ESTIMATED_MULTIPLIER) + YAJQ_ESTIMATED_CUSHION_ATLAS;
  return roundedUpToWholeAtlas(Math.max(predictedYajqBid * 1.10, referenceBidAtlas * YAJQ_COUNTER_BID_FLOOR_MULTIPLIER, liveMinimumAtlas));
}

export function planLcfsReservation(
  entry: FleetWatchEntry,
  snapshot: FleetContractSnapshot,
  position: WalletPosition,
  nowMs = Date.now(),
  bonusReplacement?: { identity: string; maximumBidAtlas: number },
): LcfsReservationPlan {
  const base = planAtlasReservation(entry, snapshot, position, nowMs);
  if (base.kind === 'blocked' || snapshot.reservationBidAtlas == null) return base;

  const replacement = position.status === 'defending' && bonusReplacement?.identity === snapshot.reservationIdentity
    ? bonusReplacement : undefined;
  if (position.status === 'defending' && !replacement) {
    return { ...base, watchOnly: true };
  }

  const currentBid = snapshot.reservationBidAtlas;
  const bidAtlas = roundedUpToWholeAtlas(Math.max(base.bidAtlas, snapshot.projectedExpiryTakeoverBidAtlas ?? 0, roundedAtlas(currentBid * 1.1)));
  const maximumBidAtlas = Math.min(entry.maximumReservationBidAtlas, replacement?.maximumBidAtlas ?? Infinity);
  if (bidAtlas > maximumBidAtlas) {
    if (replacement) return { ...base, watchOnly: true };
    return {
      kind: 'blocked',
      reason: 'bid-limit',
      detail: `Rounded 110% ATLAS bid ${bidAtlas} exceeds maximum ${entry.maximumReservationBidAtlas}`,
    };
  }
  return replacement ? { ...base, bidAtlas, maximumBidAtlas, replacesBonusReservation: replacement.identity } : { ...base, bidAtlas };
}

export function evaluateLcfsEligibility(
  entry: FleetWatchEntry,
  snapshot: FleetContractSnapshot,
  position: WalletPosition,
  leadTimeSeconds: number,
  nowMs = Date.now(),
): LcfsEligibility {
  if (!entry.lcfs) return { kind: 'blocked', reason: 'LCFS is not enabled for this fleet' };
  const plan = planLcfsReservation(entry, snapshot, position, nowMs);
  if (plan.kind === 'blocked') return { kind: 'blocked', reason: plan.detail };
  const schedule = lcfsSchedule(plan.activeRentalEndsAtMs, leadTimeSeconds);
  return { kind: 'ready', executeAtMs: schedule.sendAtMs, plan, ...schedule };
}

export function lcfsSenderSettings(settings: AppSettings, remainingMs: number): AppSettings {
  return settings.adaptiveSenderMax && remainingMs < 2_000
    ? { ...settings, heliusSenderTipSol: settings.senderMaxTipSol }
    : settings;
}

// Both signatures share the same instructions and cached blockhash. Only the chosen wire is sent.
async function signCandidate(settings: AppSettings, sign: (fees: AppSettings) => Promise<string>) {
  const maxFees = lcfsSenderSettings(settings, 0);
  const [wireTransaction, maxWire] = await Promise.all([
    sign(settings),
    maxFees.heliusSenderTipSol !== settings.heliusSenderTipSol ? sign(maxFees) : undefined,
  ]);
  return { wireTransaction, maxWire, tipSol: settings.heliusSenderTipSol };
}

function candidateFingerprint(snapshot: FleetContractSnapshot, plan: Extract<LcfsReservationPlan, { kind: 'ready' }>): string {
  return JSON.stringify([
    snapshot.activeRentalEndsAtMs,
    snapshot.reservationsAllowed,
    snapshot.rentalRateAtlasPerDay,
    snapshot.reservationDefender,
    snapshot.reservationBidAtlas,
    snapshot.minimumTakeoverBidAtlas,
    plan.action,
    plan.bidAtlas,
    plan.requestedDurationSeconds,
    plan.replacesBonusReservation,
  ]);
}

function loadBundle(contractAddress: string, rpcUrl: string): Promise<{ raw: ContractSnapshot; mapped: FleetContractSnapshot }> {
  return loadRawContractSnapshot(contractAddress, rpcUrl).then((raw) => ({ raw, mapped: mapContractSnapshot(raw) }));
}

async function inspectFreshState(
  entry: FleetWatchEntry,
  settings: AppSettings,
  expectedActiveRentalEndsAtMs: number,
  nowMs: number,
  fetchBundle: NonNullable<LcfsDependencies['fetchBundle']>,
  resolveOwnedWallets: NonNullable<LcfsDependencies['resolveOwnedWallets']>,
  planReservation: (raw: ContractSnapshot, mapped: FleetContractSnapshot, position: WalletPosition, nowMs: number) => Promise<LcfsReservationPlan>,
): Promise<ReadyInspection | Extract<LcfsAttemptResult, { kind: 'blocked' }>> {
  const { raw, mapped } = await fetchBundle(entry.contractAddress, settings.rpcUrl);
  if (mapped.activeRentalEndsAtMs !== expectedActiveRentalEndsAtMs) {
    return { kind: 'blocked', reason: 'Active rental changed after this LCFS attempt was scheduled' };
  }
  const observedNowMs = Number.isFinite(raw.nowSeconds) ? Math.max(nowMs, raw.nowSeconds * 1_000) : nowMs;
  const plan = await planReservation(raw, mapped, deriveWalletPosition(mapped, await resolveOwnedWallets(settings, settings.rpcUrl)), observedNowMs);
  if (plan.kind === 'blocked') return { kind: 'blocked', reason: plan.detail };
  return { raw, mapped, plan };
}

async function buildCandidate(
  inspected: ReadyInspection,
  settings: AppSettings,
  hotWalletSecret: string,
  dependencies: LcfsDependencies,
): Promise<PreparedLcfsCandidate> {
  const built = await (dependencies.build ?? buildUnsignedAtlasReservation)({
    plan: inspected.plan,
    walletAddress: settings.walletAddress,
    challengerProfile: settings.playerProfile,
    rpcUrl: settings.rpcUrl,
    snapshot: inspected.raw,
  });
  if (!Array.isArray(built)) throw new Error('SDK did not return an instruction array');
  const prepare = dependencies.prepareTransaction ?? prepareLcfsTransaction;
  const signed = await signCandidate(settings, fees => prepare(built as Instruction[], fees, hotWalletSecret));
  return { ...signed, fingerprint: candidateFingerprint(inspected.mapped, inspected.plan), bidAtlas: inspected.plan.bidAtlas,
    defender: inspected.mapped.reservationDefender, replacesBonusReservation: inspected.plan.replacesBonusReservation };
}

async function readSolanaUnixTime(rpcUrl: string): Promise<number> {
  const response = await createSolanaRpc(rpcUrl).getAccountInfo(address(CLOCK_SYSVAR), { encoding: 'base64', commitment: 'processed' }).send();
  if (!response.value) throw new Error('Solana Clock sysvar is unavailable');
  const bytes = Buffer.from(response.value.data[0], 'base64');
  if (bytes.length < 40) throw new Error('Solana Clock sysvar is malformed');
  return Number(bytes.readBigInt64LE(32));
}

async function prepareWarmCandidate(
  warmUpAddress: string,
  bidAtlas: number,
  inspected: WarmTransactionInput['inspected'],
  settings: AppSettings,
  hotWalletSecret: string,
  dependencies: LcfsDependencies,
): Promise<PreparedLcfsCandidate> {
  const prepare = dependencies.prepareWarmTransaction;
  if (prepare) {
    const signed = await signCandidate(settings, fees =>
      prepare({ warmUpAddress, bidAtlas, inspected, settings: fees, hotWalletSecret }));
    return { ...signed, fingerprint: `warm:${warmUpAddress}:${bidAtlas}`, bidAtlas, defender: warmUpAddress };
  }
  if (inspected.mapped.reservationDefender !== warmUpAddress) throw new Error('Warm defender changed');
  return buildCandidate({ ...inspected, plan: { ...inspected.plan, bidAtlas } }, settings, hotWalletSecret, dependencies);
}

export async function executeLcfsAttempt(
  entry: FleetWatchEntry,
  settings: AppSettings,
  hotWalletSecret: string,
  nowMs?: number,
  dependencies: LcfsDependencies = {},
  expectedActiveRentalEndsAtMs?: number,
): Promise<LcfsAttemptResult> {
  if (!entry.lcfs) return { kind: 'blocked', reason: 'LCFS is not enabled for this fleet' };
  if (!settings.useHeliusSender) return { kind: 'blocked', reason: 'Helius Sender is disabled' };
  if (!hotWalletSecret.trim()) return { kind: 'blocked', reason: 'No signing wallet is stored' };
  if (!settings.playerProfile) return { kind: 'blocked', reason: 'Player Profile is required' };
  if (expectedActiveRentalEndsAtMs === undefined) return { kind: 'blocked', reason: 'Expected active rental end is required' };

  const rentalEndsAtMs = expectedActiveRentalEndsAtMs;
  const now = dependencies.now ?? (nowMs === undefined ? Date.now : () => nowMs);
  const waitUntil = dependencies.waitUntil ?? (async (targetMs: number) => {
    const delayMs = targetMs - Date.now();
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  });
  const schedule = lcfsSchedule(rentalEndsAtMs, settings.lcfsLeadTimeSeconds);
  const yajqReferenceAtMs = rentalEndsAtMs - PAIR_REFERENCE_LEAD_MS;
  let yajqReferenceBid: number | null | undefined;
  const validateAccess = dependencies.validateAccess ?? (async () => undefined);
  let generation: string | undefined;
  let readClosingSnapshot: Awaited<ReturnType<typeof createClosingSnapshotReader>> | undefined;
  const loadAttemptBundle = dependencies.fetchBundle ?? (async (contract: string, rpcUrl: string) => {
    if (readClosingSnapshot) {
      const raw = await readClosingSnapshot();
      return { raw, mapped: mapContractSnapshot(raw) };
    }
    const initial = await loadBundle(contract, rpcUrl);
    readClosingSnapshot = await createClosingSnapshotReader(initial.raw, rpcUrl, settings.walletAddress);
    return initial;
  });
  const fetchBundle: NonNullable<LcfsDependencies['fetchBundle']> = async (contract, rpcUrl) => {
    const bundle = await loadAttemptBundle(contract, rpcUrl);
    const identity = bundle.mapped.activeRentalIdentity;
    if (generation !== undefined && identity !== generation) throw new Error('Active rental generation changed');
    generation ??= identity;
    return bundle;
  };
  const resolveOwnedWallets = dependencies.resolveOwnedWallets ?? resolveWalletOwnership;
  const shouldMeasureClock = Boolean(dependencies.getSolanaUnixTime) || dependencies.now === undefined;
  const getSolanaUnixTime = dependencies.getSolanaUnixTime ?? readSolanaUnixTime;
  let clockOffsetMs = 0;
  const alignClock = async (phase: string, targetMs?: number) => {
    const requestStartedAtMs = now();
    let localMs = requestStartedAtMs;
    if (shouldMeasureClock) {
      try {
        const solanaUnixSeconds = await getSolanaUnixTime(settings.rpcUrl);
        localMs = (requestStartedAtMs + now()) / 2;
        clockOffsetMs = calculateSolanaClockOffsetMs(localMs, solanaUnixSeconds);
        await dependencies.onTiming?.({ phase, localMs, solanaUnixSeconds, offsetMs: clockOffsetMs, targetMs });
        return;
      } catch {
        clockOffsetMs = 0;
      }
    }
    await dependencies.onTiming?.({ phase, localMs, offsetMs: clockOffsetMs, targetMs });
  };
  const chainNow = () => now() + clockOffsetMs;
  const bonusMaximum = dependencies.bonusMaximumBidAtlas;
  // Early retries are complete by preparation. Never repeat history RPC on each closing tick.
  let checkedIdentity: string | null | undefined;
  let closingProof: BonusProof | undefined;
  let replacementReason: string | undefined;
  let replacementSubmitted = false;
  const planReservation = async (raw: ContractSnapshot, mapped: FleetContractSnapshot, position: WalletPosition, atMs: number) => {
    const identity = mapped.reservationIdentity;
    replacementReason = undefined;
    if (identity !== checkedIdentity) {
      checkedIdentity = identity;
      closingProof = undefined;
    }
    if (!replacementSubmitted && position.status === 'defending' && identity && bonusMaximum != null
      && dependencies.verifyShortBonusReservation) {
      const proof = closingProof ??= await dependencies.verifyShortBonusReservation(raw, mapped).catch((): BonusProof => ({
        verified: false, reason: 'Bonus reservation verification timed out or failed',
      }));
      if (proof.verified) {
        const plan = planLcfsReservation(entry, mapped, position, atMs, { identity, maximumBidAtlas: bonusMaximum });
        if (plan.kind === 'ready' && plan.watchOnly) replacementReason = 'Bonus replacement exceeds the applicable bid cap';
        return plan;
      }
      replacementReason = proof.reason;
    }
    return planLcfsReservation(entry, mapped, position, atMs);
  };
  const inspect = () => inspectFreshState(entry, settings, rentalEndsAtMs, chainNow(), fetchBundle, resolveOwnedWallets, planReservation);
  const waitForPhase = async (phase: string, targetMs: number) => {
    await alignClock(phase, targetMs);
    const localTargetMs = targetMs - clockOffsetMs;
    if (now() < localTargetMs) await waitUntil(localTargetMs);
  };

  const candidateState: { value: PreparedLcfsCandidate | null } = { value: null };
  let reservationBuilder: Promise<typeof buildUnsignedAtlasReservation> | undefined;
  let transactionPreparer: { at: number; ready: ReturnType<typeof createSenderTransactionPreparer> } | undefined;
  const warmTransactionPreparer = () => {
    if (!transactionPreparer || now() - transactionPreparer.at > 35_000) {
      transactionPreparer = { at: now(), ready: createSenderTransactionPreparer(settings, hotWalletSecret) };
    }
    return transactionPreparer.ready;
  };
  const attemptDeps: LcfsDependencies = {
    ...dependencies, fetchBundle,
    build: dependencies.build ?? (async input => {
      if ('replacesBonusReservation' in input.plan && input.plan.replacesBonusReservation) return buildUnsignedAtlasReservation(input);
      return (await (reservationBuilder ?? buildUnsignedAtlasReservation))(input);
    }),
    prepareTransaction: dependencies.prepareTransaction ?? (async (instructions, fees) => (await (await warmTransactionPreparer())(instructions, fees)).wire),
  };
  let closingOpponent: string | null = null;
  let closingOpponentLookup: Promise<string | null> | undefined;
  const findClosingOpponent = async ({ raw, mapped }: ReadyInspection): Promise<string | null> => {
    const ownership = await resolveOwnedWallets(settings, settings.rpcUrl);
    const owned = Array.isArray(ownership) ? ownership : ownership.addresses;
    const isOpponent = (wallet: string) => wallet !== settings.walletAddress && !owned.includes(wallet);
    const configured = settings.warmUpAddresses.filter(isOpponent);
    const renter = raw.activeRental?.data.borrower;
    if (isOpponent(YAJQ_WALLET) && (mapped.reservationDefender === YAJQ_WALLET || renter === YAJQ_WALLET)) return YAJQ_WALLET;
    if (renter && configured.includes(renter)) return renter;
    closingOpponentLookup ??= (async () => {
      const recentRenterLookup = (!dependencies.fetchBundle || dependencies.findRecentWarmUpRenter) && configured.length
        ? (dependencies.findRecentWarmUpRenter ?? findRecentWarmUpRenter)(settings.rpcUrl, entry.contractAddress, configured).catch(() => null)
        : Promise.resolve(null);
      const yajqLookup = isOpponent(YAJQ_WALLET) && (!dependencies.fetchBundle || dependencies.hasRecentOpponentBid)
        ? (dependencies.hasRecentOpponentBid ?? hasRecentOpponentBid)(settings.rpcUrl, entry.contractAddress, YAJQ_WALLET).catch(() => false)
        : Promise.resolve(false);
      const [recentRenter, yajq] = await Promise.all([recentRenterLookup, yajqLookup]);
      if (recentRenter && configured.includes(recentRenter)) return recentRenter;
      return yajq ? YAJQ_WALLET : null;
    })();
    return closingOpponentLookup;
  };
  const warmPreparation = async (inspection: ReadyInspection) => {
    const opponent = inspection.plan.replacesBonusReservation ? Promise.resolve(null)
      : closingOpponent ? Promise.resolve(closingOpponent) : findClosingOpponent(inspection);
    if (!dependencies.build && !dependencies.fetchBundle && !inspection.plan.replacesBonusReservation) {
      reservationBuilder ??= prepareAtlasReservationBuilder({
        plan: inspection.plan, snapshot: inspection.raw, walletAddress: settings.walletAddress,
        challengerProfile: settings.playerProfile, rpcUrl: settings.rpcUrl,
      }).catch(() => buildUnsignedAtlasReservation);
      await Promise.all([reservationBuilder, warmTransactionPreparer()]);
    }
    closingOpponent = await opponent;
    return closingOpponent !== null;
  };
  const prepareCandidate = async (inspection: ReadyInspection) => {
    const fees = lcfsSenderSettings(settings, rentalEndsAtMs - chainNow());
    if (candidateState.value?.fingerprint === candidateFingerprint(inspection.mapped, inspection.plan)
      && candidateState.value.tipSol === fees.heliusSenderTipSol) return candidateState.value;
    try { return await buildCandidate(inspection, fees, hotWalletSecret, attemptDeps); }
    catch (error) {
      if (!inspection.plan.replacesBonusReservation) throw error;
      await dependencies.onSubmission?.({ lane: 'primary', status: 'failed', defender: inspection.mapped.reservationDefender,
        bidAtlas: inspection.plan.bidAtlas, detail: `Bonus reservation replacement preparation failed: ${error instanceof Error ? error.message : String(error)}` });
      return null;
    }
  };
  const refreshCandidate = async (forceAccessCheck: boolean): Promise<Extract<LcfsAttemptResult, { kind: 'blocked' }> | null> => {
    await validateAccess(forceAccessCheck);
    const inspected = await inspect();
    if ('kind' in inspected) return inspected;
    candidateState.value = await warmPreparation(inspected) || inspected.plan.watchOnly ? null : await prepareCandidate(inspected);
    return null;
  };

  const submissions: Array<{ lane: LcfsSubmissionLane; signature: string; defender: string | null; bidAtlas: number }> = [];
  const hasTime = () => chainNow() < rentalEndsAtMs;

  async function executeClosingPair(opponent: string, end: number): Promise<LcfsAttemptResult> {
    const sendAtMs = end - PAIR_SEND_LEAD_MS;
    const ownership = await resolveOwnedWallets(settings, settings.rpcUrl);
    const ownedAddresses = Array.isArray(ownership) ? ownership : ownership.addresses;
    if (ownedAddresses.includes(opponent)) return { kind: 'blocked', reason: 'Closing opponent belongs to our player profile' };
    const opponentAddress = address(opponent);
    const sdk = rentalSdk();
    const [opponentState, queuedAddress] = await Promise.all([
      sdk.deriveBorrowerState(opponentAddress, NEXT_GEN_SRSLY_PROGRAM_ID),
      sdk.deriveQueuedRental(address(entry.contractAddress), NEXT_GEN_SRSLY_PROGRAM_ID),
    ]);
    const prepared = new Map<string, PreparedLcfsCandidate>();
    type ClosingBid = { candidate: PreparedLcfsCandidate; lane: PairLane; required: number };

    async function preparePair(inspection: ReadyInspection, referenceBidAtlas: number): Promise<ClosingBid[]> {
      const { mapped, raw, plan } = inspection;
      if (plan.replacesBonusReservation) return [];
      const currentDefender = mapped.reservationDefender;
      const currentBid = mapped.reservationBidAtlas ?? 0;
      const liveMinimum = Math.max(plan.bidAtlas, mapped.projectedExpiryTakeoverBidAtlas ?? 0);
      const currentTarget = currentDefender === null ? roundedUpToWholeAtlas(liveMinimum)
        : roundedUpToWholeAtlas(Math.max(liveMinimum, Math.max(currentBid, referenceBidAtlas) * 1.12));
      const alternateTarget = calculateYajqCounterBid(Math.max(referenceBidAtlas, currentDefender === opponent ? 0 : currentBid),
        currentDefender === opponent ? liveMinimum : 0);
      const queued = raw.queuedRental;
      const opponentTemplate = queued ?? raw.activeRental;
      const targets: Array<{ defender: string | null; lane: PairLane; bidAtlas: number; duration: number }> = [];
      if (currentDefender !== opponent && (bonusMaximum == null || currentDefender !== settings.walletAddress)
        && (!plan.watchOnly || currentDefender === settings.walletAddress)) {
        const duration = plan.watchOnly && queued ? Number(queued.data.endTime - queued.data.startTime) : plan.requestedDurationSeconds;
        targets.push({ defender: currentDefender, lane: 'closing-defender', bidAtlas: currentTarget, duration });
      }
      if ((currentDefender === opponent && !plan.watchOnly) || (opponentTemplate && currentDefender !== opponent)) {
        const bidAtlas = currentDefender === opponent
          ? Math.max(...[currentTarget, alternateTarget].filter(bid => bid <= entry.maximumReservationBidAtlas))
          : alternateTarget;
        targets.push({ defender: opponent, lane: 'closing-opponent', bidAtlas, duration: plan.requestedDurationSeconds });
      }

      const results = await Promise.all(targets.map(async ({ defender, lane, bidAtlas, duration }) => {
        if (!Number.isFinite(bidAtlas) || bidAtlas > entry.maximumReservationBidAtlas || !Number.isSafeInteger(duration)
          || duration < mapped.minimumDurationSeconds || duration > mapped.maximumDurationSeconds) return null;
        // The conditional transaction supplies the defender accounts that would exist after the opponent bids.
        const snapshot = defender === opponent && defender !== currentDefender && opponentTemplate
          ? { ...raw, contract: raw.contract && { ...raw.contract, data: { ...raw.contract.data, queuedRental: queuedAddress } },
            queuedRental: { ...opponentTemplate, address: queuedAddress,
              data: { ...opponentTemplate.data, status: RentalStatus.Queued, borrower: opponentAddress, borrowerState: opponentState } } }
          : raw;
        const fingerprint = JSON.stringify([defender, bidAtlas, duration, mapped.rentalRateAtlasPerDay,
          snapshot.contract?.data.fleet, snapshot.contract?.data.gameId, snapshot.config?.data.atlasMint,
          snapshot.queuedRental?.data.borrowerState]);
        try {
          let candidate = prepared.get(fingerprint);
          if (!candidate) {
            candidate = await buildCandidate({
              raw: snapshot, mapped: { ...mapped, reservationDefender: defender },
              plan: { ...plan, action: defender === settings.walletAddress ? 'rebid' : 'reserve', bidAtlas, requestedDurationSeconds: duration },
            }, lcfsSenderSettings(settings, end - sendAtMs), hotWalletSecret, attemptDeps);
            prepared.set(fingerprint, candidate);
          }
          return { candidate, lane, required: requiredAtlasFunding(mapped.rentalRateAtlasPerDay, duration, bidAtlas) };
        } catch (error) {
          await dependencies.onSubmission?.({ lane, status: 'failed', defender, bidAtlas,
            detail: `Closing bid preparation failed: ${error instanceof Error ? error.message : String(error)}` });
          return null;
        }
      }));
      return results.filter((result): result is ClosingBid => result !== null);
    }

    await validateAccess(true);
    await waitForPhase('closing-reference', yajqReferenceAtMs);
    const reference = await inspect();
    if ('kind' in reference) return reference;
    const replaceHeldBonus = async (inspection: ReadyInspection): Promise<LcfsAttemptResult | null> => {
      if (!inspection.plan.replacesBonusReservation) return null;
      const candidate = await prepareCandidate(inspection);
      const signature = candidate && await submitCandidate(candidate, 'primary', true, schedule.sendAtMs);
      return signature ? { kind: 'submitted', signature, attemptKey: lcfsAttemptKey(entry.id, end) } : null;
    };
    const replacement = await replaceHeldBonus(reference);
    if (replacement) return replacement;
    const referenceBidAtlas = reference.mapped.reservationBidAtlas ?? reference.plan.bidAtlas;
    await preparePair(reference, referenceBidAtlas);

    await waitForPhase('closing-check', end - PAIR_CHECK_LEAD_MS);
    const fresh = await inspect();
    if ('kind' in fresh) return fresh;
    if (fresh.raw.funding && reference.raw.funding && fresh.raw.funding.slot < reference.raw.funding.slot) {
      return { kind: 'blocked', reason: 'T-2 closing state is older than the T-5 reference' };
    }
    const lateReplacement = await replaceHeldBonus(fresh);
    if (lateReplacement) return lateReplacement;
    const closingBids = await preparePair(fresh, referenceBidAtlas);
    if (!closingBids.length) return { kind: 'blocked', reason: replacementReason ?? 'No eligible closing bid fits Max Bid and the reservation terms' };

    return withFundingLock(settings.walletAddress, async () => {
      if (await dependencies.hasPendingBonusBid?.()) return { kind: 'blocked', reason: 'Bonus Strategy bid confirmation pending' };
      let available = dependencies.loadBalance ? await dependencies.loadBalance(settings.walletAddress, settings.rpcUrl)
        : fresh.raw.funding ? availableAtlasFromSnapshot(settings.walletAddress, fresh.raw.funding) : null;
      if (available === null) return { kind: 'blocked', reason: 'Funding unknown for the closing bid pair' };
      const funded: ClosingBid[] = [];
      for (const bid of closingBids) {
        if (bid.required > available) continue;
        funded.push(bid);
        available -= bid.required;
      }
      if (!funded.length) return { kind: 'blocked', reason: 'Insufficient ATLAS for a closing bid' };
      for (const { candidate } of funded) await dependencies.recordIntent?.(candidate.wireTransaction, candidate.bidAtlas);
      if (chainNow() < sendAtMs) await waitUntil(sendAtMs - clockOffsetMs);

      const results = await Promise.all(funded.map(async ({ candidate, lane, required }) => {
        if (chainNow() >= end) return null;
        try {
          (dependencies.recordPendingFunding ?? recordPendingFunding)(settings.walletAddress, candidate.wireTransaction, required);
          const localMs = now();
          const chainMs = chainNow();
          const signature = await (dependencies.submitPrepared ? dependencies.submitPrepared(candidate.wireTransaction)
            : submitPreparedToHelius(candidate.wireTransaction, { ...settings, heliusSenderTipSol: candidate.tipSol }, AbortSignal.timeout(Math.max(1, end - chainMs))));
          await dependencies.onSubmission?.({ lane, status: 'submitted', signature, defender: candidate.defender, bidAtlas: candidate.bidAtlas,
            localMs, chainMs, remainingMs: end - chainMs, submitDurationMs: now() - localMs });
          return signature;
        } catch (error) {
          await dependencies.onSubmission?.({ lane, status: 'failed', defender: candidate.defender, bidAtlas: candidate.bidAtlas,
            detail: error instanceof Error ? error.message : String(error) });
          return null;
        }
      }));
      const signature = results.find(Boolean);
      return signature ? { kind: 'submitted', signature, attemptKey: lcfsAttemptKey(entry.id, end) }
        : { kind: 'blocked', reason: 'No closing bid was submitted before expiry' };
    });
  }

  await waitForPhase('prepare', schedule.prepareAtMs);
  if (!dependencies.loadBalance && !dependencies.fetchBundle) {
    void withFundingLock(settings.walletAddress, () => withRpcDeadline(AbortSignal.timeout(2_500),
      () => loadAtlasBalance(settings.walletAddress, settings.rpcUrl))).catch(() => undefined);
  }
  let blocked = await refreshCandidate(false);
  if (blocked) return blocked;
  if (closingOpponent) return executeClosingPair(closingOpponent, rentalEndsAtMs);
  await waitForPhase('refresh', schedule.refreshAtMs);
  blocked = await refreshCandidate(true);
  if (blocked) return blocked;
  if (closingOpponent) return executeClosingPair(closingOpponent, rentalEndsAtMs);
  await waitForPhase('final-check', schedule.finalCheckAtMs);
  blocked = await refreshCandidate(false);
  if (blocked) return blocked;
  if (closingOpponent) return executeClosingPair(closingOpponent, rentalEndsAtMs);
  const sendAtMs = schedule.sendAtMs;
  // Start the final RPC and funding work before the send target if prepared.
  if (candidateState.value) await alignClock('send', sendAtMs);
  else await waitForPhase('send', sendAtMs);
  if (chainNow() >= rentalEndsAtMs) return { kind: 'blocked', reason: 'Active rental ended while the LCFS transaction was being prepared' };

  await validateAccess(false);
  const sendInspection = await inspect();
  if ('kind' in sendInspection) return sendInspection;
  if (sendInspection.mapped.reservationDefender === YAJQ_WALLET && settings.walletAddress !== YAJQ_WALLET) {
    return executeClosingPair(YAJQ_WALLET, rentalEndsAtMs);
  }
  if (!candidateState.value && chainNow() >= yajqReferenceAtMs) yajqReferenceBid = sendInspection.mapped.reservationBidAtlas;
  candidateState.value = sendInspection.plan.watchOnly ? null : await prepareCandidate(sendInspection);
  if (chainNow() >= rentalEndsAtMs) return { kind: 'blocked', reason: 'Active rental ended during the final LCFS state check' };

  async function reportSkip(candidate: PreparedLcfsCandidate, lane: LcfsSubmissionLane, detail: string) {
    await dependencies.onSubmission?.({ lane, status: 'skipped', defender: candidate.defender, bidAtlas: candidate.bidAtlas,
      localMs: now(), chainMs: chainNow(), remainingMs: rentalEndsAtMs - chainNow(), detail });
    return null;
  }

  async function submitCandidate(candidate: PreparedLcfsCandidate, lane: LcfsSubmissionLane, tolerateFailure: boolean,
    earliestSendAtMs?: number, observation?: { inspection: ReadyInspection; atMs: number }) {
    return withFundingLock(settings.walletAddress, async () => {
    try {
      if (!hasTime()) return reportSkip(candidate, lane, 'Rental deadline passed before submission checks');
      if (await dependencies.hasPendingBonusBid?.()) return reportSkip(candidate, lane, 'Bonus Strategy bid confirmation pending');
      if (candidate.replacesBonusReservation) {
        if (replacementSubmitted) {
          return reportSkip(candidate, lane, 'Bonus reservation replacement already attempted or settings changed');
        }
      }
      const simulateReplacement = async (wire: string) => {
        if (dependencies.simulateBonusReplacement) return dependencies.simulateBonusReplacement(wire);
        return (await withRpcDeadline(AbortSignal.timeout(Math.max(1, Math.min(2_000, rentalEndsAtMs - chainNow()))),
          () => createSolanaRpc(settings.rpcUrl).simulateTransaction(wire as Base64EncodedWireTransaction, {
            commitment: 'processed', encoding: 'base64', sigVerify: true,
          }).send())).value.err === null;
      };
      if (candidate.replacesBonusReservation && !await simulateReplacement(candidate.wireTransaction)) {
        return reportSkip(candidate, lane, 'Bonus reservation replacement simulation rejected the bid');
      }
      // Funding is read before the final state check, so balance RPC latency
      // never leaves an unchecked defender/active rental behind it.
      const fundingStartedAt = now();
      const separateBalance = dependencies.loadBalance ? await dependencies.loadBalance(settings.walletAddress, settings.rpcUrl) : undefined;
      const fundingCheckMs = now() - fundingStartedAt;
      if (earliestSendAtMs !== undefined) {
        const finalReadAtMs = earliestSendAtMs - FINAL_STATE_READ_LEAD_MS;
        if (chainNow() < finalReadAtMs) await waitUntil(finalReadAtMs - clockOffsetMs);
      }
      if (!hasTime()) return reportSkip(candidate, lane, 'Rental deadline passed during funding check');
      const stateCheckStartedAt = now();
      // The observed bid and balance came from the same bank. Reuse that read
      // for an immediate counter, but refresh if preparation or lock waits took longer.
      const fresh = observation?.inspection.raw.funding && !dependencies.loadBalance
        && now() - observation.atMs <= MAX_REACTIVE_SNAPSHOT_AGE_MS
        ? observation.inspection
        : await inspect();
      const finalStateCheckMs = now() - stateCheckStartedAt;
      if ('kind' in fresh) return reportSkip(candidate, lane, fresh.reason);
      if (yajqReferenceBid === undefined && earliestSendAtMs === yajqReferenceAtMs) {
        yajqReferenceBid = fresh.mapped.reservationBidAtlas;
      }
      const available = separateBalance !== undefined ? separateBalance
        : fresh.raw.funding ? availableAtlasFromSnapshot(settings.walletAddress, fresh.raw.funding) : null;
      if (fresh.plan.watchOnly) return reportSkip(candidate, lane, 'Our wallet already holds the reservation');
      if (fresh.plan.replacesBonusReservation !== candidate.replacesBonusReservation) return reportSkip(candidate, lane, 'Bonus reservation changed; rebuild required');
      if (fresh.mapped.reservationDefender !== candidate.defender) return reportSkip(candidate, lane, 'Defender changed during preparation; rebuild required');
      if (candidate.bidAtlas < fresh.plan.bidAtlas) return reportSkip(candidate, lane, 'Required bid increased during preparation; rebuild required');
      if (candidate.bidAtlas > fresh.plan.maximumBidAtlas) return reportSkip(candidate, lane, 'Maximum bid exceeded');
      const required = requiredAtlasFunding(fresh.mapped.rentalRateAtlasPerDay, fresh.plan.requestedDurationSeconds, candidate.bidAtlas);
      if (available == null) return reportSkip(candidate, lane, 'Funding unknown: ATLAS balance could not be checked');
      if (available < required) return reportSkip(candidate, lane, `Insufficient ATLAS: need ${required}, available ${available}`);
      if (!hasTime()) return reportSkip(candidate, lane, 'Rental deadline passed during final checks');
      // A wait, simulation or intent write can cross T-2. Recheck before dispatch.
      const needsMax = () => candidate.maxWire !== undefined
        && lcfsSenderSettings(settings, rentalEndsAtMs - chainNow()).heliusSenderTipSol !== candidate.tipSol;
      do {
        if (candidate.maxWire && needsMax()) {
          candidate = { ...candidate, wireTransaction: candidate.maxWire, maxWire: undefined, tipSol: settings.senderMaxTipSol };
          if (candidate.replacesBonusReservation && !await simulateReplacement(candidate.wireTransaction)) {
            return reportSkip(candidate, lane, 'Bonus reservation replacement simulation rejected the bid');
          }
        }
        await dependencies.recordIntent?.(candidate.wireTransaction, candidate.bidAtlas);
        if (earliestSendAtMs !== undefined && chainNow() < earliestSendAtMs) {
          await waitUntil(earliestSendAtMs - clockOffsetMs);
        }
        if (candidate.replacesBonusReservation && dependencies.canReplaceBonusReservation && !await dependencies.canReplaceBonusReservation()) {
          return reportSkip(candidate, lane, 'Bonus reservation replacement settings changed');
        }
        if (!hasTime()) return reportSkip(candidate, lane, 'Rental deadline passed while recording intent');
      } while (needsMax());
      if (candidate.replacesBonusReservation) replacementSubmitted = true;
      (dependencies.recordPendingFunding ?? recordPendingFunding)(settings.walletAddress, candidate.wireTransaction, required);
      const startedAt = now();
      const sentChainMs = chainNow();
      const signature = await (dependencies.submitPrepared
        ? dependencies.submitPrepared(candidate.wireTransaction)
        : submitPreparedToHelius(candidate.wireTransaction, { ...settings, heliusSenderTipSol: candidate.tipSol },
          AbortSignal.timeout(Math.max(1, rentalEndsAtMs - sentChainMs))));
      submissions.push({ lane, signature, defender: candidate.defender, bidAtlas: candidate.bidAtlas });
      await dependencies.onSubmission?.({ lane, status: 'submitted', signature, defender: candidate.defender, bidAtlas: candidate.bidAtlas,
        localMs: startedAt, chainMs: sentChainMs, remainingMs: rentalEndsAtMs - sentChainMs,
        fundingCheckMs, finalStateCheckMs, submitDurationMs: now() - startedAt });
      return signature;
    } catch (error) {
      await dependencies.onSubmission?.({ lane, status: 'failed', defender: candidate.defender, bidAtlas: candidate.bidAtlas,
        localMs: now(), chainMs: chainNow(), remainingMs: rentalEndsAtMs - chainNow(), detail: error instanceof Error ? error.message : String(error) });
      if (!tolerateFailure) throw error;
      return null;
    }
    });
  }

  let primarySignature: string | null = null;
  if (candidateState.value) primarySignature = await submitCandidate(candidateState.value, 'primary', Boolean(candidateState.value.replacesBonusReservation), sendAtMs);
  const monitorClosingWindow = dependencies.monitorAfterPrimary ?? dependencies.now === undefined;
  if (!monitorClosingWindow) {
    if (!primarySignature) return { kind: 'blocked', reason: candidateState.value ? 'Final LCFS checks prevented submission' : 'self-defender at send time: no challenger appeared' };
    return { kind: 'submitted', signature: primarySignature, attemptKey: lcfsAttemptKey(entry.id, rentalEndsAtMs) };
  }

  const warmAtMs = rentalEndsAtMs - 2_000;
  const warmBaseSource = candidateState.value?.bidAtlas ?? sendInspection.mapped.reservationBidAtlas;
  const warmBase = warmBaseSource == null ? null : calculateWarmUpBid(warmBaseSource, entry.maximumReservationBidAtlas);
  const warmSet = new Set(settings.warmUpAddresses);
  const owned = await resolveOwnedWallets(settings, settings.rpcUrl);
  // Remember only successfully submitted *state + bid* combinations. Failed
  // sends may retry after a fresh observation; changed bids are separate states.
  const sentStates = new Set<string>();
  if (primarySignature && candidateState.value) sentStates.add(candidateState.value.fingerprint);
  let warmCandidate: PreparedLcfsCandidate | null = null;
  const pollMs = Math.max(100, dependencies.monitorIntervalMs ?? Math.ceil(1_000 / settings.rpcRequestsPerSecond));
  let nextPollMs = chainNow() + pollMs;
  while (hasTime()) {
    if (chainNow() < nextPollMs) await waitUntil(Math.min(rentalEndsAtMs, nextPollMs) - clockOffsetMs);
    if (!hasTime()) break;
    nextPollMs = chainNow() + pollMs;
    let observed: Awaited<ReturnType<typeof fetchBundle>>;
    try { observed = await fetchBundle(entry.contractAddress, settings.rpcUrl); }
    catch { continue; } // A later fresh read may recover; do not use stale state.
    const observedAtMs = now();
    if (!hasTime() || observed.mapped.activeRentalEndsAtMs !== rentalEndsAtMs
      || (generation !== undefined && observed.mapped.activeRentalIdentity !== generation)) break;
    if (yajqReferenceBid === undefined && chainNow() >= yajqReferenceAtMs) yajqReferenceBid = observed.mapped.reservationBidAtlas;
    const observedNowMs = Number.isFinite(observed.raw.nowSeconds) ? Math.max(chainNow(), observed.raw.nowSeconds * 1_000) : chainNow();
    const observedPlan = await planReservation(observed.raw, observed.mapped, deriveWalletPosition(observed.mapped, owned), observedNowMs);
    if (observedPlan.kind === 'blocked' || observedPlan.watchOnly) { warmCandidate = null; continue; }
    const inspected = { ...observed, plan: observedPlan };
    const defender = inspected.mapped.reservationDefender;
    const fingerprint = candidateFingerprint(inspected.mapped, inspected.plan);
    if (sentStates.has(fingerprint)) continue;
    const fees = lcfsSenderSettings(settings, rentalEndsAtMs - chainNow());
    const defensiveOpponent = defender === YAJQ_WALLET;
    const isWarm = defender !== null && !defensiveOpponent && warmSet.has(defender) && warmBase?.kind === 'ready';
    let candidate: PreparedLcfsCandidate;
    let lane: 'reactive' | 'warm' = isWarm ? 'warm' : 'reactive';
    try {
    if (isWarm) {
      const bidAtlas = Math.max(warmBase.bidAtlas, inspected.plan.bidAtlas);
      if (bidAtlas > entry.maximumReservationBidAtlas) continue;
      const warmFingerprint = `${fingerprint}:${bidAtlas}`;
      if (!warmCandidate || warmCandidate.fingerprint !== warmFingerprint) {
        warmCandidate = await prepareWarmCandidate(defender, bidAtlas, inspected, fees, hotWalletSecret, attemptDeps);
        warmCandidate.fingerprint = warmFingerprint;
      }
      if (chainNow() < warmAtMs) continue;
      candidate = warmCandidate;
      lane = 'warm';
    } else {
      warmCandidate = null;
      const bidAtlas = defensiveOpponent && yajqReferenceBid != null
        ? calculateYajqCounterBid(yajqReferenceBid, inspected.plan.bidAtlas)
        : inspected.plan.bidAtlas;
      if (bidAtlas > entry.maximumReservationBidAtlas) continue;
      candidate = await buildCandidate({ ...inspected, plan: { ...inspected.plan, bidAtlas } }, fees, hotWalletSecret, attemptDeps);
    }
    } catch (error) {
      warmCandidate = null;
      await dependencies.onSubmission?.({ lane, status: 'failed', defender, bidAtlas: inspected.plan.bidAtlas,
        localMs: now(), chainMs: chainNow(), remainingMs: rentalEndsAtMs - chainNow(),
        detail: `Counter preparation failed: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (!hasTime()) { await reportSkip(candidate, lane, 'Rental deadline passed during counter preparation'); break; }
    const signature = await submitCandidate(candidate, lane, true, undefined, { inspection: inspected, atMs: observedAtMs });
    if (signature) sentStates.add(fingerprint);
  }

  const firstSignature = primarySignature ?? submissions[0]?.signature;
  if (!firstSignature) return { kind: 'blocked', reason: replacementReason ?? 'No LCFS transaction was submitted before the rental ended' };
  return { kind: 'submitted', signature: firstSignature, attemptKey: lcfsAttemptKey(entry.id, rentalEndsAtMs) };
}
function decodeBase58(value: string): Uint8Array {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) throw new Error('Hot wallet secret is not valid base58');
    number = number * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number > 0n) { bytes.push(Number(number % 256n)); number /= 256n; }
  bytes.reverse();
  let zeroes = 0;
  while (zeroes < value.length && value[zeroes] === '1') zeroes += 1;
  return Uint8Array.from([...new Array(zeroes).fill(0), ...bytes]);
}

function decodeSecret(secret: string): Uint8Array {
  const trimmed = secret.trim();
  if (!trimmed) throw new Error('Hot wallet secret is empty');
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed) || parsed.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
      throw new Error('Hot wallet secret JSON value must be an array of bytes');
    }
    return Uint8Array.from(parsed);
  }
  const hex = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]+$/.test(hex)) {
    if (hex.length % 2 !== 0) throw new Error('Hot wallet secret hex value must have an even length');
    return Uint8Array.from(Buffer.from(hex, 'hex'));
  }
  return decodeBase58(trimmed);
}

function u64InstructionData(discriminator: number, value: bigint, discriminatorBytes: 1 | 4): Uint8Array {
  const data = Buffer.alloc(discriminatorBytes + 8);
  discriminatorBytes === 1 ? data.writeUInt8(discriminator) : data.writeUInt32LE(discriminator);
  data.writeBigUInt64LE(value, discriminatorBytes);
  return data;
}

export function normalizeInstructionSigners(instructions: Instruction[], signer: TransactionSigner): Instruction[] {
  return instructions.map((instruction) => ({
    ...instruction,
    accounts: instruction.accounts?.map((account) => account.address === signer.address && 'signer' in account
      ? { ...account, signer }
      : account),
  }));
}

export function lcfsTipLamports(settings: Pick<AppSettings, 'heliusSenderTipSol'>): bigint {
  return BigInt(Math.max(1, Math.round(settings.heliusSenderTipSol * LAMPORTS_PER_SOL)));
}

export function lcfsFeeInstructions(settings: AppSettings, wallet: Address): Instruction[] {
  const computeBudget: Instruction = {
    programAddress: address(COMPUTE_BUDGET_PROGRAM),
    data: u64InstructionData(3, BigInt(settings.transactionPriorityFeeMicroLamports), 1),
  };
  if (!settings.useHeliusSender) return [computeBudget];
  const tipLamports = lcfsTipLamports(settings);
  const tip: Instruction = {
    programAddress: address(SYSTEM_PROGRAM),
    accounts: [
      { address: wallet, role: AccountRole.WRITABLE_SIGNER },
      { address: address(HELIUS_TIP_ACCOUNT), role: AccountRole.WRITABLE },
    ],
    data: u64InstructionData(2, tipLamports, 4),
  };
  return [computeBudget, tip];
}

async function prepareLcfsTransaction(
  instructions: Instruction[],
  settings: AppSettings,
  hotWalletSecret: string,
): Promise<string> {
  return (await prepareSenderTransaction(instructions, settings, hotWalletSecret)).wire;
}

export async function prepareSenderTransaction(
  instructions: Instruction[],
  settings: AppSettings,
  hotWalletSecret: string,
): Promise<{ wire: string; lastValidBlockHeight: bigint }> {
  return (await createSenderTransactionPreparer(settings, hotWalletSecret))(instructions);
}

export async function createSenderTransactionPreparer(settings: AppSettings, hotWalletSecret: string) {
  if (settings.useHeliusSender) heliusSenderUrl(settings);
  const secret = decodeSecret(hotWalletSecret);
  try {
    if (secret.length !== 64) throw new Error('Hot wallet secret must contain exactly 64 bytes');
    const rpc = createSolanaRpc(settings.rpcUrl);
    const [signer, { value: lifetime }] = await Promise.all([
      createKeyPairSignerFromBytes(secret), rpc.getLatestBlockhash({ commitment: 'confirmed' }).send(),
    ]);
    if (settings.walletAddress && signer.address !== settings.walletAddress) throw new Error('Signing wallet does not match configured wallet');
    const emptyMessage = createTransactionMessage({ version: 0 });
    const feePayerMessage = setTransactionMessageFeePayerSigner(signer, emptyMessage);
    const lifetimeMessage = setTransactionMessageLifetimeUsingBlockhash({
      blockhash: blockhash(lifetime.blockhash), lastValidBlockHeight: lifetime.lastValidBlockHeight,
    }, feePayerMessage);
    return async (instructions: Instruction[], fees = settings) => {
      const normalizedInstructions = normalizeInstructionSigners(instructions, signer);
      const withInstructions = appendTransactionMessageInstructions([...lcfsFeeInstructions(fees, signer.address), ...normalizedInstructions], lifetimeMessage);
      return {
        wire: getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(withInstructions)),
        lastValidBlockHeight: lifetime.lastValidBlockHeight,
      };
    };
  } finally {
    secret.fill(0);
  }
}

type SenderConfig = Pick<AppSettings, 'rpcUrl' | 'heliusApiKey' | 'heliusSenderTipSol'>;

function heliusSenderUrl(settings: SenderConfig): URL {
  const rpc = new URL(settings.rpcUrl);
  const heliusRpc = rpc.protocol === 'https:' && rpc.hostname.endsWith('.helius-rpc.com');
  const key = (heliusRpc && rpc.searchParams.get('api-key')?.trim()) || settings.heliusApiKey?.trim();
  if (!key) throw new Error('Helius Sender requires a Helius project API key in Settings');
  const url = new URL(HELIUS_SENDER_ENDPOINT);
  url.searchParams.set('api-key', key);
  if (lcfsTipLamports(settings) < 1_000_000n) url.searchParams.set('swqos_only', 'true');
  return url;
}

export type SenderStatus = 'authorized' | 'missing' | 'unauthorized' | 'unavailable';
let notifyUnauthorized: (() => void) | undefined;

export function onSenderUnauthorized(listener?: () => void) {
  notifyUnauthorized = listener;
}

// Check the same gateway and credentials as submission without signing or sending a transaction.
export async function checkSenderAccess(settings: SenderConfig): Promise<SenderStatus> {
  let url: URL;
  try { url = heliusSenderUrl(settings); } catch { return 'missing'; }
  try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth', params: [] }),
    });
    if (response.status === 401 || response.status === 403) return 'unauthorized';
    return response.ok && (await response.json()).result === 'ok' ? 'authorized' : 'unavailable';
  } catch { return 'unavailable'; }
}

export async function submitPreparedToHelius(wireTransaction: string, settings: SenderConfig, signal?: AbortSignal): Promise<string> {
  const url = heliusSenderUrl(settings);
  const request: RequestInit = {
    redirect: 'error', method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: Date.now().toString(), method: 'sendTransaction',
      params: [wireTransaction, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }],
    }),
  };
  const response = await fetch(url, request);
  if (response.status === 401) {
    // Definitive rejection. Preserve the signature, fees and original deadline across both routes.
    try { notifyUnauthorized?.(); } catch { /* Reporting cannot prevent submission. */ }
    signal?.throwIfAborted();
    try {
      const direct = await fetch(settings.rpcUrl, request);
      if (!direct.ok) throw new Error();
      const reply = await direct.json();
      if (reply?.error || typeof reply?.result !== 'string' || !reply.result) throw new Error();
      return reply.result;
    } catch {
      // Never include provider responses or RPC URLs containing credentials.
      throw new Error('Helius Sender HTTP 401 · Direct RPC fallback did not return a signature');
    }
  }
  const body = await response.text();
  const failure = (message: string) => {
    const key = url.searchParams.get('api-key')!;
    const safe = message.replaceAll(key, '[redacted]').replaceAll(encodeURIComponent(key), '[redacted]')
      .replace(/api-key=[^&\s]+/gi, 'api-key=[redacted]').replace(/\s+/g, ' ').trim().slice(0, 180);
    return new Error(`Helius Sender HTTP ${response.status} · ${safe || 'Empty response'}`);
  };
  let payload: { result?: unknown; error?: { code?: number; message?: string } } | null;
  try {
    payload = JSON.parse(body);
  } catch {
    throw failure(body);
  }
  if (!response.ok || payload?.error || typeof payload?.result !== 'string' || !payload.result) {
    const code = payload?.error?.code;
    throw failure(`${code == null ? '' : '(' + code + ') '}${payload?.error?.message || 'Missing transaction signature'}`);
  }
  return payload.result;
}

export function submitPreparedTransaction(wire: string, settings: SenderConfig & Pick<AppSettings, 'useHeliusSender'>): Promise<string> {
  if (settings.useHeliusSender) return submitPreparedToHelius(wire, settings);
  return createSolanaRpc(settings.rpcUrl).sendTransaction(wire as Base64EncodedWireTransaction, {
    encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 0n,
  }).send();
}
