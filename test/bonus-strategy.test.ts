import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ContractSnapshot } from '@sly-rentals/core';
import { nextBonusCheck } from '../src/bonus-schedule.js';
import { bonusMarketCacheKey, clearPendingBonusBid, loadBonusMarketCache, loadBonusSchedule, loadBonusSettings, readPendingBonusBid, saveBonusMarketCache, saveBonusSchedule, saveBonusSettings, savePendingBonusBid, type BonusMarketCacheData } from '../src/bonus-store.js';
import { BONUS_OVERBID_MIN_REMAINING_MS, ourBonusDefender, planBonusReservation, selectBonusEntries } from '../src/bonus-strategy.js';
import type { FleetContractSnapshot, FleetWatchEntry } from '../src/model.js';

const contractAddress = 'FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7';
const profile = '85BbUrMbPGDekp8mfSznWaSujHKaHrSgsTmiRfVr62Bo';
const wallet = 'gQxJAPtmHYAfhLZFxipsESMxKiLkbARNcSpG63dKm8x';
const entry: FleetWatchEntry = {
  id: 'fleet', label: 'Fleet', contractAddress, enabled: true, canSafelyOperate: true,
  requestedDurationSeconds: 86_400 * 24, maximumRentalRateAtlasPerDay: 1_000, maximumReservationBidAtlas: 1_000,
  estimatedNetValueAtlas: null, comment: '', lcfs: false,
};
const rule = { contractAddress, fcfs: true, maximumBidAtlas: 4_500 };
const endsAt = 2_000_000_000_000;
const snapshot: FleetContractSnapshot = {
  reservationsAllowed: true, minimumDurationSeconds: 86_400, maximumDurationSeconds: 86_400 * 24,
  rentalRateAtlasPerDay: 3_000, activeRentalEndsAtMs: endsAt,
  reservationCurrency: null, reservationDefender: null, reservationBidAtlas: null, reservationBidPoints: null,
  minimumTakeoverBidAtlas: 0, minimumTakeoverBidPoints: 0, currentMinimumBidAtlas: 3_000,
  projectedExpiryTakeoverBidAtlas: null, reservationCreatedAtMs: null,
  fleetWeight: 1, basePointsPerDay: 1, effectivePointsPerDay: 1,
};

test('restores market rows, verified zero demand, and newer FCFS observations for the same settings', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'rental-market-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rpcUrl = 'https://rpc.example.test/?api-key=test-secret';
  const key = bonusMarketCacheKey(profile, wallet, rpcUrl);
  const demand = { contractAddress, revision: 'previous-rental', createdAt: 1 };
  const row = { contractAddress, fleetName: 'Fleet', rate: 3_000, minimumSeconds: 86_400, endsAtMs: endsAt, bidAtlas: 3_000, position: 'empty' as const, demand };
  const cache: BonusMarketCacheData = {
    market: { faction: 'MUD', fetchedAtMs: endsAt - 60_000, rows: [row] },
    proofs: { [contractAddress]: { contract: contractAddress, revision: demand.revision,
      diagnostic: { status: 'verified', outbids:[{closeSignature:'test-signature',count:0,total:0,maximum:0}], transactionsScanned: 10, wallets: 0, bids: [], start: 10, end: 20, closedAt: 20, closeSignature: 'test-signature' } } },
    observations: { [contractAddress]: { ...row, faction: 'MUD', checkedAtMs: endsAt + 10_000,
      endsAtMs: endsAt + 86_400_000, position: 'ours', demand: { ...demand, revision: 'new-rental' } } },
  };
  await saveBonusMarketCache(directory, key, cache);
  assert.deepEqual(await loadBonusMarketCache(directory, key), cache);
  demand.revision = '1:2:wallet:10:30';
  cache.proofs[contractAddress].revision = '1:3:wallet:10:20';
  cache.observations[contractAddress].demand.revision = '1:4:wallet:30:50';
  await saveBonusMarketCache(directory, key, cache);
  const restored = await loadBonusMarketCache(directory, key);
  assert.equal(restored.market?.rows[0].demand.revision, '1:wallet:10');
  assert.equal(restored.proofs[contractAddress].revision, '1:wallet:10');
  assert.equal(restored.observations[contractAddress].demand.revision, '1:wallet:30');
  for (const otherKey of [bonusMarketCacheKey(wallet, wallet, rpcUrl), bonusMarketCacheKey(profile, profile, rpcUrl),
    bonusMarketCacheKey(profile, wallet, 'https://other.example.test')]) {
    assert.equal((await loadBonusMarketCache(directory, otherKey)).market, null);
  }
  const files = await readdir(path.join(directory, 'bonus-market-v1'));
  assert.deepEqual(files, [`${key}.json`]);
  assert.doesNotMatch(await readFile(path.join(directory, 'bonus-market-v1', files[0]), 'utf8'), /test-secret/);
});

