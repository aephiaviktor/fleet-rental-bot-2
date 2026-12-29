import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { address, getProgramDerivedAddress, getAddressDecoder, getAddressEncoder } from '@solana/kit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaults, firstMatch, validateStrategy, type Metrics, type Rule } from '../src/snipper-rules.js';
import { claim, openStrategyStore, saveStrategy, strategyFor } from '../src/snipper-store.js';
import { DEFAULT_SETTINGS, validateSettings } from '../src/settings-store.js';
import { shipCatalog, cacheShipCatalog, prepareAccept, empty, decodeRoster, type Config, type Contract } from '../src/snipper-sage.js';
import { ATLAS_MINT } from '../src/funding.js';
import { createSenderTransactionPreparer } from '../src/lcfs.js';
import { rentalSdk } from '../src/rental-sdk.js';
import { createRuleChecker, scanMarket, preview } from '../src/snipper-check.js';
import { listingAt, opportunity, sniperSenderSettings } from '../src/snipper.js';

const key = (n: number) => getAddressDecoder().decode(Buffer.alloc(32,n));
const listing = { owner:key(1), rate:3000, minDays:1, maxDays:24, delay:1 };
const imp: Rule = {on:true, days:24, maxRate:3000, conditions:[{key:'ship',value:'Armstrong IMP'}, {key:'minQty',value:2}]};
const fleet = { crew:true, ships:new Map([['Armstrong IMP',2]]), minCargo:10000 } as Metrics;
const strategy = {...defaults,rules:[imp, {...imp,days:2}]};

const valuation = {on:true, days:12, minimum:1000, ships:[
  {name:'Armstrong IMP',maxRate:3000}, {name:'Armstrong IMP Tap',maxRate:350}, {name:'Armstrong IMP Tip',maxRate:100},
]};

test('No other ship restricts only its valuation and survives JSON transfer', () => {
  const strict = {...valuation,noOtherShips:true};
  const config = validateStrategy({...defaults,valuations:[strict]});
  const mixed = {...fleet,ships:new Map([['Armstrong IMP',2],['Opal Jet',1]])};
  assert.equal(firstMatch(config,listing,fleet)?.days,12);
  assert.equal(firstMatch(config,listing,{...fleet,ships:new Map([['Armstrong IMP',1],['Armstrong IMP Tap',2]])})?.days,12);
  assert.equal(firstMatch(config,listing,mixed),undefined);
  assert.equal(firstMatch(config,listing,{...fleet,ships:undefined}),undefined);
  assert.equal(firstMatch({...config,valuations:[strict,{...valuation,days:2}]},listing,mixed)?.days,2);
  const json = exportSniperRules(config);
  assert.equal(JSON.parse(json).version,2);
  assert.deepEqual(importSniperRules(json).valuations,[{...strict,on:false}]);
  assert.throws(()=>importSniperRules(json.replace('"noOtherShips": true','"noOtherShips": "false"')),/Invalid No other ship/);
});

test('Valuation sums mixed fleets, checks the floor separately and accepts exact boundaries', () => {
  const config = validateStrategy({...defaults,valuations:[valuation]});
  const match = (taps:number,tips:number,rate:number) => firstMatch(config,{...listing,rate},
    {...fleet,ships:new Map([['Armstrong IMP Tap',taps],['Armstrong IMP Tip',tips],['Opal Jet',100]])});
  assert.equal(match(0,1,50),undefined);
  assert.equal(match(3,0,1050)?.days,12);
  assert.equal(match(1,7,1050)?.days,12);
  assert.equal(match(1,7,1050.00000001),undefined);
  assert.equal(match(0,10,5)?.days,12);
  assert.equal(firstMatch(config,listing,{...fleet,crew:false}),undefined);
  assert.equal(firstMatch(config,{...listing,maxDays:11},fleet),undefined);
  assert.equal(firstMatch({...config,maxCost:35999},listing,fleet),undefined);
  assert.equal(firstMatch(config,listing,{...fleet,ships:undefined}),undefined);
});

