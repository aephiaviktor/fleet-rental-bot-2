import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { AccountRole, address, createNoopSigner, type Instruction } from '@solana/kit';
import type { FleetContractSnapshot, FleetWatchEntry, WalletPosition } from '../src/model.js';
import {
  calculateSolanaClockOffsetMs,
  calculateWarmUpBid,
  calculateYajqCounterBid,
  evaluateLcfsEligibility,
  executeLcfsAttempt,
  lcfsAttemptKey,
  lcfsSchedule,
  normalizeInstructionSigners,
  planLcfsReservation,
  lcfsSenderSettings,
} from '../src/lcfs.js';
import { DEFAULT_SETTINGS, validateSettings } from '../src/settings-store.js';
import { parseWatchlist } from '../src/watchlist-store.js';

const entry: FleetWatchEntry = {
  id: 'fleet-1', label: 'Fleet One', contractAddress: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7',
  requestedDurationSeconds: 86_400, estimatedNetValueAtlas: null,
  maximumRentalRateAtlasPerDay: 100, maximumReservationBidAtlas: 20,
  canSafelyOperate: true, enabled: true, comment: '', lcfs: true,
};
const snapshot: FleetContractSnapshot = {
  reservationsAllowed: true, minimumDurationSeconds: 1, maximumDurationSeconds: 1_000_000,
  rentalRateAtlasPerDay: 100, activeRentalEndsAtMs: 10_000, reservationCurrency: 'ATLAS',
  reservationDefender: null, reservationBidAtlas: 10, reservationBidPoints: null,
  minimumTakeoverBidAtlas: 20, minimumTakeoverBidPoints: null,
  projectedExpiryTakeoverBidAtlas: 20, reservationCreatedAtMs: 1_000,
  fleetWeight: 1, basePointsPerDay: 1, effectivePointsPerDay: 1,
};
const position: WalletPosition = { status: 'none', atlasLocked: 0, reservedAtMs: null };
const opponent = 'YAJqXkPnL1RhudMERrUZ23ekVt891dL41GaYxcyZ5Bm';

test('LCFS settings ignore the legacy defensive raise opponent field', () => {
  const validated = validateSettings({ ...DEFAULT_SETTINGS, defensiveRaiseOpponent: 'old-value' });
  assert.equal('defensiveRaiseOpponent' in validated, false);
});

test('LCFS settings default to five seconds and migrate shorter legacy lead times', () => {
  assert.equal(DEFAULT_SETTINGS.lcfsLeadTimeSeconds, 5);
  const legacy = { ...DEFAULT_SETTINGS } as Partial<typeof DEFAULT_SETTINGS>;
  delete legacy.lcfsLeadTimeSeconds;
  assert.equal(validateSettings(legacy).lcfsLeadTimeSeconds, 5);
  assert.equal(validateSettings({ ...DEFAULT_SETTINGS, lcfsLeadTimeSeconds: 3 }).lcfsLeadTimeSeconds, 5);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, lcfsLeadTimeSeconds: -1 }), /LCFS/);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, lcfsLeadTimeSeconds: 1.5 }), /LCFS/);
});

test('LCFS schedules preparation, refresh, final check, and send with measured safety margins', () => {
  assert.deepEqual(lcfsSchedule(100_000, 5), {
    prepareAtMs: 70_000,
    refreshAtMs: 90_000,
    finalCheckAtMs: 93_000,
    sendAtMs: 95_000,
  });
});

test('LCFS bids 110% rounded up to a whole ATLAS and never exceeds Max bid', () => {
  const realisticEntry = { ...entry, maximumReservationBidAtlas: 20_000 };
  const normal = planLcfsReservation(
    realisticEntry,
    { ...snapshot, reservationBidAtlas: 13_119.52, minimumTakeoverBidAtlas: 14_431.472 },
    position,
    5_000,
  );
  assert.equal(normal.kind, 'ready');
  if (normal.kind === 'ready') assert.equal(normal.bidAtlas, 14_432);

  const exactHundred = planLcfsReservation(
    realisticEntry,
    { ...snapshot, reservationBidAtlas: 10_000, minimumTakeoverBidAtlas: 11_000 },
    position,
    5_000,
  );
  assert.equal(exactHundred.kind, 'ready');
  if (exactHundred.kind === 'ready') assert.equal(exactHundred.bidAtlas, 11_000);

  const blocked = planLcfsReservation(
    realisticEntry,
    { ...snapshot, reservationBidAtlas: 18_181.82, minimumTakeoverBidAtlas: 19_999.999 },
    position,
    5_000,
  );
  assert.equal(blocked.kind, 'blocked');
  if (blocked.kind === 'blocked') assert.match(blocked.detail, /rounded 110%.*maximum 20000/i);
});

test('LCFS arms a watch while self-defending instead of blocking the attempt', () => {
  const realisticEntry = { ...entry, maximumReservationBidAtlas: 20_000 };
  const defendingPosition: WalletPosition = { status: 'defending', atlasLocked: 10_000, reservedAtMs: 1_000 };
  const defendedSnapshot = {
    ...snapshot,
    reservationDefender: 'my-wallet',
    reservationBidAtlas: 10_000,
    minimumTakeoverBidAtlas: 11_000,
  };

  // Still the bot's own wallet: the plan must arm a last-second watch and mark
  // it watchOnly so execution can stand down at send time instead of bidding
  // against our own manual bid.
  const plan = planLcfsReservation(realisticEntry, defendedSnapshot, defendingPosition, 5_000);
  assert.equal(plan.kind, 'ready');
  if (plan.kind === 'ready') assert.equal(plan.watchOnly, true);

  const decision = evaluateLcfsEligibility(realisticEntry, defendedSnapshot, defendingPosition, 5, 5_000);
  assert.equal(decision.kind, 'ready');
  if (decision.kind === 'ready') assert.equal(decision.plan.watchOnly, true);
});

