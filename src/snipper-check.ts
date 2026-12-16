import { address, createSolanaRpc, type Base64EncodedBytes } from '@solana/kit';
import { FACTION_IDS, resolveBonusFaction } from './bonus-strategy.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';
import { rentalSdk } from './rental-sdk.js';
import { listingAt } from './snipper.js';
import { contractDecoder, discriminator, readFleet, rosterAddress, shipCatalog } from './snipper-sage.js';
import { firstMatch, fleetValue, validateStrategy, type Listing, type Metrics, type Strategy } from './snipper-rules.js';

type Context = {playerProfile:string; walletAddress:string; rpcUrl:string};
type Candidate = {name:string; listing:Listing; metrics:Metrics; contract:string};
type Market = {at:number; fleets:Candidate[]};
const fiveMinutes = 300_000;

export async function scanMarket(settings: Context, catalog: Promise<Map<string,string>>): Promise<Market> {
  const {rpcUrl,playerProfile,walletAddress} = settings;
  const rpc = createSolanaRpc(rpcUrl);
  const sdk = rentalSdk();
  const at = Date.now();
  const [faction, protocol, now, contracts, ships] = await Promise.all([
    resolveBonusFaction(playerProfile,rpcUrl), sdk.fetchConfig(rpcUrl), sdk.fetchChainNowSeconds(rpcUrl),
    rpc.getProgramAccounts(address(NEXT_GEN_SRSLY_PROGRAM_ID), {
      commitment:'confirmed', encoding:'base64', withContext:true,
      filters:[{memcmp:{offset:0n,encoding:'base64',bytes:discriminator.toString('base64') as Base64EncodedBytes}}],
    }).send(), catalog,
  ]);
  const available = [];
  for (const {pubkey,account} of contracts.value) {
    const data = contractDecoder.decode(Buffer.from(account.data[0],'base64'));
    if (data.gameId !== sdk.getAddresses().gameId || data.owner === walletAddress || data.ownerProfile === playerProfile) continue;
    const contract = {address:pubkey,data};
    const listing = listingAt(contract,protocol,now);
    if (listing) available.push({contract,listing});
  }
  const fleets: Candidate[] = [];
  for (let start=0; start<available.length; start+=50) {
    const batch = available.slice(start,start+50);
    const keys = (await Promise.all(batch.map(async ({contract}) =>
      [contract.data.fleet, await rosterAddress(contract.data.fleet)]))).flat();
    const {value} = await rpc.getMultipleAccounts(keys,{
      encoding:'base64',commitment:'confirmed',minContextSlot:contracts.context.slot,
    }).send();
    if (value.length !== keys.length) throw new Error('Incomplete batch');
    batch.forEach(({contract,listing},i) => {
      const fleet = readFleet(contract,FACTION_IDS[faction],value[i*2],value[i*2+1],keys[i*2+1],ships);
      if (fleet) fleets.push({...fleet,contract:contract.address,listing});
    });
  }
  return {at,fleets};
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
  return {at:market.at,scanned:market.fleets.length,count:new Set(matches.map(m=>m.contract)).size,matches};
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
      catch {
        if (snapshot===current) snapshot=undefined;
        throw new Error('Market check incomplete. Check your RPC connection and retry.');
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