test('Valuation wins priority and its minimum does not restrict independent custom rules',()=>{
  const fallback:Rule = {...imp,conditions:[{key:'minCargo',value:100}]};
  const config = validateStrategy({...defaults,valuations:[valuation],rules:[fallback]});
  assert.equal(firstMatch(config,listing,fleet)?.days,12);
  assert.equal(firstMatch(config,listing,{...fleet,ships:new Map()})?.days,24);
  assert.throws(()=>validateStrategy({...config,valuations:[{...valuation,minimum:null}]}),/Min fleet/);
  assert.throws(()=>validateStrategy({...config,valuations:[{...valuation,ships:[]}]}),/at least one/);
  assert.throws(()=>validateStrategy({...config,valuations:[{...valuation,ships:[...valuation.ships,valuation.ships[0]]}]}),/one valuation/);
  assert.throws(()=>validateStrategy({...strategy,valuations:[valuation]}),/Custom Rules/);
  const old = JSON.parse(JSON.stringify(strategy));
  delete old.valuations;
  assert.deepEqual(validateStrategy(old),strategy);
});

test('Sniper Strategy defaults off, validates every daily cap and applies first matching rule', () => {
  assert.equal(DEFAULT_SETTINGS.sniperPaused,false);
  assert.equal(validateSettings({...DEFAULT_SETTINGS,useSStrategy:false}).sniperPaused,true);
  assert.equal(validateSettings({...DEFAULT_SETTINGS,useSStrategy:true}).sniperPaused,false);
  assert.deepEqual(defaults, {maxCost:250000,maxRentals:3,sender:true,crew:true,rules:[],valuations:[]});
  assert.equal(firstMatch(validateStrategy(strategy),listing,fleet)?.days,24);
  assert.equal(firstMatch({...strategy,maxCost:6000},listing,fleet)?.days,2);
  assert.equal(firstMatch(strategy,{...listing,rate:3001},fleet),undefined);
  assert.equal(firstMatch(strategy,{...listing,maxDays:1},fleet),undefined);
  assert.equal(firstMatch(strategy,listing,{...fleet,ships:new Map([['Armstrong IMP Tap',9]])}),undefined);
  assert.equal(firstMatch(strategy,listing,{...fleet,crew:false}),undefined);
  const override = validateStrategy({...strategy,rules:[{...imp,conditions:[...imp.conditions,{key:'crew',value:'No'}]}]});
  assert.equal(firstMatch(override,listing,{...fleet,crew:false})?.days,24);
  assert.equal(firstMatch(override,listing,fleet),undefined);
  assert.throws(()=>validateStrategy({...strategy,rules:[{...imp,maxRate:0}]}));
  assert.throws(()=>validateStrategy({...strategy,rules:[{...imp,conditions:[{key:'minQty',value:1}]}]}));
});

test('Single claim across instances, rolling per-profile quota and restart recovery', () => {
  const dir = mkdtempSync(join(tmpdir(),'snipper-test-'));
  const file = join(dir,'shared.db');
  const db = openStrategyStore(file), second = openStrategyStore(file);
  const entry = (n: number) => ({profile:'one',wallet:'wallet',signature:'sig'+n,opportunity:'listing'+n,
    fleet:'test',days:1,rate:1,elapsed:1,height:10n});
  try {
    saveStrategy(db,'one',strategy);
    assert.deepEqual(strategyFor(second,'one'),strategy);
    assert.deepEqual(strategyFor(second,'two'),defaults);
    assert.ok(claim(db,entry(1),3,0));
    assert.equal(claim(second,{...entry(1),signature:'other'},3,1),false);
    assert.ok(claim(second,entry(2),3,2));
    assert.ok(claim(db,entry(3),3,3));
    assert.equal(claim(second,entry(4),3,86400001),false);
    db.prepare("UPDATE snipper_attempts SET status='Rented' WHERE signature='sig1'").run();
    assert.equal(claim(second,entry(4),3,86399999),false);
    assert.ok(claim(second,entry(4),3,86400001));
    assert.ok(claim(db,{...entry(5),profile:'two'},3,4));
    db.prepare("UPDATE snipper_attempts SET status='Failed' WHERE signature='sig2'").run();
    assert.ok(claim(second,entry(6),3,86400002));
  } finally { db.close(); second.close(); rmSync(dir,{recursive:true}); }
});

test('FleetShips quantities must agree with the fleet and use known SAGE addresses',()=>{
  const roster = Buffer.alloc(94);
  createHash('sha256').update('account:FleetShips').digest().copy(roster,0,0,8);
  roster.set(getAddressEncoder().encode(key(1)),9);
  roster.writeUInt32LE(1,41);
  roster.set(getAddressEncoder().encode(key(2)),46);
  roster.writeBigUInt64LE(2n,78);
  const catalog = new Map([[String(key(2)),'Armstrong IMP']]);
  assert.deepEqual(decodeRoster(roster,key(1),catalog,2),fleet.ships);
  assert.throws(()=>decodeRoster(roster,key(1),catalog,1));
  assert.throws(()=>decodeRoster(roster,key(1),new Map(),2));
});

