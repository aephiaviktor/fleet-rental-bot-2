import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { address } from '@solana/kit';
import type { ContractSnapshot } from '@sly-rentals/core';
import { verifyBonusReservation } from '../src/bonus-bid-evidence.js';
import { savePendingBonusBid } from '../src/bonus-store.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from '../src/model.js';
import { recordBidIntent } from '../src/rental-history.js';
import { DEFAULT_SETTINGS } from '../src/settings-store.js';

const { getReservationPlacedEncoder, getRentalSettledEncoder } = createRequire(import.meta.url)('@sly-rentals/core/codama') as typeof import('@sly-rentals/core/codama');

test('LCFS proves which bid holds the queue, including Bonus bids saved before source tags', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bonus-bid-evidence-'));
  const history = join(directory, 'rental-history.sqlite');
  const originalFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  });
  const contract = address('11111111111111111111111111111111');
  const borrower = address('So11111111111111111111111111111111111111112');
  const profile = address('SysvarC1ock11111111111111111111111111111111');
  const rentalState = address(NEXT_GEN_SRSLY_PROGRAM_ID);
  const legacySignature = '1'.repeat(64);
  const currentSignature = '2'.repeat(87);
  const fields = { rentalState, contract, borrower, bidAtlas: 1_000_000_000n, bidPoints: 0n, escrow: 10_000_000_000n };
  const data = { ...fields, borrowerState: borrower, borrowerProfile: profile, createdAt: 500n, startTime: 1_000n, endTime: 87_400n };
  const discriminator = createHash('sha256').update('event:ReservationPlaced').digest().subarray(0, 8);
  const event = Buffer.concat([discriminator, Buffer.from(getReservationPlacedEncoder().encode(fields))]);
  const logs = [`Program ${NEXT_GEN_SRSLY_PROGRAM_ID} invoke [1]`, `Program data: ${event.toString('base64')}`,
    `Program ${NEXT_GEN_SRSLY_PROGRAM_ID} success`];
  const settlement = Buffer.concat([createHash('sha256').update('event:RentalSettled').digest().subarray(0,8),
    Buffer.from(getRentalSettledEncoder().encode({contract,rentalState,ownerEarned:5n,escrowRemaining:10n,isFinal:false}))]);
  const settlementLogs = [logs[0], `Program data: ${settlement.toString('base64')}`, logs[2]];
  let isPayment = false;
  const settings = { ...DEFAULT_SETTINGS, walletAddress: borrower, playerProfile: profile, rpcUrl: 'https://bonus-evidence.test' };
  const entry = { lcfs: true, contractAddress: contract, requestedDurationSeconds: 3 * 86_400 };
  const mapped = { reservationBidAtlas: 10, minimumDurationSeconds: 86_400 };
  let signatures = [legacySignature];
  let borrowerIndex = [legacySignature];
  const reads: string[] = [];
  let unavailable = '';
  globalThis.fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === 'getSignaturesForAddress') {
      assert.ok([rentalState,borrower].includes(params[0]));
      const list = params[0] === rentalState ? signatures : borrowerIndex;
      return Response.json({jsonrpc:'2.0', id, result: list.slice(0,params[1].limit)
        .map((signature,i) => ({signature,err:null,slot:1000-i}))});
    }
    assert.equal(method, 'getTransaction');
    reads.push(params[0]);
    assert.ok([legacySignature,currentSignature].includes(params[0]), 'no daily settlement reads');
    if (params[0] === legacySignature) assert.equal(params[1].commitment ?? 'finalized','finalized');
    return Response.json({ jsonrpc: '2.0', id,
      result: params[0] !== unavailable ? { slot: 1, blockTime: 497, meta: { err: null, logMessages: isPayment && params[0] === currentSignature ? settlementLogs : logs } } : null });
  };
  const intent = { contract, borrower, currency: 'Atlas', amount: 10 } as const;
  const verify = (cutoff = 970_000) => verifyBonusReservation({
    queuedRental: { address: rentalState, data },
  } as unknown as ContractSnapshot, mapped, entry, settings, directory, history, cutoff);

  recordBidIntent(history, profile, { ...intent, signature: legacySignature });
  assert.equal((await verify()).verified, true);
  assert.equal((await verify(490_000)).verified, false);
  for (const days of [24,93]) {
    const fees = Array.from({length:days},(_,i) => '3'.repeat(84)+(i+1).toString().replaceAll('0','A'));
    signatures = [...fees,legacySignature];
    reads.length = 0;
    assert.equal((await verify()).verified,true);
    assert.deepEqual(reads,[legacySignature]);
  }
  borrowerIndex = [];
  assert.deepEqual(await verify(),{verified:false,reason:'Borrower history does not cover the recorded Bonus bid'});
  signatures = [currentSignature,...signatures];
  borrowerIndex = [currentSignature,legacySignature];
  assert.deepEqual(await verify(),{verified:false,reason:'A newer reservation replaced the recorded Bonus bid'});
  isPayment = true;
  assert.equal((await verify()).verified,true,'a shared settlement is not a newer bid');
  isPayment = false;
  unavailable = currentSignature;
  assert.deepEqual(await verify(),{verified:false,reason:'Cannot verify a newer reservation transaction'});
  unavailable = '';
  await savePendingBonusBid(directory, borrower, contract, { signature: currentSignature, lastValidBlockHeight: '42' });
  assert.equal((await verify(490_000)).verified, true, 'the persisted Bonus pending signature identifies the older format too');
  recordBidIntent(history, profile, { ...intent, signature: currentSignature, source: 'lcfs' });
  assert.equal((await verify()).verified, false);
  signatures = [legacySignature];
  data.escrow++;
  assert.deepEqual(await verify(),{verified:false,reason:'Recorded Bonus bid differs from the current reservation'});
  data.escrow--;
  data.endTime = data.startTime + BigInt(entry.requestedDurationSeconds);
  assert.equal((await verify()).verified, false, 'an already-correct duration is protected');
});
