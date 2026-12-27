import assert from 'node:assert/strict';
import test from 'node:test';
import { bonusDemandContext, diagnoseBonusDemand, lastReservationDemand, periodOutbids } from '../src/bonus-demand.js';
import type { HistoryEvidence } from '../src/history-backfill.js';

const contract = 'contract';
const rentalState = 'active';
const borrower = 'renter';
const close = (seconds = 1_020) => event('RentalClosed', seconds, { rentalState, borrower });
const accepted = (endTime = 1_000) => event('RentalAccepted', 100, { rentalState, borrower, startTime: 100n, endTime: BigInt(endTime) });
const placed = (seconds: number, wallet: string, profile?: string) =>
  event('ReservationPlaced', seconds, { rentalState: 'queue', borrower: wallet }, profile);

function event(type: string, seconds: number, fields: object = {}, reservationProfile?: string | null): HistoryEvidence {
  return { event: { type, contract, signature: 'signature', ...fields }, at: seconds * 1_000, slot: seconds, index: 0, signature: 'signature', keys: [], reservationProfile };
}

test('counts distinct bidder wallets regardless of profile attribution throughout the latest closed rental', () => {
  const entries = [
    placed(1_200, 'next-cycle'),
    close(),
    placed(1_012, 'keeper-delay'),
    placed(1_000, 'upper-bound'),
    placed(999, 'wallet-a', 'profile-a'),
    placed(985, 'wallet-a', 'profile-b'),
    placed(940, 'wallet-b'),
    placed(939, 'early-bidder'),
    placed(100, 'opening-bidder'),
    accepted(),
    placed(99, 'before-start'),
    close(99),
    placed(90, 'older-wallet'),
  ];
  const result = lastReservationDemand(contract, entries);
  assert.equal(result?.wallets, 4);
  assert.deepEqual([result?.start, result?.end, result?.closedAt, result?.closeSignature], [100, 1_000, 1_020, 'signature']);
  assert.deepEqual(result?.bids.map(({ at, wallet, signature }) => [at, wallet, signature]), [
    [100, 'opening-bidder', 'signature'], [939, 'early-bidder', 'signature'],
    [940, 'wallet-b', 'signature'], [985, 'wallet-a', 'signature'], [999, 'wallet-a', 'signature'],
  ]);
  assert.equal(lastReservationDemand(contract, entries.filter(item => item.event.borrower !== 'wallet-b'))?.wallets, 3);
});

test('uses the revised reservation deadline after a rental cancellation', () => {
  assert.equal(lastReservationDemand(contract, [
    close(920), placed(900, 'at-deadline'), placed(897, 'rival-a'),
    event('RentalCancelled', 890, { rentalState, borrower, newEndTime: 900n }),
    placed(841, 'rival-b'), placed(839, 'early-bidder'), accepted(1_200),
  ])?.wallets, 3);
});

test('rejects new contracts and incomplete history and ignores a same-renter handover', () => {
  assert.equal(lastReservationDemand(contract, [placed(999, 'profile-a'), event('ContractCreated', 100)]), null);
  assert.equal(lastReservationDemand(contract, [close(), placed(970, 'profile-a')]), undefined);
  const newRental = event('RentalAccepted', 1_020, { rentalState, borrower, startTime: 1_000n, endTime: 2_000n });
  assert.equal(lastReservationDemand(contract, [close(), newRental, placed(970, 'profile-a'), accepted()])?.wallets, 1);
});

test('reports a verified zero when the completed period is known and has no bids', () => {
  const result = lastReservationDemand(contract, [close(), placed(1_000, 'at-deadline'), accepted(), placed(99, 'before-start')]);
  assert.equal(result?.wallets, 0);
  assert.deepEqual(result?.bids, []);
});

test('separates incomplete history from RPC failures', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const contractAddress = '11111111111111111111111111111111';
  globalThis.fetch = async (_url, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    assert.equal(method, 'getSignaturesForAddress');
    return Response.json({ jsonrpc: '2.0', id, result: [] });
  };
  const empty = await diagnoseBonusDemand('https://demand.test', { contractAddress, revision: 'empty', createdAt: 1 });
  assert.equal(empty.status, 'incomplete-history');
  assert.equal(empty.transactionsScanned, 0);
  globalThis.fetch = async () => new Response(null, { status: 503 });
  const failed = await diagnoseBonusDemand('https://demand.test', { contractAddress, revision: 'error', createdAt: 1 });
  assert.equal(failed.status, 'rpc-error');
});