const protocol = {data:{atlasMint:ATLAS_MINT,slyvault:key(7),stardustToAtlas:100000000n}} as unknown as Config;
// Use a recorded SRSLY transaction so the fixture cannot inherit an incorrect SDK default.
const history = JSON.parse(readFileSync('test/fixtures/history/3ZT6.json','utf8'));
const game = address(history.transaction.message.accountKeys.find((k:string)=>k.startsWith('GAME')));
const contract = {address:key(6),data:{gameId:game,fleet:key(5),thread:key(4),
  activeRental:empty,queuedRental:empty,toClose:false,createdAt:1n,staleSince:0n,rate:300000000000n,
  durationMinSeconds:86400n,durationMaxSeconds:2073600n,cancelDelayMin:86400n, owner:key(1)}} as unknown as Contract;

test('Only open listings qualify and one opportunity survives changed prices',()=>{
  assert.deepEqual(listingAt(contract,protocol,5),listing);
  assert.equal(listingAt({...contract,data:{...contract.data,activeRental:key(8)}},protocol,5),null);
  assert.equal(listingAt({...contract,data:{...contract.data,queuedRental:key(8)}},protocol,5),null);
  assert.equal(opportunity(contract),opportunity({...contract,data:{...contract.data,rate:2n}}));
  assert.notEqual(opportunity(contract),opportunity({...contract,data:{...contract.data,staleSince:2n}}));
});

test('Offline Sender Max accept rental fits one packet even with borrower initialization',async t=>{
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const pub = publicKey.export({format:'der',type:'spki'}).subarray(-32);
  const wallet = getAddressDecoder().decode(pub);
  const secret = JSON.stringify([...privateKey.export({format:'der',type:'pkcs8'}).subarray(-32), ...pub]);
  const mock = t.mock.method(globalThis,'fetch',async (_url: string, init: RequestInit)=>{
    const payload = JSON.parse(String(init.body)) as {method:string;id:string};
    assert.equal(payload.method,'getLatestBlockhash');
    return Response.json({jsonrpc:'2.0',id:payload.id,result:{context:{slot:1},value:{blockhash:empty,lastValidBlockHeight:180}}});
  });
  const accept = await prepareAccept(wallet,key(3),1,protocol);
  await assert.rejects(accept({...contract,data:{...contract.data,gameId:key(20)}},24,false),/Contract unavailable/);
  const sign = await createSenderTransactionPreparer({...DEFAULT_SETTINGS,rpcUrl:'https://test.invalid',heliusApiKey:'test',
    walletAddress:wallet,heliusSenderTipSol:0.001},secret);
  for (const initialize of [true,false]) {
    const instructions = await accept(contract,24,initialize);
    assert.ok(instructions.some(ix=>ix.accounts?.some(a=>a.address===game)));
    const signed = await sign(instructions);
    const size = Buffer.from(signed.wire,'base64').length;
    assert.ok(size <= 1232, String(size));
  }
  assert.equal(mock.mock.callCount(),1);
});

import { createRequire } from 'node:module';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { startStrategy } from '../src/snipper.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID as program } from '../src/model.js';
import { MAINNET_SAGE_PROGRAM as sage } from '../src/rental-sdk.js';