test('LCFS watch stands down at send time and submits nothing when no challenger appeared', async () => {
  let nowMs = 60_000;
  const waits: number[] = [];
  const preparedBids: number[] = [];
  const sentCandidates: string[] = [];
  const intents: unknown[] = [];
  const watched = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'my-wallet', reservationBidAtlas: 2_581, minimumTakeoverBidAtlas: 2_839.1 };
  const result = await executeLcfsAttempt(
    { ...entry, maximumReservationBidAtlas: 12_000 },
    { ...DEFAULT_SETTINGS, useHeliusSender: true, playerProfile: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7' },
    'stored-secret', undefined, {
      loadBalance: async () => 1_000_000,
      recordPendingFunding: () => {},
      resolveOwnedWallets: async () => ['my-wallet'],
      now: () => nowMs,
      waitUntil: async (targetMs) => { waits.push(targetMs); nowMs = targetMs; },
      fetchBundle: async () => ({ raw: {} as never, mapped: watched }),
      build: async ({ plan }) => { preparedBids.push(plan.kind === 'ready' ? plan.bidAtlas : -1); return []; },
      prepareTransaction: async () => `candidate-${preparedBids.length}`,
      recordIntent: async (candidate, amount) => { intents.push([candidate, amount]); },
      submitPrepared: async (candidate) => { sentCandidates.push(candidate); return 'signature'; },
      validateAccess: async () => {},
    },
    100_000,
  );
  assert.equal(result.kind, 'blocked');
  if (result.kind === 'blocked') assert.match(result.reason, /self-defender at send time/i);
  assert.deepEqual(preparedBids, []);
  assert.deepEqual(sentCandidates, []);
  assert.deepEqual(intents, []);
});

test('LCFS replaces a verified short Bonus reservation once and validates both caps, pending bids and simulation', async () => {
  const watched = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationIdentity: 'short-bonus',
    reservationDefender: 'my-wallet', reservationBidAtlas: 10, minimumTakeoverBidAtlas: 11,
    projectedExpiryTakeoverBidAtlas: 12 };
  const target = { ...entry, requestedDurationSeconds: 3 * 86_400, maximumReservationBidAtlas: 20 };
  async function run(options: Partial<import('../src/lcfs.js').LcfsDependencies> = {}) {
    let nowMs = 60_000;
    const sent: string[] = [];
    const prepared: Array<[string, number]> = [];
    const result = await executeLcfsAttempt(target,
      { ...DEFAULT_SETTINGS, useHeliusSender: true, walletAddress: 'my-wallet', playerProfile: 'our-profile' },
      'stored-secret', undefined, {
        bonusMaximumBidAtlas: 15,
        verifyShortBonusReservation: async () => ({verified:true}),
        simulateBonusReplacement: async () => true,
        loadBalance: async () => 1_000,
        recordPendingFunding: () => {},
        resolveOwnedWallets: async () => ['my-wallet'],
        now: () => nowMs,
        waitUntil: async (targetMs) => { nowMs = targetMs; },
        monitorAfterPrimary: true,
        monitorIntervalMs: 1_000,
        fetchBundle: async () => ({ raw: {} as never, mapped: watched }),
        build: async ({ plan }) => {
          if (plan.kind === 'ready') prepared.push([plan.action, plan.requestedDurationSeconds]);
          return [];
        },
        prepareTransaction: async () => 'replacement-wire',
        submitPrepared: async (candidate) => { sent.push(candidate); return 'replacement-signature'; },
        ...options,
      }, 100_000);
    return { result, sent, prepared };
  }
  let checks = 0;
  const rejected = await run({verifyShortBonusReservation: async () => {
    checks++;
    return {verified:false, reason:'A newer reservation replaced the recorded Bonus bid'};
  }});
  assert.equal(checks,1);
  assert.deepEqual(rejected.sent,[]);
  assert.deepEqual(rejected.result,{kind:'blocked',reason:'A newer reservation replaced the recorded Bonus bid'});
  const offline = await run({verifyShortBonusReservation: async () => { throw new Error('private provider URL'); }});
  assert.deepEqual(offline.result,{kind:'blocked',reason:'Bonus reservation verification timed out or failed'});
  const success = await run();
  assert.equal(success.result.kind, 'submitted');
  assert.deepEqual(success.prepared, [['rebid', 3 * 86_400]]);
  assert.deepEqual(success.sent, ['replacement-wire']);
  const warm = await run({
    hasRecentOpponentBid: async () => true,
    prepareTransaction: async (_, fees) => String(fees.heliusSenderTipSol),
  });
  assert.deepEqual(warm.sent, ['0.000005']);
  for (const options of [
    { bonusMaximumBidAtlas: 11 },

    { canReplaceBonusReservation: async () => false },
    { simulateBonusReplacement: async () => false },
    { loadBalance: async () => 311 },
    { hasPendingBonusBid: async () => true },
  ]) assert.deepEqual((await run(options)).sent, []);
});