test('an open slot uses the minimum contract duration and one day of rent as premium, even in the final 24 hours', () => {
  const plan = planBonusReservation(entry, rule, snapshot, false, endsAt - 30_000);
  assert.equal(plan.kind, 'ready');
  if (plan.kind !== 'ready') return;
  assert.equal(plan.requestedDurationSeconds, 86_400);
  assert.equal(plan.bidAtlas, 3_000);
  assert.equal(plan.requiredAtlas, 6_000);
  assert.equal(plan.overbid, false);
  const higherFloor = planBonusReservation(entry, rule, { ...snapshot, currentMinimumBidAtlas: 3_100 }, false, endsAt - 30_000);
  assert.equal(higherFloor.kind === 'ready' && higherFloor.bidAtlas, 3_100);
});

test('FCFS bids use the contract minimum duration and Bonus Strategy cap even on LCFS fleets', () => {
  const overlap = { ...entry, lcfs: true, requestedDurationSeconds: 3 * 86_400,
    maximumRentalRateAtlasPerDay: 7_000, maximumReservationBidAtlas: 7_500 };
  const bonusRule = { ...rule, maximumBidAtlas: 24_000 };
  const live = { ...snapshot, rentalRateAtlasPerDay: 7_717.5 };
  const nowMs = endsAt - 60_000;
  const plan = planBonusReservation(overlap, bonusRule, live, false, nowMs);
  assert.equal(plan.kind, 'ready');
  if (plan.kind !== 'ready') return;
  assert.equal(plan.requestedDurationSeconds, 86_400);
  assert.equal(plan.bidAtlas, 7_717.5);
  assert.equal(plan.requiredAtlas, 15_435);
  assert.equal(plan.maximumBidAtlas, 24_000);
  assert.equal(plan.sendDeadlineMs, endsAt - 30_001);
  for (const blocked of [
    planBonusReservation(overlap, bonusRule, { ...live, currentMinimumBidAtlas: 24_001 }, false, nowMs),
    planBonusReservation(overlap, { ...bonusRule, maximumBidAtlas: 7_717.49 }, live, false, nowMs),
    planBonusReservation(overlap, bonusRule, live, false, endsAt - 30_000),
    planBonusReservation(overlap, bonusRule, live, true, nowMs),
  ]) assert.equal(blocked.kind, 'blocked');
});

test('successive challengers in a single rental cycle can be overbid through the exact 24-hour and Max bid boundaries', () => {
  const cutoff = endsAt - BONUS_OVERBID_MIN_REMAINING_MS;
  const rivals = [
    { reservationDefender: 'rival-1', currentMinimumBidAtlas: 3_600 },
    { reservationDefender: 'rival-2', currentMinimumBidAtlas: 4_500 },
  ];
  for (const [index, rival] of rivals.entries()) {
    const live = { ...snapshot, ...rival, reservationCurrency: 'POINTS' as const };
    const plan = planBonusReservation(entry, rule, live, false, cutoff - (1 - index) * 60_000);
    assert.equal(plan.kind, 'ready');
    if (plan.kind !== 'ready') continue;
    assert.equal(plan.bidAtlas, rival.currentMinimumBidAtlas);
    assert.equal(plan.requiredAtlas, 3_000 + rival.currentMinimumBidAtlas);
    assert.equal(plan.overbid, true);
    assert.equal(plan.sendDeadlineMs, cutoff);
  }
  const defended = { ...snapshot, ...rivals[1] };
  assert.match((planBonusReservation(entry, rule, defended, false, cutoff + 1) as { detail: string }).detail, /under 24h/);
  assert.match((planBonusReservation(entry, { ...rule, maximumBidAtlas: 4_499.99 }, defended, false, cutoff) as { detail: string }).detail, /Max bid/);
});