for (const mode of ['custom','valuation','both']) test('WebSocket rents once without preflight · '+mode, async t => {
  const require = createRequire(import.meta.url);
  const c = require('@sly-rentals/core/codama');
  const ws = new (require('ws').WebSocketServer)({port:0,host:'127.0.0.1'});
  await once(ws,'listening');
  t.after(()=>ws.close());
  const dir = mkdtempSync(join(tmpdir(),'snipper-loop-'));
  const file = join(dir,'test.db');
  const profile = key(3);
  const db = openStrategyStore(file);
  const rule: Rule = {...imp,conditions:[{key:'minCargo',value:100}]};
  saveStrategy(db,profile,{...strategy,valuations:mode==='custom'?[]:[valuation],
    rules:mode==='valuation'?[]:[rule,rule]});
  const sdk = rentalSdk();
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const pub = publicKey.export({format:'der',type:'spki'}).subarray(-32);
  const wallet = getAddressDecoder().decode(pub);
  const secret = JSON.stringify([...privateKey.export({format:'der',type:'pkcs8'}).subarray(-32), ...pub]);
  const faction = Buffer.concat([Buffer.from([14,149,119,243,145,240,79,227,0]),Buffer.alloc(32,3),Buffer.from([1,0])]);
  const clock = Buffer.alloc(40);
  clock.writeBigInt64LE(BigInt(Math.floor(Date.now()/1000)),32);
  const token = Buffer.alloc(165);
  token.set(getAddressEncoder().encode(ATLAS_MINT as ReturnType<typeof key>));
  token.set(pub,32);
  token[108]=1;
  token.writeBigUInt64LE(10000000000000n,64);
  const fleet = c.getFleetDecoder().decode(Buffer.alloc(431));
  Object.assign(fleet,{faction:1,gameId:contract.data.gameId,ownerProfile:key(12)});
  const [rosterKey] = await getProgramDerivedAddress({programAddress:address(sage),
    seeds:[Buffer.from('FleetShips'),getAddressEncoder().encode(contract.data.fleet)]});
  fleet.fleetShips=rosterKey;
  fleet.shipCounts.total=1;
  const ship = Buffer.alloc(137);
  createHash('sha256').update('account:Ship').digest().copy(ship,0,0,8);
  ship.set(getAddressEncoder().encode(contract.data.gameId),9);
  ship.set(getAddressEncoder().encode(address('GmVKV9W3qZcERxk7hjqwRDcn9Kgtz3XDi7KfFLdGqyaW')),41);
  const roster = Buffer.alloc(94);
  createHash('sha256').update('account:FleetShips').digest().copy(roster,0,0,8);
  roster.set(getAddressEncoder().encode(contract.data.fleet),9);
  roster.writeUInt32LE(1,41);
  roster.set(getAddressEncoder().encode(key(17)),46);
  roster.writeBigUInt64LE(1n,78);
  fleet.stats.miscStats.rentedCrew=4;
  fleet.stats.cargoStats.cargoCapacity=100;
  const bytes = Buffer.concat([createHash('sha256').update('account:Fleet').digest().subarray(0,8),c.getFleetEncoder().encode(fleet)]);
  const account = (owner:string,data:Uint8Array)=>({owner,data:[Buffer.from(data).toString('base64'),'base64'],lamports:1,executable:false,rentEpoch:1,space:data.length});
  const cfg = c.getConfigStateEncoder().encode({...c.getConfigStateDecoder().decode(Buffer.alloc(255)),...protocol.data});
  const listing = account(program,c.getContractStateEncoder().encode({...c.getContractStateDecoder().decode(Buffer.alloc(512)),
    ...contract.data,ownerProfile:key(12)}));
  const accounts = new Map<string,unknown>([
    [await sdk.deriveProfileFaction(profile),account(sdk.MAINNET_ADDRESSES.profileFaction,faction)],
    [await sdk.deriveConfig(),account(program,cfg)],['SysvarC1ock11111111111111111111111111111111',account(empty,clock)]]);
  const methods: string[]=[];
  const messages: string[]=[];
  const sent: unknown[]=[];
  let scanning = false;
  let scanCase = 'normal';
  const legacy = Buffer.from(listing.data[0],'base64').subarray(0,-10);
  legacy.writeUInt32LE(1,8);
  const batches: number[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string, init:RequestInit)=>{
    const {method,params,id} = JSON.parse(String(init.body));
    methods.push(method);
    let value;
    switch(method){
      case 'getAccountInfo': value=accounts.get(params[0]) ?? null; break;
      case 'getProgramAccounts':
        if (params[0]===sage) {
          const other = Buffer.from(ship);
          other.set(getAddressEncoder().encode(key(20)),9);
          return Response.json({jsonrpc:'2.0',id,result:[
            {pubkey:key(17),account:account(sage,ship)}, {pubkey:key(18),account:account(sage,other)}
          ]});
        }
        value=Array.from({length:scanning?51:1},(_,i)=>({pubkey:key(11+i),account:listing}));
        if (scanning) {
          const unsupported=Buffer.from(legacy);
          if (scanCase==='broken') unsupported.writeUInt32LE(2,8);
          value.push({pubkey:key(80),account:account(program,unsupported)});
          if (scanCase==='bare') return Response.json({jsonrpc:'2.0',id,result:value});
        }
        break;
      case 'getLatestBlockhash': value={blockhash:empty,lastValidBlockHeight:200};break;
      case 'getMultipleAccounts':
        if (scanning) {
          batches.push(params[0].length);
          value=params[0].map((k:string)=>account(sage,k===rosterKey?roster:bytes));
          if (scanCase==='partial') value.pop();
          if (scanCase==='missing') value[0]=null;
          if (scanCase==='roster') value[1]=null;
          break;
        }
        value=[account(sage,bytes),account('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',token)];
        if (params[0].includes(rosterKey)) value.push(account(sage,roster));
        break;
      case 'sendTransaction': sent.push(params[1]); return Response.json({jsonrpc:'2.0',id,result:'mock'});
      default: throw Error(method);
    }
    return Response.json({jsonrpc:'2.0',id,result:{context:{slot:12},value}});
  });
  if (mode==='both') {
    scanning=true;
    const settings={rpcUrl:'http://127.0.0.1:'+ws.address().port,playerProfile:profile,walletAddress:wallet};
    const catalog=shipCatalog(settings.rpcUrl);
    assert.deepEqual([...(await catalog)],[[key(17),'Armstrong IMP']]);
    const market = await scanMarket(settings,catalog);
    assert.equal(market.skipped,1);
    const draft={...defaults,valuations:[{...valuation,days:24,on:false}]};
    const result=preview(draft,market);
    assert.equal(result.count,51);
    assert.equal(result.matches[0].total,72000);
    assert.equal(market.fleets.length,51);
    assert.equal(market.fleets[0].metrics.ships?.get('Armstrong IMP'),1);
    assert.deepEqual(batches,[100,2]);
    scanCase='bare';
    assert.equal((await scanMarket(settings,catalog)).fleets.length,51);
    scanCase='missing';
    assert.equal((await scanMarket(settings,catalog)).fleets.length,49);
    scanCase='partial';
    await assert.rejects(scanMarket(settings,catalog),/Fleet batch 1 .*Incomplete RPC response/);
    scanCase='roster';
    await assert.rejects(scanMarket(settings,catalog),/Invalid ship roster for contract/);
    scanCase='broken';
    await assert.rejects(scanMarket(settings,catalog),/Cannot decode contract/);
    await assert.rejects(scanMarket(settings,Promise.reject(new Error('429 https://rpc.invalid/?api-key=SECRET'))),
      (e:Error)=>e.message.includes('SAGE ship catalog') && e.message.includes('rate limit') && !e.message.includes('SECRET'));
    assert.equal(sent.length,0);
    scanning=false;
    methods.length=0;
  }
  const stop = startStrategy(file,{...DEFAULT_SETTINGS,playerProfile:profile,walletAddress:wallet,
    hotWalletSecret:secret,heliusApiKey:'test',rpcUrl:'http://127.0.0.1:'+ws.address().port},()=>true,m=>messages.push(m));
  try {
    async function until(fn:()=>boolean) {
      for(let i=0;i<200 && !fn();i++) await sleep(15);
      assert.ok(fn(),JSON.stringify({messages,methods}));
    }
    await until(()=>ws.clients.size===1);
    const socket=Array.from(ws.clients)[0] as {send:(body:string)=>void};
    socket.send(JSON.stringify({id:1,result:123}));
    await until(()=>messages.some(m=>m.startsWith('Connected')));
    assert.equal(methods.includes('getMultipleAccounts'),false);
    for(const slot of [11,12]) socket.send(JSON.stringify({method:'programNotification',params:{result:{
      context:{slot},value:{pubkey:contract.address,account:listing}}}}));
    await until(()=>sent.length>0);
    assert.deepEqual(sent,[{encoding:'base64',skipPreflight:true,maxRetries:0}]);
    assert.equal(methods.filter(m=>m==='getMultipleAccounts').length,1);
    assert.equal(db.prepare('SELECT days FROM snipper_attempts').get()?.days, mode==='custom'?24:12);
    assert.equal(db.prepare('SELECT status FROM snipper_attempts').get()?.status,'Pending');
  } finally { stop(); db.close(); rmSync(dir,{recursive:true}); }
});

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { exportSniperRules, importSniperRules } from '../src/sniper-transfer.js';
import { preferences } from '../src/snipper.js';