test('outbids count only distinct-wallet ATLAS takeovers in the rental window', () => {
  const bid = (at:number, borrower:string, bidAtlas:bigint, bidPoints=0n) =>
    event('ReservationPlaced',at,{rentalState:'queue',borrower,bidAtlas,bidPoints});
  const bump = (at:number, displacedBorrower:string, newBorrower:string, newBidAtlas:bigint, newBidPoints=0n) =>
    event('ReservationKnockedOff',at,{rentalState:'queue',displacedBorrower,newBorrower,newBidAtlas,newBidPoints});
  const history = [accepted(),bid(110,'a',1756320000000n),bump(120,'a','b',15000000000000n),
    bid(120,'b',15000000000000n),bump(130,'b','b',16000000000000n),
    bid(130,'b',16000000000000n),bump(140,'b','c',0n,200n),bid(140,'c',0n,200n),
    bump(150,'c','a',100000000n),bid(150,'a',100000000n),bump(1000,'a','b',30000000000000n),close()].reverse();
  assert.deepEqual(periodOutbids(contract,lastReservationDemand(contract,history)!,history),
    {count:1,total:132436.8,maximum:132436.8,closeSignature:'signature'});
});

test('three completed periods keep last-period demand separate and reuse overlapping history',async t=>{
  const {createHash}=await import('node:crypto');
  const {NEXT_GEN_SRSLY_PROGRAM_ID:program}=await import('../src/model.js');
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  const contractAddress='11111111111111111111111111111111';
  const ctx={contractAddress,createdAt:1,revision:'three'};
  const logs=(name:string,size:number,start=0)=>{
    const data=Buffer.alloc(size+8);
    createHash('sha256').update('event:'+name).digest().copy(data,0,0,8);
    if(start){
      data.writeBigInt64LE(BigInt(start),data.length-16);
      data.writeBigInt64LE(BigInt(start+100),data.length-8);
    }
    return 'Program data: '+data.toString('base64');
  };
  const epoch=1790000000;
  let top=400;
  const reads:number[]=[];
  globalThis.fetch=async(_,init)=>{
    const {id,method,params}=JSON.parse(String(init?.body));
    const reply=(result:unknown)=>Response.json({jsonrpc:'2.0',id,result});
    if(method==='getSignaturesForAddress')return reply([top,top-100,top-200,top-300,top-400].map(blockTime=>({
      blockTime:epoch+blockTime,signature:String(blockTime),err:null,slot:blockTime,
    })));
    const blockTime=Number(params[0]);
    reads.push(blockTime);
    return reply({blockTime:epoch+blockTime,slot:blockTime,meta:{err:null,logMessages:[`Program ${program} invoke [1]`,
      logs('RentalClosed',120),logs('RentalAccepted',138,epoch+blockTime),`Program ${program} success`]}});
  };
  const saved=await diagnoseBonusDemand('https://demand.test',ctx);
  assert.ok(saved.status==='verified');
  assert.equal(saved.start,epoch+300);
  assert.deepEqual(saved.outbids?.map(p=>p.closeSignature),['400','300','200']);
  assert.deepEqual(reads,[400,300,200,100]);
  top=500;
  reads.length=0;
  const next=await diagnoseBonusDemand('https://demand.test',{...ctx,revision:'four'},saved);
  assert.ok(next.status==='verified');
  assert.deepEqual(next.outbids?.map(p=>p.closeSignature),['500','400','300']);
  assert.deepEqual(reads,[500,400]);
});

test('demand and outbids only roll over with a new rental or contract', () => {
  const revision = (startTime: number, endTime: number, staleSince: number, createdAt = 1) =>
    bonusDemandContext({
      contract: { address: contract, data: { createdAt, staleSince } },
      activeRental: { data: { borrower, startTime, endTime } },
    } as unknown as Parameters<typeof bonusDemandContext>[0]).revision;
  assert.equal(revision(10, 20, 1), revision(10, 30, 2));
  assert.notEqual(revision(10, 20, 1), revision(20, 30, 1));
  assert.notEqual(revision(10, 20, 1), revision(10, 20, 1, 2));
});