test('fractional-day minimums use exact seconds and expired, disabled, unsafe, and closed slots are blocked', () => {
  const plan = planBonusReservation(entry, rule, { ...snapshot, minimumDurationSeconds: 3_600 }, false, endsAt - 60_000);
  assert.equal(plan.kind === 'ready' && plan.requestedDurationSeconds, 3_600);
  assert.equal(plan.kind === 'ready' && plan.requiredAtlas, 3_125);
  assert.equal(planBonusReservation(entry, { ...rule, fcfs: false }, snapshot, false, endsAt - 1).kind, 'blocked');
  assert.equal(planBonusReservation({ ...entry, enabled: false }, rule, snapshot, false, endsAt - 1).kind, 'blocked');
  assert.equal(planBonusReservation({ ...entry, canSafelyOperate: false }, rule, snapshot, false, endsAt - 1).kind, 'blocked');
  assert.equal(planBonusReservation(entry, rule, { ...snapshot, reservationsAllowed: false }, false, endsAt - 1).kind, 'blocked');
  assert.equal(planBonusReservation(entry, rule, snapshot, false, endsAt).kind, 'blocked');
});

test('does not overbid the configured profile or wallet', () => {
  const defender = (borrowerProfile: string, borrower: string) => ({ queuedRental: { data: { borrowerProfile, borrower } } }) as ContractSnapshot;
  const settings = { playerProfile: profile, walletAddress: wallet };
  assert.equal(ourBonusDefender(defender(profile, 'another profile wallet'), settings), true);
  assert.equal(ourBonusDefender(defender('another profile', wallet), settings), true);
  assert.equal(ourBonusDefender(defender('another profile', 'another wallet'), settings), false);
  const defended = { ...snapshot, reservationDefender: wallet };
  assert.match((planBonusReservation(entry, rule, defended, true, endsAt - 2 * BONUS_OVERBID_MIN_REMAINING_MS) as { detail: string }).detail, /Our bid is holding/);
});

test('FCFS starts disabled and rules are isolated by Player Profile', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fleet-bonus-test-'));
  try {
    assert.deepEqual(await loadBonusSettings(directory, profile), { minimumRateAtlasPerDay: 3_000, rules: [] });
    const settings = { minimumRateAtlasPerDay: 3_200, rules: [{ ...rule, market: true as const }] };
    await saveBonusSettings(directory, profile, settings);
    assert.deepEqual(await loadBonusSettings(directory, profile), settings);
    assert.deepEqual(await loadBonusSettings(directory, wallet), { minimumRateAtlasPerDay: 3_000, rules: [] });
    await assert.rejects(saveBonusSettings(directory, profile, { ...settings, rules: [{ ...rule, maximumBidAtlas: 0 }] }), /positive Max bid/);
    assert.deepEqual(await loadBonusSettings(directory, profile), settings);
    await assert.rejects(saveBonusSettings(directory, profile, { ...settings, rules: [rule, rule] }), /unique/);
    const pending = { signature: 'pending-signature', lastValidBlockHeight: '22' };
    await savePendingBonusBid(directory, wallet, contractAddress, pending);
    assert.deepEqual(await readPendingBonusBid(directory, wallet, contractAddress), pending);
    assert.equal(await readPendingBonusBid(directory, profile, contractAddress), undefined);
    await clearPendingBonusBid(directory, wallet, contractAddress);
    assert.equal(await readPendingBonusBid(directory, wallet, contractAddress), undefined);
    const checks = new Map([[contractAddress, nextBonusCheck(endsAt - 100_000, endsAt)]]);
    await saveBonusSchedule(directory, profile, wallet, checks);
    assert.deepEqual(await loadBonusSchedule(directory, profile, wallet), checks);
    assert.equal((await loadBonusSchedule(directory, wallet, profile)).size, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('market opt-in arms a fleet outside the watchlist and preserves prior watchlist guards', () => {
  assert.deepEqual(selectBonusEntries([rule], []), []);
  const authorized = { ...rule, market: true as const };
  assert.deepEqual(selectBonusEntries([authorized], []).map(item => item.entry.contractAddress), [contractAddress]);
  assert.deepEqual(selectBonusEntries([{ ...authorized, fcfs: false }], []), []);
  assert.deepEqual(selectBonusEntries([authorized], [{ ...entry, canSafelyOperate: false }]), []);
  assert.deepEqual(selectBonusEntries([authorized], [{ ...entry, enabled: false }]), []);
  assert.deepEqual(selectBonusEntries([rule], [entry]), [{ entry, rule }]);
});