test('Renderer hides the strategy by default and creates ordered ship conditions with a final daily cap', async () => {
  class Element {
    children: Element[] = [];
    hidden = false;
    disabled = false;
    value = '';
    checked = false;
    valueAsNumber = 0;
    label = '';
    textContent = '';
    onclick?: () => void;
    onchange?: () => void;
    oninput?: () => void;
    querySelectorAll() { return []; }
    prepend(...items: Element[]) { this.children.unshift(...items); }
    append(...items: Element[]) { this.children.push(...items); }
    replaceChildren() { this.children = []; }
    add(item:Element) { this.append(item); }
    setAttribute() {}
    addEventListener() {}
  }
  const elements = new Map<string,Element>();
  function $(id:string) {
    if (!elements.has(id)) elements.set(id,new Element());
    return elements.get(id)!;
  }
  const data = preferences(':memory:','mock');
  let file = '';

  const context = {
    window:{fleetRentalBot:{loadSnipper:async()=>data,
      exportSniperRules:async (rows:typeof defaults)=>{file=exportSniperRules(rows);return true;},
      importSniperRules:async ()=>importSniperRules(file),
      checkSniper:async()=>({
      count:0,scanned:2,at:Date.now(),expires:Date.now()+300000,matches:[]})}},
    document:{addEventListener:(_name:string,fn:()=>void)=>fn()},
    $,
    el:(_tag:string,text:string)=>Object.assign(new Element(),{textContent:text}),
    setInterval:()=>{}, Option:class {constructor(public text:string,public value:string){}},
    activeNav:null,
  };
  runInNewContext(readFileSync('ui/snipper.js','utf8'),context);
  runInNewContext('applySnipperSetting({})',context);
  const html=readFileSync('ui/index.html','utf8');
  assert.match(html,/<button id="open-snipper" class=/);
  assert.doesNotMatch(html,/settings-snipper|Use S Strategy/);
  runInNewContext("applySnipperSetting({playerProfile:'mock'})",context);
  assert.ok(!$('open-snipper').hidden);
  await runInNewContext('editSnipper(false)',context);
  file=exportSniperRules({valuations:[valuation],rules:[imp]});
  await $('sniper-import').onclick!();
  assert.equal(data.config.valuations[0].on,false);
  assert.equal(data.config.rules[0].on,false);
  assert.equal($('snipper-save').textContent,'Check rules');
  await runInNewContext('editSnipper(true)',context);
  assert.equal($('snipper-save').textContent,'Save rules');
  data.config.rules[0].on=true;
  await $('sniper-import').onclick!();
  assert.equal(data.config.rules.length,1);
  assert.equal(data.config.rules[0].on,true);
  assert.equal(data.config.valuations.length,1);
  file=exportSniperRules({valuations:[{...valuation,days:2}],rules:[]});
  await $('sniper-import').onclick!();
  assert.equal($('snipper-save').textContent,'Check rules');
  assert.deepEqual(data.config.valuations.map(v=>v.days),[12,2]);
  await $('sniper-export').onclick!();
  assert.equal(importSniperRules(file).valuations.length,2);
  file='invalid';
  await $('sniper-import').onclick!();
  assert.equal(data.config.valuations.length,2);
  assert.match($('snipper-result').textContent,/Invalid JSON/);
  file=exportSniperRules({valuations:[{...valuation,noOtherShips:true}],rules:[]});
  await $('sniper-import').onclick!();
  assert.equal(data.config.valuations[2].noOtherShips,true);
  data.config.rules.length=data.config.valuations.length=0;
  await runInNewContext('editSnipper(false)',context);
  $('snipper-add').onclick!();
  const row = () => $('snipper-rules').children[1].children;
  const fields = () => row()[1].children;
  const field = fields()[0].children[0];
  field.value = 'ship';
  field.onchange!();
  const ship = fields()[0].children[1];
  assert.equal(ship.children[1].label,'XXS');
  ship.value='Armstrong IMP';
  ship.onchange!();
  assert.equal(fields()[1].children[0].value,'');
  const cap=row().at(-1)!;
  cap.valueAsNumber=3000;
  cap.oninput!();
  assert.equal(data.config.rules[0].maxRate,3000);
  assert.equal(data.config.rules[0].conditions[0].value,'Armstrong IMP');
  assert.equal(data.config.rules[0].on,false);
  $('snipper-add-valuation').onclick!();
  const columns = () => $('snipper-valuation').children[0].children.slice(1);
  assert.equal(columns().at(-1)!.children[0].textContent,'Min fleet value/d');
  assert.equal(columns().at(-1)!.children[1].value,'');
  assert.equal(columns()[0].children[1].disabled,true);
  columns().at(-2)!.onclick!();
  const pick = columns()[2].children[1];
  pick.value='Opal Jet';
  pick.onchange!();
  const unitRate=columns()[3].children[1];
  unitRate.valueAsNumber=200;
  unitRate.oninput!();
  const minimum=columns().at(-1)!.children[1];
  minimum.valueAsNumber=500;
  minimum.oninput!();
  assert.equal(columns()[0].children[1].disabled,true);
  assert.equal(row()[0].disabled,true);
  assert.equal($('snipper-save').textContent,'Check rules');
  await runInNewContext('editSnipper(true)',context);
  assert.equal($('snipper-save').textContent,'Save rules');
  assert.equal(row()[0].disabled,false);
  const enable=columns()[0].children[1];
  assert.equal(enable.disabled,false);
  enable.checked=true;
  enable.oninput!();
  const options = (select:Element) => select.children.flatMap(group=>group.children?.map(x=>x.value) ?? []);
  assert.ok(options(fields()[0].children[1]).includes('Armstrong IMP'));
  assert.ok(!options(fields()[0].children[1]).includes('Opal Jet'));
  assert.ok(!fields()[1].children[0].children.some(x=>x.value==='minQty'||x.value==='maxQty'));
  columns().at(-2)!.onclick!();
  assert.equal($('snipper-save').textContent,'Check rules');
  assert.equal(columns()[0].children[1].disabled,true);
  assert.ok(!options(columns()[5].children[1]).includes('Opal Jet'));
  const extra = columns()[5].children[1];
  assert.equal((extra.children[0] as unknown as {text:string}).text,'No other ship');
  extra.value=extra.children[0].value;
  extra.onchange!();
  const rule = data.config.valuations[0];
  assert.equal(rule.noOtherShips,true);
  assert.equal(rule.ships.length,1);
  assert.equal(rule.ships[0].maxRate,200);
  assert.equal(columns()[2].children[1].children[0].value,'');
  assert.equal(columns().at(-3)!.textContent,'No other ship ×');
  columns().at(-3)!.onclick!();
  assert.equal(rule.noOtherShips,undefined);
  assert.equal(columns().at(-1)!.children[0].textContent,'Min fleet value/d');
});