test('LCFS watch becomes a real counter-bid when a stranger outbids before send', async () => {
  let nowMs = 60_000;
  const waits: number[] = [];
  const preparedBids: number[] = [];
  const sentCandidates: string[] = [];
  const intents: unknown[] = [];
  const selfState = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'my-wallet', reservationBidAtlas: 2_581, minimumTakeoverBidAtlas: 2_839.1 };
  const strangerState = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'stranger-wallet', reservationBidAtlas: 2_839.1, minimumTakeoverBidAtlas: 2_839.1 };
  const snapshots = [selfState, strangerState, strangerState, strangerState];
  const result = await executeLcfsAttempt(
    { ...entry, maximumReservationBidAtlas: 12_000 },
    { ...DEFAULT_SETTINGS, useHeliusSender: true, playerProfile: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7' },
    'stored-secret', undefined, {
      loadBalance: async () => 1_000_000,
      recordPendingFunding: () => {},
      resolveOwnedWallets: async () => ['my-wallet'],
      now: () => nowMs,
      waitUntil: async (targetMs) => { waits.push(targetMs); nowMs = targetMs; },
      fetchBundle: async () => ({ raw: {} as never, mapped: snapshots.length > 1 ? snapshots.shift()! : snapshots[0] }),
      build: async ({ plan }) => { preparedBids.push(plan.kind === 'ready' ? plan.bidAtlas : -1); return []; },
      prepareTransaction: async () => `candidate-${preparedBids.length}`,
      recordIntent: async (candidate, amount) => { intents.push([candidate, amount]); },
      submitPrepared: async (candidate) => { assert.deepEqual(intents, [['candidate-1', 3_124]]); sentCandidates.push(candidate); return 'signature'; },
      validateAccess: async () => {},
    },
    100_000,
  );
  assert.equal(result.kind, 'submitted');
  assert.deepEqual(preparedBids, [3_124]);
  assert.deepEqual(sentCandidates, ['candidate-1']);
});

test('LCFS discards a prepared counter-bid if our wallet regains the top spot', async () => {
  let nowMs = 60_000;
  const preparedBids: number[] = [];
  const sentCandidates: string[] = [];
  const strangerState = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'stranger-wallet', reservationBidAtlas: 2_839.1, minimumTakeoverBidAtlas: 2_839.1 };
  const selfState = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'my-wallet', reservationBidAtlas: 3_124, minimumTakeoverBidAtlas: 3_436.4 };
  const snapshots = [strangerState, strangerState, selfState, selfState];
  const result = await executeLcfsAttempt(
    { ...entry, maximumReservationBidAtlas: 12_000 },
    { ...DEFAULT_SETTINGS, useHeliusSender: true, playerProfile: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7' },
    'stored-secret', undefined, {
      loadBalance: async () => 1_000_000,
      recordPendingFunding: () => {},
      resolveOwnedWallets: async () => ['my-wallet'],
      now: () => nowMs,
      waitUntil: async (targetMs) => { nowMs = targetMs; },
      fetchBundle: async () => ({ raw: {} as never, mapped: snapshots.length > 1 ? snapshots.shift()! : snapshots[0] }),
      build: async ({ plan }) => { preparedBids.push(plan.kind === 'ready' ? plan.bidAtlas : -1); return []; },
      prepareTransaction: async () => 'stale-candidate',
      submitPrepared: async (candidate) => { sentCandidates.push(candidate); return 'signature'; },
      validateAccess: async () => {},
    },
    100_000,
  );
  assert.equal(result.kind, 'blocked');
  if (result.kind === 'blocked') assert.match(result.reason, /self-defender at send time/i);
  assert.deepEqual(preparedBids, [3_124]);
  assert.deepEqual(sentCandidates, []);
});

test('LCFS re-checks at the send deadline and catches a challenger arriving after the final check', async () => {
  let nowMs = 60_000;
  const fetchTimes: number[] = [];
  const sentCandidates: string[] = [];
  const selfState = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'my-wallet', reservationBidAtlas: 2_581, minimumTakeoverBidAtlas: 2_839.1 };
  const strangerState = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'stranger-wallet', reservationBidAtlas: 2_839.1, minimumTakeoverBidAtlas: 2_839.1 };
  const snapshots = [selfState, selfState, selfState, strangerState];
  const result = await executeLcfsAttempt(
    { ...entry, maximumReservationBidAtlas: 12_000 },
    { ...DEFAULT_SETTINGS, useHeliusSender: true, playerProfile: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7' },
    'stored-secret', undefined, {
      loadBalance: async () => 1_000_000,
      recordPendingFunding: () => {},
      resolveOwnedWallets: async () => ['my-wallet'],
      now: () => nowMs,
      waitUntil: async (targetMs) => { nowMs = targetMs; },
      fetchBundle: async () => { fetchTimes.push(nowMs); return { raw: {} as never, mapped: snapshots.length > 1 ? snapshots.shift()! : snapshots[0] }; },
      build: async ({ plan }) => { assert.equal(plan.kind, 'ready'); assert.equal(plan.bidAtlas, 3_124); return []; },
      prepareTransaction: async () => 'send-time-candidate',
      submitPrepared: async (candidate) => { sentCandidates.push(candidate); return 'signature'; },
      validateAccess: async () => {},
    },
    100_000,
  );
  assert.equal(result.kind, 'submitted');
  assert.deepEqual(fetchTimes, [70_000, 90_000, 93_000, 95_000, 95_000]);
  assert.deepEqual(sentCandidates, ['send-time-candidate']);
});

test('LCFS keeps bidding when profile ownership is unknown', () => {
  const realisticEntry = { ...entry, maximumReservationBidAtlas: 20_000 };
  const unknownPosition: WalletPosition = { status: 'unknown', atlasLocked: 0, reservedAtMs: null };
  const unknownSnapshot = {
    ...snapshot,
    reservationDefender: 'possibly-ours',
    reservationBidAtlas: 1_600,
    minimumTakeoverBidAtlas: 1_760,
  };
  const decision = evaluateLcfsEligibility(realisticEntry, unknownSnapshot, unknownPosition, 5, 5_000);
  assert.equal(decision.kind, 'ready');
  if (decision.kind === 'ready') assert.equal(decision.plan.bidAtlas, 1_760);
});

