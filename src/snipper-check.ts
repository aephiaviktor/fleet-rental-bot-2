import { address, createSolanaRpc, type Base64EncodedBytes } from '@solana/kit';
import { FACTION_IDS, resolveBonusFaction } from './bonus-strategy.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';
import { MAINNET_SAGE_GAME, rentalSdk } from './rental-sdk.js';
import { listingAt } from './snipper.js';
import { contractDecoder, discriminator, readFleet, rosterAddress, shipCatalog } from './snipper-sage.js';
import { firstMatch, fleetValue, validateStrategy, type Listing, type Metrics, type Strategy } from './snipper-rules.js';

type Context = {playerProfile:string; walletAddress:string; rpcUrl:string};
type Candidate = {name:string; listing:Listing; metrics:Metrics; contract:string};
type Market = {at:number; fleets:Candidate[]; skipped?: number};
const fiveMinutes = 300_000;

// Only display controlled diagnostics. Provider messages can contain a private RPC URL.
class CheckFailure extends Error {
  constructor(stage:string, detail:string) {
    super('Market check incomplete · ' + stage + ' · ' + detail);
  }
}

function rpcReason(error:unknown) {
  const message = error instanceof Error ? error.message : '';
  if (/429|rate limit|too many requests/i.test(message)) return 'RPC rate limit reached. Retry shortly.';
  if (/401|403|unauthorized|forbidden/i.test(message)) return 'RPC access denied. Check the provider settings.';
  if (/min(imum)? context slot|node is behind|slot was not reached/i.test(message)) return 'RPC node is behind the market snapshot. Retry shortly.';
  if (/timeout|timed out|abort/i.test(message)) return 'Request timed out. Retry shortly.';
  if (/excluded from account secondary indexes|method not found|not supported/i.test(message)) return 'RPC provider does not support this scan.';
  if (message === 'Empty SAGE ship response') return 'RPC returned no SAGE ship accounts.';
  if (message === 'No Starbased ship accounts') return 'No valid ship accounts for the Starbased game.';
  if (/SAGE ship catalog unavailable/.test(message)) return 'No recognized SAGE ships returned.';
  return 'Could not load data. Retry the check.';
}

async function stage<T>(name:string,request:Promise<T>) {
  try { return await request; }
  catch (error) { throw new CheckFailure(name,rpcReason(error)); }
}

const fleetErrors = new Set(['Missing fleet','Invalid fleet','Fleet mismatch','Invalid ship roster',
  'FleetShips account mismatch','Incomplete ship roster','Unrecognized SAGE ship','Ship count mismatch']);

export async function scanMarket(settings: Context, catalog: Promise<Map<string,string>>): Promise<Market> {
  const {rpcUrl,playerProfile,walletAddress} = settings;
  const rpc = createSolanaRpc(rpcUrl);
  const sdk = rentalSdk();
  const at = Date.now();
  const [faction, protocol, now, contracts, ships] = await Promise.all([
    stage('Player faction', resolveBonusFaction(playerProfile,rpcUrl)),
    stage('SRSLY configuration', sdk.fetchConfig(rpcUrl)),
    stage('Chain clock', sdk.fetchChainNowSeconds(rpcUrl)),
    stage('SRSLY contracts', rpc.getProgramAccounts(address(NEXT_GEN_SRSLY_PROGRAM_ID), {
      commitment:'confirmed', encoding:'base64', withContext:true,
      filters:[{memcmp:{offset:0n,encoding:'base64',bytes:discriminator.toString('base64') as Base64EncodedBytes}}],
    }).send()), stage('SAGE ship catalog', catalog),
  ]);
  const available = [];
  let skipped = 0;
  // SRSLY v1 and v2 share a discriminator. Like the SDK, tolerate legacy
  // layouts, but reject malformed current accounts or truncated RPC responses.
  const rows = Array.isArray(contracts) ? contracts as typeof contracts.value : contracts.value;
  if (!Array.isArray(rows) || !rows.length) throw new CheckFailure('SRSLY contracts','No contract data returned.');
  for (const {pubkey,account} of rows) {
    const bytes = Buffer.from(account.data[0],'base64');
    if (!bytes.subarray(0,8).equals(discriminator) || bytes.length < 12 ||
        (account.space != null && Number(account.space) !== bytes.length))
      throw new CheckFailure('SRSLY contracts','Invalid or truncated contract ' + pubkey);
    let data;
    try { data = contractDecoder.decode(bytes); }
    catch {
      if (bytes.readUInt32LE(8) === 1) { skipped++; continue; }
      throw new CheckFailure('SRSLY contracts','Cannot decode contract ' + pubkey);
    }
    if (data.gameId !== MAINNET_SAGE_GAME || data.owner === walletAddress || data.ownerProfile === playerProfile) continue;
    const contract = {address:pubkey,data};
    const listing = listingAt(contract,protocol,now);
    if (listing) available.push({contract,listing});
  }
  if (skipped === rows.length) throw new CheckFailure('SRSLY contracts','No supported contracts returned.');
  const fleets: Candidate[] = [];
  for (let start=0; start<available.length; start+=50) {
    const batch = available.slice(start,start+50);
    const keys = (await Promise.all(batch.map(async ({contract}) =>
      [contract.data.fleet, await rosterAddress(contract.data.fleet)]))).flat();
    const label = 'Fleet batch ' + (start/50+1);
    const {value} = await stage(label,rpc.getMultipleAccounts(keys,{
      encoding:'base64',commitment:'confirmed',minContextSlot:contracts.context?.slot,
    }).send());
    if (!Array.isArray(value) || value.length !== keys.length) throw new CheckFailure(label,'Incomplete RPC response.');
    batch.forEach(({contract,listing},i) => {
      // A closed fleet can disappear between the two confirmed reads.
      if (value[i*2] === null) { skipped++; return; }
      try {
        const fleet = readFleet(contract,FACTION_IDS[faction],value[i*2],value[i*2+1],keys[i*2+1],ships);
        if (fleet) fleets.push({...fleet,contract:contract.address,listing});
      } catch (error) {
        const reason = error instanceof Error && fleetErrors.has(error.message) ? error.message : 'Invalid SAGE data';
        throw new CheckFailure(label, reason + ' for contract ' + contract.address);
      }
    });
  }
  if (available.length && skipped === rows.length) throw new CheckFailure('Fleet data','No readable fleets returned.');
  return {at,fleets,skipped};
}