test('Multiple valuations preserve the old rule and choose the first eligible duration',()=>{
  const legacy = JSON.parse(JSON.stringify({...defaults,valuation}));
  delete legacy.valuations;
  assert.deepEqual(validateStrategy(legacy).valuations,[valuation]);
  assert.deepEqual(validateStrategy({...legacy,valuation:{on:false,days:24,ships:[],minimum:null}}).valuations,[]);
  const other = {...valuation,days:2};
  const config = validateStrategy({...defaults,valuations:[valuation,other]});
  assert.equal(firstMatch(config,listing,fleet)?.days,12);
  assert.equal(firstMatch(config,{...listing,maxDays:3},fleet)?.days,2);
  assert.equal(firstMatch({...config,valuations:[other,valuation]},listing,fleet)?.days,2);
});

test('Read-only checks include disabled rows, reuse snapshots and bind activation to the checked settings',async()=>{
  let now=1000, scans=0, catalogs=0;
  const checker=createRuleChecker(async (_settings,catalog)=>{
    scans++;
    await catalog;
    return {at:now,fleets:[{name:'Example',contract:key(1),listing,metrics:fleet}]};
  },cacheShipCatalog(async()=>{catalogs++; return new Map();},()=>now),()=>now);
  const context={rpcUrl:'https://mock.invalid',walletAddress:key(3),playerProfile:key(4)};
  const config={...defaults,valuations:[{...valuation,on:false},{...valuation,on:false,days:3}],
    rules:[{...imp,on:false,conditions:[{key:'minCargo' as const,value:10}]}]};
  const enabled=structuredClone(config);
  enabled.valuations[1].on=true;
  enabled.rules[0].on=true;
  assert.throws(()=>checker.authorize(context,defaults,enabled));
  const result=await checker.check(context,config);
  assert.equal(result.count,1);
  assert.deepEqual(result.matches.map(m=>[m.rule,m.days,m.value,m.total]),[
    ['Valuation 1',12,6000,36000],['Valuation 2',3,6000,9000],['Custom 1',24,null,72000]]);
  assert.ok(config.valuations.every(v=>!v.on));
  assert.deepEqual(checker.authorize(context,defaults,enabled),enabled);
  assert.throws(()=>checker.authorize({...context,playerProfile:key(5)},defaults,enabled));
  assert.throws(()=>checker.authorize(context,defaults,{...enabled,maxCost:400000}));
  assert.throws(()=>checker.authorize(context,defaults,{...enabled,valuations:enabled.valuations.slice().reverse()}));
  const second=await checker.check(context,{...config,maxCost:5000});
  assert.equal(second.cached,true);
  assert.equal(second.count,0);
  assert.equal(scans,1);
  assert.throws(()=>checker.authorize(context,defaults,enabled));
  await checker.check(context,config);
  now+=300000;
  assert.throws(()=>checker.authorize(context,defaults,enabled));
  assert.deepEqual(checker.authorize(context,enabled,config),config);
  await checker.check(context,config);
  assert.equal(scans,2);
  assert.equal(catalogs,1);
  await checker.check({...context,playerProfile:key(5)},config);
  assert.equal(scans,3);
  now+=86400000;
  await checker.check(context,config);
  assert.equal(catalogs,2);
});

