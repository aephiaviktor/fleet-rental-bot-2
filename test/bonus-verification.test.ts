import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createBonusVerification } from '../src/bonus-verification.js';
import { executeLcfsAttempt } from '../src/lcfs.js';
import { DEFAULT_SETTINGS } from '../src/settings-store.js';

const end = 1798433612000;
const day = 86400;
const entry = { id:'test', contractAddress:'fleet', label:'test', requestedDurationSeconds:24*day,
  maximumRentalRateAtlasPerDay:8820, maximumReservationBidAtlas:24000, canSafelyOperate:true, enabled:true,
  lcfs:true, comment:'', estimatedNetValueAtlas:null };
const settings = { ...DEFAULT_SETTINGS, useHeliusSender:true, walletAddress:'ours', playerProfile:'profile' };
const mapped = { reservationsAllowed:true, minimumDurationSeconds:5*day, maximumDurationSeconds:24*day,
  rentalRateAtlasPerDay:8820, activeRentalEndsAtMs:end, reservationCurrency:'ATLAS' as const, reservationDefender:'ours',
  reservationIdentity:'short', reservationBidAtlas:8820, reservationBidPoints:null, minimumTakeoverBidPoints:null,
  minimumTakeoverBidAtlas:9702, projectedExpiryTakeoverBidAtlas:9702, reservationCreatedAtMs:1000,
  fleetWeight:1, basePointsPerDay:1, effectivePointsPerDay:1 };
const raw = { queuedRental:{address:'queue'} } as never;
const load = async () => ({ entry, settings, mapped, raw });

test('soonyoung1 renewal retries a timeout, RPC error and incomplete history then replaces once at T-5', async t => {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:end-121000 });
  const calls:number[] = [];
  const details:string[] = [];
  const proof = createBonusVerification(end-30000, async (_, stage) => {
    calls.push(end-Date.now());
    stage('borrower history page 2');
    if (calls.length === 1) return new Promise<never>(() => {});
    if (calls.length === 2) throw new Error('HTTP 429 https://private.test/?api-key=secret');
    if (calls.length === 3) return { verified:false, reason:'Missing history', retryable:true };
    return { verified:true };
  }, info => details.push(info.result));
  proof.schedule(load);
  for (const ms of [1000,15000,15000,30000,30000]) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  proof.cancel();
  let now = Date.now();
  const sent:number[] = [];
  const result = await executeLcfsAttempt(entry,settings,'mock',undefined,{
    now:()=>now, waitUntil:async target=>{now=target;}, fetchBundle:async()=>({raw,mapped}),
    bonusMaximumBidAtlas:24000, resolveOwnedWallets:async()=>['ours'],
    verifyShortBonusReservation: async () => (await proof.check(load))!,
    simulateBonusReplacement:async()=>true, loadBalance:async()=>221382, recordPendingFunding:()=>{},
    build:async ({plan})=>{
      assert.equal(plan.kind,'ready');
      assert.equal(plan.requestedDurationSeconds,24*day);
      assert.equal(plan.bidAtlas,9702);
      return [];
    },
    prepareTransaction:async()=>'mock', submitPrepared:async()=>{sent.push(end-now);return 'mock';},
    monitorAfterPrimary:true, monitorIntervalMs:1000,
  },end);
  assert.deepEqual(calls,[120000,90000,60000,30000]);
  assert.match(details[0],/borrower history page 2.*15000 ms/);
  assert.match(details[1],/429/);
  assert.doesNotMatch(JSON.stringify(details),/secret|private/);
  assert.equal(result.kind,'submitted');
  assert.deepEqual(sent,[5000]);
});

test('early success stops retries and is bound to the exact queue, profile and requested duration', async t => {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:end-121000 });
  let calls = 0;
  const proof = createBonusVerification(end-30000, async () => { calls++; return {verified:true}; },()=>{});
  proof.schedule(load);
  t.mock.timers.tick(1000);
  await setImmediate();
  t.mock.timers.tick(90000);
  await setImmediate();
  assert.ok((await proof.check(load))?.verified);
  assert.equal(calls,1);
  await proof.check(async()=>({...await load(),mapped:{...mapped,reservationIdentity:'new'}}));
  await proof.check(async()=>({...await load(),settings:{...settings,playerProfile:'new'}}));
  await proof.check(async()=>({...await load(),entry:{...entry,requestedDurationSeconds:10*day}}));
  assert.equal(calls,4);
});

test('permanent mismatches and cancelled timers do not trigger early retries', async t => {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:end-121000 });
  let calls = 0;
  const make = () => createBonusVerification(end-30000, async () => {
    calls++; return {verified:false, reason:'A newer reservation replaced the recorded Bonus bid'};
  },()=>{});
  const cancelled = make();
  cancelled.schedule(load);
  cancelled.cancel();
  make().schedule(load);
  for (const ms of [1000,30000,30000]) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  assert.equal(calls,1);
});

test('Electron verifies before recording the attempt and reuses the result during normal LCFS preparation', async t => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const lcfs = await import('../src/lcfs.js');
  const main = await readFile('electron/main.cjs','utf8');
  const source = main.slice(main.indexOf('async function scheduleLcfsAttempts('),main.indexOf('async function readSecureDocument('))
    .replace("import('@solana/kit')",'({})');
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:end-121000 });
  const calls:string[] = [];
  const watchlist = {entries:[entry]};
  const config = {...settings, hotWalletSecret:'mock'};
  const modules = {
    lcfs: {...lcfs, executeLcfsAttempt: async (_entry:unknown,_config:unknown,_key:unknown,_now:unknown,
      deps:{verifyShortBonusReservation: (a:unknown,b:unknown)=>Promise<{verified:boolean}>}) => {
      const result = await deps.verifyShortBonusReservation(raw,mapped);
      calls.push(result.verified ? 'verified' : 'missing');
      return {kind:'blocked',reason:'test finished'};
    }},
    'bonus-verification':{createBonusVerification},
    'bonus-bid-evidence':{verifyBonusReservation:async()=>{ calls.push('history'); return {verified:true}; }},
    'lcfs-diagnostics':{appendLcfsDiagnostic:async()=>{}},
    'bonus-store':{loadBonusSettings:async()=>({rules:[{contractAddress:'fleet',maximumBidAtlas:24000}]})},
    'watchlist-store':{loadWatchlist:async()=>watchlist},
    'protocol-snapshot':{loadRawContractSnapshot:async()=>raw,mapContractSnapshot:()=>mapped},
    'rpc-fetch-limiter':{withUrgentRpcPriority:(_:unknown,run:()=>unknown)=>run()},
  };
  const schedule = runInNewContext(source+'\nscheduleLcfsAttempts',{
    Date,setTimeout,clearTimeout,lcfsTimers:new Map(),app:{getPath:()=>'',getVersion:()=>''}, INSTANCE:{instance:'MUD'},
    historyDatabasePath:()=>'',watchlistPath:()=>'',sharedDatabasePath:()=>'',emitLcfsStatus(){},
    loadRuntimeSettings:async()=>config,requireAephiaAccess:async()=>{},readLcfsState:async()=>({attempts:[]}),
    domainModule:async(name:keyof typeof modules)=>modules[name],
    recordLcfsAttempt:async(_:string,status:string)=>{calls.push(status); return true;},
  });
  await schedule(watchlist,config,[{id:entry.id,ok:true,row:{snapshot:mapped,position:{status:'defending'}}}]);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.deepEqual(calls,['history']);
  t.mock.timers.tick(90000);
  await setImmediate();
  assert.deepEqual(calls,['history','started','verified','blocked']);
});