test('LCFS blocks a 4000-point defender when the ATLAS takeover exceeds the budget', () => {
  const plan = planLcfsReservation(
    { ...entry, maximumReservationBidAtlas: 5_000 },
    {
      ...snapshot,
      reservationCurrency: 'POINTS',
      reservationBidAtlas: 0,
      reservationBidPoints: 4_000,
      minimumTakeoverBidAtlas: 439_960,
    },
    position,
    5_000,
  );
  assert.equal(plan.kind, 'blocked');
});

test('LCFS still bids 110% after a real challenger outbids the bot', () => {
  const realisticEntry = { ...entry, maximumReservationBidAtlas: 20_000 };
  const challengerSnapshot = {
    ...snapshot,
    reservationDefender: 'challenger-wallet',
    reservationBidAtlas: 13_119.52,
    minimumTakeoverBidAtlas: 14_431.472,
  };
  const plan = planLcfsReservation(realisticEntry, challengerSnapshot, position, 5_000);
  assert.equal(plan.kind, 'ready');
  if (plan.kind === 'ready') assert.equal(plan.bidAtlas, 14_432);
});

test('legacy watch rows default LCFS off and explicit values round-trip', () => {
  const legacyEntry = { ...entry } as Partial<FleetWatchEntry>;
  delete legacyEntry.lcfs;
  const legacy = parseWatchlist(JSON.stringify({ version: 2, entries: [legacyEntry], visibleColumns: [] }));
  assert.equal(legacy.entries[0].lcfs, false);
  const enabled = parseWatchlist(JSON.stringify({ version: 2, entries: [entry], visibleColumns: [] }));
  assert.equal(enabled.entries[0].lcfs, true);
});

test('LCFS is strictly opt-in and allows equality at both maximums', () => {
  assert.equal(evaluateLcfsEligibility({ ...entry, lcfs: false }, snapshot, position, 5, 5_000).kind, 'blocked');
  const decision = evaluateLcfsEligibility(
    { ...entry, maximumReservationBidAtlas: 20_000 },
    { ...snapshot, reservationBidAtlas: 18_000, minimumTakeoverBidAtlas: 20_000 },
    position,
    5,
    5_000,
  );
  assert.equal(decision.kind, 'ready');
  if (decision.kind === 'ready') {
    assert.equal(decision.plan.bidAtlas, 20_000);
    assert.equal(decision.executeAtMs, 5_000);
  }
});

test('LCFS rejects rates and next bids above their inclusive maximums', () => {
  assert.equal(evaluateLcfsEligibility(entry, { ...snapshot, rentalRateAtlasPerDay: 100.0001 }, position, 5, 5_000).kind, 'blocked');
  assert.equal(evaluateLcfsEligibility(entry, { ...snapshot, minimumTakeoverBidAtlas: 20.0001 }, position, 5, 5_000).kind, 'blocked');
});

test('LCFS attempt keys deduplicate an entry and rental end while allowing the next rental', () => {
  assert.equal(lcfsAttemptKey('fleet-1', 10_000), 'fleet-1:10000');
  assert.notEqual(lcfsAttemptKey('fleet-1', 10_000), lcfsAttemptKey('fleet-1', 20_000));
});

test('LCFS prepares at T-30, rebuilds changed state, checks again, and sends by T-5', async () => {
  let nowMs = 60_000;
  const waits: number[] = [];
  const preparedBids: number[] = [];
  const sentCandidates: string[] = [];
  const intents: unknown[] = [];
  const accessChecks: boolean[] = [];
  const changed = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationDefender: 'NewDefender', reservationBidAtlas: 12_000, minimumTakeoverBidAtlas: 13_200 };
  const snapshots = [
    { ...snapshot, activeRentalEndsAtMs: 100_000, reservationBidAtlas: 10_000, minimumTakeoverBidAtlas: 11_000 },
    changed,
    changed,
    changed,
  ];
  const result = await executeLcfsAttempt({ ...entry, maximumReservationBidAtlas: 20_000 }, { ...DEFAULT_SETTINGS, useHeliusSender: true, playerProfile: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7' }, 'stored-secret', undefined, {
    loadBalance: async () => 1_000_000,
    recordPendingFunding: () => {},
    resolveOwnedWallets: async () => [],
    now: () => nowMs,
    waitUntil: async (targetMs) => { waits.push(targetMs); nowMs = targetMs; },
    fetchBundle: async () => ({ raw: {} as never, mapped: snapshots.length > 1 ? snapshots.shift()! : snapshots[0] }),
    build: async ({ plan }) => { preparedBids.push(plan.kind === 'ready' ? plan.bidAtlas : -1); return []; },
    prepareTransaction: async () => `candidate-${preparedBids.length}`,
    recordIntent: async (candidate, amount) => { intents.push([candidate, amount]); },
    submitPrepared: async (candidate) => { assert.deepEqual(intents, [['candidate-2',13_200]]);sentCandidates.push(candidate); return 'signature'; },
    validateAccess: async (force = false) => { accessChecks.push(force); },
  }, 100_000);
  assert.equal(result.kind, 'submitted');
  assert.deepEqual(waits, [70_000, 90_000, 93_000, 94_500, 95_000]);
  assert.deepEqual(preparedBids, [11_000, 13_200]);
  assert.deepEqual(sentCandidates, ['candidate-2']);
  assert.deepEqual(accessChecks, [false, true, false, false]);
});