// Evaluate disabled drafts independently so an earlier rule cannot hide a potential match.
export function preview(config: Strategy, market: Market) {
  const checks = [
    ...config.valuations.map((v,i)=>({label:'Valuation '+(i+1),config:{...config,valuations:[{...v,on:true}],rules:[]}})),
    ...config.rules.map((r,i)=>({label:'Custom '+(i+1),config:{...config,valuations:[],rules:[{...r,on:true}]}})),
  ];
  const matches = market.fleets.flatMap(({listing,name,metrics,contract})=> checks.flatMap(check=>{
    const rule = firstMatch(check.config,listing,metrics);
    if (!rule) return [];
    return [{contract,name,rule:check.label,days:rule.days,rate:listing.rate,total:listing.rate*rule.days,
      value:'ships' in rule ? Number(fleetValue(rule,metrics))/1e8 : null}];
  }));
  return {at:market.at,skipped:market.skipped ?? 0,scanned:market.fleets.length,count:new Set(matches.map(m=>m.contract)).size,matches};
}

function fingerprint(config: Strategy) {
  return JSON.stringify(config,(key,value)=>key==='on'?undefined:value);
}

// Turning off or deleting rules must still work when the RPC is unavailable.
function onlyDisables(saved: Strategy, next: Strategy) {
  const general = (s:Strategy)=>fingerprint({...s,valuations:[],rules:[]});
  if (general(saved)!==general(next)) return false;
  return (['valuations','rules'] as const).every(group=>{
    let i=0;
    const previous=saved[group];
    return next[group].every(rule=>{
      while (i<previous.length) {
        const old=previous[i++];
        if ((!rule.on || old.on) && JSON.stringify({...old,on:false})===JSON.stringify({...rule,on:false})) return true;
      }
      return false;
    });
  });
}

export function createRuleChecker(scan=scanMarket, lookup=shipCatalog, now=Date.now) {
  let snapshot: {key:string; at:number; data:Promise<Market>} | undefined;
  let proof: {key:string; fingerprint:string; expires:number} | undefined;
  const scope = (s:Context)=>JSON.stringify([s.playerProfile,s.walletAddress,s.rpcUrl]);
  let generation=0;
  function reset() { generation++; proof=undefined; }
  return {
    reset,
    async check(settings:Context, input:Strategy) {
      reset();
      const request=generation;
      const config=validateStrategy(input);
      for (const rule of config.valuations) validateStrategy({...config, valuations:[{...rule,on:true}],rules:[]});
      if (config.rules.some(rule=>!rule.conditions.length)) throw new Error('Add a condition to each custom rule');
      const key=scope(settings);
      const at=now();
      const cached=!!snapshot && snapshot.key===key && at-snapshot.at<fiveMinutes;
      if (!snapshot || !cached) {
        snapshot={key,at,data:scan(settings,lookup(settings.rpcUrl))};
      }
      const current=snapshot;
      let market;
      try { market=await current.data; }
      catch (error) {
        if (snapshot===current) snapshot=undefined;
        if (error instanceof CheckFailure) throw error;
        throw new CheckFailure('Market data',rpcReason(error));
      }
      const expires=market.at+fiveMinutes;
      if (generation!==request || now()>=expires) throw new Error('Check expired. Please check again.');
      const result=preview(config,market);
      proof={key,fingerprint:fingerprint(config),expires};
      return {...result,expires,cached};
    },
    authorize(settings:Context, saved:Strategy, input:Strategy) {
      const next=validateStrategy(input);
      if (!onlyDisables(validateStrategy(saved),next) && (!proof || proof.key!==scope(settings) ||
          proof.expires<=now() || proof.fingerprint!==fingerprint(next))) throw new Error('Check rules again before saving.');
      return next;
    },
  };
}

export const ruleChecker = createRuleChecker();