test('Incomplete scan cannot be saved as a successful zero-match check and is retried',async()=>{
  let scans=0;
  const checker=createRuleChecker(async()=>{
    if (++scans===1) throw new Error('partial result');
    return {at:Date.now(),fleets:[]};
  },async()=>new Map());
  const context={rpcUrl:'https://mock.invalid',walletAddress:key(3),playerProfile:key(4)};
  await assert.rejects(checker.check(context,strategy),/incomplete/);
  assert.throws(()=>checker.authorize(context,defaults,strategy));
  assert.equal((await checker.check(context,strategy)).count,0);
  assert.deepEqual(checker.authorize(context,defaults,strategy),strategy);
});

test('Sniper JSON copies only ordered rules and never imports activation or profile settings',()=>{
  const config={...defaults,valuations:[valuation],rules:[imp,{...imp,days:2,on:false}],
    walletAddress:key(12),hotWalletSecret:'secret',playerProfile:key(10)};
  const json=exportSniperRules(config);
  const parsed=JSON.parse(json);
  assert.deepEqual(Object.keys(parsed),['format','version','valuations','rules']);
  assert.ok(!json.includes('secret'));
  assert.equal(config.rules[0].on,true);
  parsed.rules[0].on=true;
  parsed.valuations[0].on=true;
  parsed.maxCost=1;
  assert.deepEqual(importSniperRules(JSON.stringify(parsed)),{
    valuations:[{...valuation,on:false}],rules:[{...imp,on:false},{...imp,days:2,on:false}]});
});