test('LCFS replaces SDK no-op signer identities before signing the prepared transaction', () => {
  const wallet = address('FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7');
  const sdkSigner = createNoopSigner(wallet);
  const actualSigner = createNoopSigner(wallet);
  const instructions: Instruction[] = [{
    programAddress: address('11111111111111111111111111111111'),
    accounts: [{ address: wallet, role: AccountRole.WRITABLE_SIGNER, signer: sdkSigner } as never],
  }];
  const normalized = normalizeInstructionSigners(instructions, actualSigner);
  assert.equal((normalized[0].accounts?.[0] as { signer?: unknown }).signer, actualSigner);
});

test('LCFS blocks when the re-fetched rental end no longer matches the scheduled attempt', async () => {
  let submits = 0;
  const result = await executeLcfsAttempt(
    entry,
    { ...DEFAULT_SETTINGS, useHeliusSender: true, playerProfile: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7' },
    'stored-secret',
    undefined,
    {
      loadBalance: async () => 1_000_000,
      recordPendingFunding: () => {},
      resolveOwnedWallets: async () => [],
      now: () => 5_000,
      waitUntil: async () => {},
      fetchBundle: async () => ({ raw: {} as never, mapped: { ...snapshot, activeRentalEndsAtMs: 9_000 } }),
      build: async () => [],
      prepareTransaction: async () => 'candidate',
      submitPrepared: async () => { submits += 1; return 'signature'; },
    },
    10_000,
  );
  assert.equal(result.kind, 'blocked');
  assert.equal(submits, 0);
});

test('LCFS sends nothing when Sender is disabled or the re-fetched next bid exceeds Max bid', async () => {
  let submits = 0;
  const submitPrepared = async () => { submits += 1; return 'signature'; };
  assert.equal((await executeLcfsAttempt(entry, DEFAULT_SETTINGS, 'stored-secret', 5_000, {
    fetchBundle: async () => ({ raw: {} as never, mapped: snapshot }), build: async () => [], submitPrepared,
  })).kind, 'blocked');
  assert.equal((await executeLcfsAttempt(entry, { ...DEFAULT_SETTINGS, useHeliusSender: true }, 'stored-secret', 5_000, {
    fetchBundle: async () => ({ raw: {} as never, mapped: { ...snapshot, minimumTakeoverBidAtlas: 21 } }),
    build: async () => [], submitPrepared,
  })).kind, 'blocked');
  assert.equal(submits, 0);
});

test('sidebar selector order is sourced from the exact table column order', async () => {
  const renderer = await readFile(new URL('../../ui/app.js', import.meta.url), 'utf8');
  assert.match(renderer, /const tableColumnOrder=/);
  assert.match(renderer, /comment[^\n]*endingIn[^\n]*lcfs[^\n]*rentalRate/);
  assert.match(renderer, /for\(const c of tableColumnOrder\.filter/);
});

test('every displayed data column is selectable and LCFS and Ending In default visible', async () => {
  const renderer = await readFile(new URL('../../ui/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(renderer, /!c\.selectable\|\|/);
  assert.match(renderer, /S\.document\.visibleColumns\.includes\(id\)/);
  const legacy = parseWatchlist(JSON.stringify({ version: 2, entries: [entry], visibleColumns: ['comment'] }));
  assert.equal(legacy.version, 4);
  assert.equal(legacy.visibleColumns.includes('lcfs'), true);
  assert.equal(legacy.visibleColumns.includes('endingIn'), true);
});

test('Settings exposes LCFS lead time under Fleet Reservations', async () => {
  const [html, renderer, main, lcfs] = await Promise.all([
    readFile(new URL('../../ui/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../../ui/app.js', import.meta.url), 'utf8'),
    readFile(new URL('../../electron/main.cjs', import.meta.url), 'utf8'),
    readFile(new URL('../../src/lcfs.ts', import.meta.url), 'utf8'),
  ]);
  assert.match(html, /id="settings-lcfs-lead-time"[^>]*min="5"/);
  const rpcIndex = html.indexOf('id="settings-rpc"');
  const warmIndex = html.indexOf('id="settings-warm-up-addresses"');
  const fleetIndex = html.indexOf('<h3>Fleet Reservations</h3>');
  const bonusIndex = html.indexOf('<h3>Bonus Strategy</h3>');
  const leadIndex = html.indexOf('id="settings-lcfs-lead-time"');
  assert.ok(rpcIndex >= 0 && rpcIndex < warmIndex && warmIndex < fleetIndex && fleetIndex < leadIndex && leadIndex < bonusIndex);
  assert.match(html, /T-30.*T-10.*T-5/);
  assert.match(renderer, /lcfsLeadTimeSeconds/);
  assert.match(main, /decision\.prepareAtMs/);
  assert.match(main, /decision\.sendAtMs/);
  assert.match(lcfs, /if \(candidate\.replacesBonusReservation\) \{[\s\S]*?simulateTransaction/);
});


test('LCFS aligns local whole-second scheduling to the observed Solana clock', () => {
  assert.equal(calculateSolanaClockOffsetMs(1_790_606_460_250, 1_790_606_459), -1_000);
  assert.equal(calculateSolanaClockOffsetMs(1_790_606_460_950, 1_790_606_460), 0);
  assert.equal(calculateSolanaClockOffsetMs(1_790_606_459_050, 1_790_606_460), 1_000);
});

test('warm-up bids use 135% of the T-5 primary and fail closed above the fleet cap', () => {
  assert.deepEqual(calculateWarmUpBid(5_306, 12_000), { kind: 'ready', bidAtlas: 7_164 });
  assert.deepEqual(calculateWarmUpBid(10_000, 12_000), {
    kind: 'blocked',
    reason: 'Warm-up bid 13500 exceeds maximum 12000',
  });
});


test('LCFS shifts every phase to the observed Solana whole-second clock', async () => {
  let nowMs = 60_250;
  const waits: number[] = [];
  const phaseFetches: number[] = [];
  const live = { ...snapshot, activeRentalEndsAtMs: 100_000, reservationBidAtlas: 10, minimumTakeoverBidAtlas: 11 };
  const result = await executeLcfsAttempt(
    { ...entry, maximumReservationBidAtlas: 100 },
    { ...DEFAULT_SETTINGS, useHeliusSender: true, playerProfile: 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7' },
    'stored-secret', undefined, {
      now: () => nowMs,
      waitUntil: async target => { waits.push(target); nowMs = target; },
      getSolanaUnixTime: async () => Math.floor(nowMs / 1_000) - 1,
      loadBalance: async () => 1_000_000,
      recordPendingFunding: () => {},
      resolveOwnedWallets: async () => [],
      fetchBundle: async () => { phaseFetches.push(nowMs); return { raw: {} as never, mapped: live }; },
      build: async () => [],
      prepareTransaction: async () => 'candidate',
      submitPrepared: async () => 'signature',
      validateAccess: async () => {},
      monitorAfterPrimary: false,
    }, 100_000,
  );
  assert.equal(result.kind, 'submitted');
  assert.deepEqual(waits, [71_000, 91_000, 94_000, 95_500, 96_000]);
  assert.deepEqual(phaseFetches, [71_000, 91_000, 94_000, 94_000, 95_500]);
});


// Regression fixtures model chain changes by time, not by an assumed RPC count.
function closingFixture(overrides: Partial<import('../src/lcfs.js').LcfsDependencies> = {}, warmUpAddresses: string[] = []) {
  let clock = 60_000;
  let defender = 'initial';
  let bid = 100;
  const sent: Array<{ wire: string; at: number }> = [];
  const events: any[] = [];
  const live = () => ({ ...snapshot, activeRentalEndsAtMs: 100_000, activeRentalIdentity: 'rental-1',
    reservationDefender: defender, reservationBidAtlas: bid, minimumTakeoverBidAtlas: bid * 1.1, projectedExpiryTakeoverBidAtlas: bid * 1.1 });
  const deps: import('../src/lcfs.js').LcfsDependencies = {
    now: () => clock, waitUntil: async target => { clock = target; },
    resolveOwnedWallets: async () => ['ours'], loadBalance: async () => 100_000, recordPendingFunding: () => {},
    fetchBundle: async () => ({ raw: {} as never, mapped: live() }),
    build: async ({ plan }) => [plan.kind === 'ready' ? plan.bidAtlas : -1] as never,
    prepareTransaction: async instructions => `bid-${String(instructions[0])}`,
    prepareWarmTransaction: async input => `warm-${input.warmUpAddress}-${input.bidAtlas}`,
    submitPrepared: async wire => { sent.push({ wire, at: clock }); defender = 'ours'; return `signature-${sent.length}`; },
    monitorAfterPrimary: true, monitorIntervalMs: 250,
    onSubmission: event => { events.push(event); },
    ...overrides,
  };
  return { sent, events, live, deps, time: () => clock, setTime: (time: number) => { clock = time; },
    setDefender: (value: string, amount = 120) => { defender = value; bid = amount; },
    run: () => executeLcfsAttempt({ ...entry, maximumReservationBidAtlas: 500 },
      { ...DEFAULT_SETTINGS, walletAddress: 'ours', playerProfile: entry.contractAddress, useHeliusSender: true, warmUpAddresses },
      'test-only-secret', undefined, deps, 100_000) };
}

test('YAJq counter uses the rounded estimate, the 25% floor, and the live minimum', () => {
  assert.equal(calculateYajqCounterBid(284, 367), 458);
  assert.equal(calculateYajqCounterBid(4_931, 5_990), 6_164);
  assert.equal(calculateYajqCounterBid(4_931, 7_161), 7_161);
});

function pairFixture({
  warmUpAddresses = [] as string[],
  recentRenter = null as string | null,
  initialDefender = 'initial',
  initialBid = 100,
  nextDefender = undefined as string | undefined,
  nextBid = undefined as number | undefined,
  balance = 100_000,
  lateCheck = false,
} = {}) {
  const f = closingFixture({ findRecentWarmUpRenter: async () => recentRenter }, warmUpAddresses);
  const reads: number[] = [];
  const bids: Array<{ defender: string; bid: number; at: number }> = [];
  f.setDefender(initialDefender, initialBid);
  f.deps.fetchBundle = async () => {
    reads.push(f.time());
    if (f.time() >= 98_000) {
      f.setDefender(nextDefender ?? initialDefender, nextBid ?? initialBid);
      if (lateCheck) f.setTime(100_000);
    }
    const mapped = f.live();
    return { raw: { queuedRental: { data: {
      borrower: mapped.reservationDefender,
      borrowerState: mapped.reservationDefender,
      startTime: 50n, endTime: 86_450n,
    } } } as never, mapped };
  };
  f.deps.loadBalance = async () => balance;
  f.deps.build = async ({ plan, snapshot }) => {
    assert.equal(plan.kind, 'ready');
    const defender = String(snapshot.queuedRental?.data.borrower);
    bids.push({ defender, bid: plan.bidAtlas, at: f.time() });
    return [defender + ':' + plan.bidAtlas];
  };
  return { ...f, reads, bids };
}

test('verified YAJq fleet prepares two alternatives at T-5, validates at T-2, and starts both at T-1', async () => {
  const f = pairFixture();
  f.deps.hasRecentOpponentBid = async () => true;
  let activeSubmissions = 0;
  let concurrentlyStarted = false;
  const submit = f.deps.submitPrepared!;
  f.deps.submitPrepared = async wire => {
    activeSubmissions += 1;
    concurrentlyStarted ||= activeSubmissions === 2;
    await new Promise<void>(resolve => setImmediate(resolve));
    activeSubmissions -= 1;
    return submit(wire);
  };
  assert.equal((await f.run()).kind, 'submitted');
  assert.deepEqual(f.reads, [70_000, 95_000, 98_000]);
  assert.deepEqual(f.bids, [
    { defender: 'initial', bid: 112, at: 95_000 },
    { defender: opponent, bid: 233, at: 95_000 },
  ]);
  assert.deepEqual(f.sent, [{ wire: 'bid-initial:112', at: 99_000 }, { wire: `bid-${opponent}:233`, at: 99_000 }]);
  assert(concurrentlyStarted);
});

test('the verified warm-up renter gets the alternate branch and T-2 replaces or reprices stale candidates', async () => {
  const warmRenter = entry.contractAddress;
  const f = pairFixture({ warmUpAddresses: [warmRenter], recentRenter: warmRenter, nextDefender: 'third-wallet', nextBid: 150 });
  assert.equal((await f.run()).kind, 'submitted');
  assert.deepEqual(f.bids.filter(bid => bid.at === 98_000), [
    { defender: 'third-wallet', bid: 168, at: 98_000 },
    { defender: warmRenter, bid: 294, at: 98_000 },
  ]);
  assert.deepEqual(f.sent, [{ wire: 'bid-third-wallet:168', at: 99_000 }, { wire: `bid-${warmRenter}:294`, at: 99_000 }]);
});

test('sends one candidate for YAJq if he already holds at T-2, using the higher live minimum', async () => {
  const f = pairFixture({ nextDefender: opponent, nextBid: 300 });
  f.deps.hasRecentOpponentBid = async () => true;
  assert.equal((await f.run()).kind, 'submitted');
  assert.deepEqual(f.sent, [{ wire: `bid-${opponent}:336`, at: 99_000 }]);
});

test('prepares an opening bid and an opponent bid when the queue is empty', async () => {
  const warmRenter = entry.contractAddress;
  const f = pairFixture({ warmUpAddresses: [warmRenter], recentRenter: warmRenter });
  f.deps.fetchBundle = async () => ({
    raw: { activeRental: { data: { borrower: 'current-renter' } }, queuedRental: null } as never,
    mapped: { ...f.live(), reservationDefender: null, reservationBidAtlas: null,
      minimumTakeoverBidAtlas: 100, projectedExpiryTakeoverBidAtlas: 100 },
  });
  assert.equal((await f.run()).kind, 'submitted');
  assert.deepEqual(f.sent, [{ wire: 'bid-undefined:100', at: 99_000 }, { wire: `bid-${warmRenter}:233`, at: 99_000 }]);
});

test('a closing pair respects Max Bid, funding, and the rental deadline', async () => {
  for (const [options, expected] of [
    [{ initialBid: 400, nextBid: 400 }, ['bid-initial:448']],
    [{ balance: 220 }, ['bid-initial:112']],
    [{ lateCheck: true }, []],
  ] as const) {
    const f = pairFixture(options);
    f.deps.hasRecentOpponentBid = async () => true;
    await f.run();
    assert.deepEqual(f.sent.map(x => x.wire), expected);
  }
});

test('warm lane submits only for the observed opponent, never blindly for other configured wallets', async () => {
  const f = closingFixture({}, ['opponent-A', 'opponent-B']);
  f.deps.fetchBundle = async () => {
    if (f.time() >= 96_000 && f.sent.length === 1) f.setDefender('opponent-A');
    return { raw: {} as never, mapped: f.live() };
  };
  await f.run();
  assert.deepEqual(f.sent.map(x => x.wire), ['bid-110', 'warm-opponent-A-149']);
  assert.equal(f.sent[1].at, 98_000);
});

test('a rival changing during preparation invalidates the old candidate and gets a fresh counter', async () => {
  const f = closingFixture();
  const build = f.deps.build!;
  f.deps.build = async input => {
    const result = await build(input);
    if (f.time() < 80_000) f.setDefender('new-opponent', 130);
    return result;
  };
  await f.run();
  assert.deepEqual(f.sent.map(x => x.wire), ['bid-143']);
});

test('defender changing during final funding check prevents stale submission and rebuilds', async () => {
  const f = closingFixture(); let checks = 0;
  f.deps.loadBalance = async () => { if (++checks === 1) f.setDefender('new-opponent', 130); return 100_000; };
  await f.run();
  assert.deepEqual(f.sent.map(x => x.wire), ['bid-143']);
  assert.ok(f.events.some(e => e.status === 'skipped' && /Defender changed/.test(e.detail)));
});

test('slow warm preparation cannot submit after the rental deadline', async () => {
  const f = closingFixture({}, ['opponent']);
  f.deps.fetchBundle = async () => { if (f.sent.length === 1) f.setDefender('opponent'); return { raw: {} as never, mapped: f.live() }; };
  f.deps.prepareWarmTransaction = async () => { f.setTime(100_010); return 'late-warm'; };
  await f.run();
  assert.equal(f.sent.length, 1);
  assert.ok(f.events.some(e => e.status === 'skipped' && /deadline/.test(e.detail)));
});

test('slow reactive preparation and slow intent persistence both stop at the deadline', async () => {
  for (const phase of ['reactive', 'intent']) {
    const f = closingFixture();
    if (phase === 'reactive') {
      f.deps.fetchBundle = async () => { if (f.sent.length === 1) f.setDefender('opponent'); return { raw: {} as never, mapped: f.live() }; };
      const build = f.deps.build!;
      f.deps.build = async input => { if (f.sent.length) f.setTime(100_100); return build(input); };
    } else f.deps.recordIntent = async () => { f.setTime(100_100); };
    await f.run();
    assert.equal(f.sent.length, phase === 'reactive' ? 1 : 0);
  }
});

test('a late reactive counter can send at T-800 ms and stops at expiry', async () => {
  for (const preparationMs of [1_200, 2_000]) {
    const f = closingFixture();
    f.deps.fetchBundle = async () => {
      if (f.time() >= 98_000 && f.sent.length === 1) f.setDefender('opponent');
      return { raw: {} as never, mapped: f.live() };
    };
    const build = f.deps.build!;
    f.deps.build = async input => {
      if (f.sent.length) f.setTime(f.time() + preparationMs);
      return build(input);
    };
    await f.run();
    assert.deepEqual(f.sent, preparationMs === 1_200
      ? [{ wire: 'bid-110', at: 95_000 }, { wire: 'bid-132', at: 99_200 }]
      : [{ wire: 'bid-110', at: 95_000 }]);
  }
});

test('changed active-rental identity stops the closing monitor even if its end timestamp matches', async () => {
  const f = closingFixture();
  f.deps.fetchBundle = async () => ({ raw: {} as never, mapped: { ...f.live(), activeRentalIdentity: f.sent.length ? 'rental-2' : 'rental-1' } });
  await f.run();
  assert.equal(f.sent.length, 1);
});

test('insufficient or unknown funding prevents submission; full rental escrow is included', async () => {
  for (const balance of [null, 110, 209.99999999]) {
    const f = closingFixture({ loadBalance: async () => balance });
    await f.run();
    assert.equal(f.sent.length, 0);
    assert.ok(f.events.some(e => /Funding unknown|Insufficient ATLAS/.test(e.detail)));
  }
});

test('a slow final balance request cannot cross the deadline and submit', async () => {
  const f = closingFixture();
  f.deps.loadBalance = async () => { f.setTime(100_001); return 100_000; };
  await f.run();
  assert.equal(f.sent.length, 0);
});

test('closing bid uses the expiry floor and preserves the configured maximum', () => {
  const future = { ...snapshot, minimumTakeoverBidAtlas: 10, projectedExpiryTakeoverBidAtlas: 25 };
  assert.equal(planLcfsReservation(entry, future, position, 1_000).kind, 'blocked');
  const plan = planLcfsReservation({ ...entry, maximumReservationBidAtlas: 25 }, future, position, 1_000);
  assert.equal(plan.kind === 'ready' && plan.bidAtlas, 25);
});

test('a transient counter-build failure preserves the primary result and retries fresh state', async () => {
  const f = closingFixture(); let failed = false;
  f.deps.fetchBundle = async () => { if (f.sent.length === 1) f.setDefender('opponent'); return { raw: {} as never, mapped: f.live() }; };
  const build = f.deps.build!;
  f.deps.build = async input => { if (f.sent.length && !failed) { failed = true; throw new Error('temporary read failure'); } return build(input); };
  assert.equal((await f.run()).kind, 'submitted');
  assert.equal(f.sent.length, 2);
  assert.ok(f.events.some(e => e.status === 'failed' && /Counter preparation/.test(e.detail)));
});

test('adaptive Sender Max uses a strict two-second threshold and respects fixed mode', () => {
  const settings = { ...DEFAULT_SETTINGS, senderMaxTipSol: 0.002 };
  assert.equal(lcfsSenderSettings(settings, 2000).heliusSenderTipSol, 0.000005);
  assert.equal(lcfsSenderSettings(settings, 1999).heliusSenderTipSol, 0.002);
  assert.equal(lcfsSenderSettings({ ...settings, adaptiveSenderMax: false }, 500).heliusSenderTipSol, 0.000005);
});

test('recent bids and warm-up wallets use standard tips until less than two seconds remain', async () => {
  for (const [at, expected] of [[98_000, '0.000005'], [98_250, '0.001']] as const) {
    const f = closingFixture({}, ['challenger']);
    f.deps.prepareTransaction = async (_, fees) => String(fees.heliusSenderTipSol);
    f.deps.prepareWarmTransaction = async input => String(input.settings.heliusSenderTipSol);
    f.deps.fetchBundle = async () => {
      if (f.sent.length === 1 && f.time() >= at) f.setDefender('challenger');
      return { raw: {} as never, mapped: { ...f.live(), reservationCreatedAtMs: f.time() - 500 } };
    };
    await f.run();
    assert.deepEqual(f.sent, [{ wire: '0.000005', at: 95_000 }, { wire: expected, at }]);
  }
});

test('crossing T-2 during intent persistence switches to the pre-signed Max wire once', async () => {
  const f = closingFixture();
  const prepared: string[] = [];
  const intents: string[] = [];
  f.deps.prepareTransaction = async (_, fees) => {
    prepared.push(String(fees.heliusSenderTipSol));
    return String(fees.heliusSenderTipSol);
  };
  f.deps.recordIntent = async wire => {
    assert.deepEqual(prepared, ['0.000005', '0.001']);
    intents.push(wire);
    f.setTime(98_001);
  };
  await f.run();
  assert.deepEqual(intents, ['0.000005', '0.001']);
  assert.deepEqual(f.sent, [{ wire: '0.001', at: 98_001 }]);
});

test('both conditional bids for a verified warm-up renter sign with Sender Max', async () => {
  const f = pairFixture({ warmUpAddresses: [entry.contractAddress], recentRenter: entry.contractAddress });
  f.deps.prepareTransaction = async (_, fees) => String(fees.heliusSenderTipSol);
  await f.run();
  assert.deepEqual(f.sent.map(x => x.wire), ['0.001', '0.001']);
});