test('Sniper JSON rejects malformed, incomplete or incompatible files before merging',()=>{
  const file=JSON.parse(exportSniperRules({valuations:[valuation],rules:[imp]}));
  assert.throws(()=>importSniperRules(' '.repeat(1048577)),/limit/);
  assert.throws(()=>importSniperRules(JSON.stringify({...file,version:3})),/Unsupported/);
  assert.throws(()=>importSniperRules(JSON.stringify({...file,rules:[{...imp,conditions:[]}]})),/condition/);
  file.valuations[0].ships[0].name='Unknown';
  assert.throws(()=>importSniperRules(JSON.stringify(file)),/Choose a ship/);
});

test('Sniper always uses the shared Max tip, including older direct-RPC rules and disabled LCFS', () => {
  const legacy = { ...defaults, sender: false, rules: [imp] };
  assert.equal(validateStrategy(legacy).sender, true);
  const db = openStrategyStore(':memory:');
  try {
    saveStrategy(db, 'profile', legacy);
    assert.deepEqual(strategyFor(db, 'profile'), { ...legacy, sender: true });
  } finally { db.close(); }
  const settings = { ...DEFAULT_SETTINGS, useHeliusSender:false, senderMaxTipSol:0.002, transactionPriorityFeeMicroLamports:3456 };
  const fees = sniperSenderSettings(settings);
  assert.equal(fees.useHeliusSender, true);
  assert.equal(fees.heliusSenderTipSol, 0.002);
  assert.equal(fees.transactionPriorityFeeMicroLamports, 3456);
  assert.equal(settings.useHeliusSender, false);
});
