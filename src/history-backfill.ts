import {createRequire} from 'node:module';
import {getBase58Encoder} from '@solana/kit';
import {DatabaseSync} from 'node:sqlite';
import {NEXT_GEN_SRSLY_PROGRAM_ID} from './model.js';
import {readRentalHistory, type RentalHistoryRow} from './rental-history.js';
import {rentalSdk} from './rental-sdk.js';
import {earningsEvidence, type EarningsEvidence} from './atlas-earnings.js';
const require=createRequire(import.meta.url);
const audit=require('@sly-rentals/core/audit') as typeof import('@sly-rentals/core/audit');
const core=require('@sly-rentals/core/codama') as typeof import('@sly-rentals/core/codama');
export function decodeAcceptedRentals(tx:any, signature:string, profile:string, wallets:string[]=[]):RentalHistoryRow[]{
 if(!tx?.meta || tx.meta.err!==null || !Number.isSafeInteger(tx.blockTime) || tx.blockTime<=0)return [];
 const message=tx.transaction?.message;if(!message)return [];
 const keys=[...(message.accountKeys||[]),...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])].map(x=>typeof x==='string'?x:x.pubkey);
 const instructions=[...(message.instructions||[]),...(tx.meta.innerInstructions||[]).flatMap((g:any)=>g.instructions||[])];
 const rows:RentalHistoryRow[]=[];
 for(const ix of instructions){
  if(keys[ix.programIdIndex]!==NEXT_GEN_SRSLY_PROGRAM_ID || !ix.data)continue;
  const bytes=getBase58Encoder().encode(ix.data);
  if(!core.ACCEPT_RENTAL_DISCRIMINATOR.every((b,i)=>bytes[i]===b))continue;
  // SDK 5.4.0: 26 fixed accounts, then borrower profile as first SAGE remaining account.
  if(ix.accounts?.length<31)throw new Error('Unsupported acceptRental account layout');
  const accounts=ix.accounts.map((i:number)=>keys[i]);if(accounts[26]!==profile)continue;
  const data=core.getAcceptRentalInstructionDataDecoder().decode(bytes);
  const start=tx.blockTime*1000,end=start+Number(data.duration)*1000;
  if(!Number.isSafeInteger(end)||end<=start)throw new Error('Invalid historical rental duration');
  rows.push({id:accounts[7],contract:accounts[6],borrower:accounts[0],fleet:accounts[4],signature,start,end,rate:null,rentTotal:null,bid:0,currency:'Unknown',bidSource:'direct-accept',observedAt:Date.now(),status:end>Date.now()?'Active':'Completed',startEstimated:true});
 }
 const events=audit.parseAnchorEvents(tx.meta.logMessages||[],NEXT_GEN_SRSLY_PROGRAM_ID,BigInt(tx.slot||0),signature);
 // Automatic promotion emits RentalAccepted without an AcceptRental instruction.
 // Only explicitly resolved profile wallets may authorize event-only rows.
 for(const event of events){
  if(event.type!=='RentalAccepted' || !keys.includes(profile) || !wallets.includes(event.borrower) || rows.some(r=>r.id===event.rentalState))continue;
  const start=Number(event.startTime)*1000,end=Number(event.endTime)*1000;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<=0||end<=start)continue;
  rows.push({id:event.rentalState,contract:event.contract,borrower:event.borrower,signature,start,end,rate:null,rentTotal:null,bid:null,currency:null,observedAt:Date.now(),status:end>Date.now()?'Active':'Completed'});
 }
 for(const row of rows){
  const accepted=events.find(e=>e.type==='RentalAccepted' && e.rentalState===row.id && e.contract===row.contract && e.borrower===row.borrower);
  if(accepted?.type==='RentalAccepted'){
   row.start=Number(accepted.startTime)*1000;row.end=Number(accepted.endTime)*1000;
   row.rate=Number(accepted.rate)/1e8;row.rentTotal=row.rate*(row.end-row.start)/86400000;
   row.startEstimated=false;row.status=row.end>Date.now()?'Active':'Completed';
  }
 }
 return rows;
}
/** RentalClosed awards use 1e8 base units per point. */
export function applyClosedRental(rows:RentalHistoryRow[],event:any,at:number,signature:string):boolean {
 if(event.type!=='RentalClosed' || typeof event.pointsAwarded!=='bigint' || event.pointsAwarded<0n || event.pointsAwarded>BigInt(Number.MAX_SAFE_INTEGER))return false;
 const candidates=rows.filter(r=>r.id===event.rentalState && r.contract===event.contract && r.borrower===event.borrower && r.start<at).sort((a,b)=>b.start-a.start);
 const row=candidates[0];
 if(!row || row.end>at)return false; // Cannot safely assign early-cancellation rewards without the cancellation event.
 row.pointsEarned=Number(event.pointsAwarded)/1e8;row.pointsSignature=signature;return true;
}
async function historyRpc(rpcUrl:string,method:string,params:unknown[]){
  const response=await fetch(rpcUrl,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw new Error(`History RPC HTTP ${response.status}`);
  const result=await response.json() as any;if(result.error)throw new Error(result.error.message);return result.result;
}

export async function backfillRentals(file:string,profile:string,wallets:string[],rpcUrl:string,forceCompleted=false):Promise<void>{
 const history=readRentalHistory(file,profile); // Initialize the per-instance database.
 const db=new DatabaseSync(file);
 db.exec('CREATE TABLE IF NOT EXISTS history_close_events(profile TEXT, signature TEXT, rental TEXT, at INTEGER, payload TEXT, PRIMARY KEY(profile,signature,rental))');
 db.exec('CREATE TABLE IF NOT EXISTS history_evidence(profile TEXT,signature TEXT,idx INTEGER,payload TEXT,PRIMARY KEY(profile,signature,idx))');
 db.exec('CREATE TABLE IF NOT EXISTS history_intents(profile TEXT,signature TEXT,payload TEXT,PRIMARY KEY(profile,signature))');
 db.exec('CREATE TABLE IF NOT EXISTS history_cursor(profile TEXT, wallet TEXT, signature TEXT, PRIMARY KEY(profile,wallet))');
 const sdk=rentalSdk();
 const rpc = (method:string,params:unknown[]) => historyRpc(rpcUrl,method,params);
 try{
 const targets=new Map<string,string>();
 for(const wallet of new Set(wallets))targets.set(wallet,await sdk.deriveBorrowerState(wallet,NEXT_GEN_SRSLY_PROGRAM_ID));
 // A rental may be accepted by a keeper/other signer. Its own account is a reliable read-only history index.
 // A rental address can be reused. Only throttle it if every known cycle has ended.
 db.exec('CREATE TABLE IF NOT EXISTS completed_rental_scan(profile TEXT, rental TEXT, checked INTEGER, PRIMARY KEY(profile,rental))');
 const lastScan=db.prepare('SELECT checked FROM completed_rental_scan WHERE profile=? AND rental=?');
 const markScanned=db.prepare('INSERT OR REPLACE INTO completed_rental_scan VALUES(?,?,?)');
 const now=Date.now();
 const ends=new Map<string,number>();
 for(const row of history) ends.set(row.id,Math.max(ends.get(row.id) ?? 0,row.end));
 const completed=new Set<string>();
 for(const [id,end] of ends){
  const key='rental:'+id;
  if(end<=now){
   const checked=Number(lastScan.get(profile,id)?.checked);
   if(!forceCompleted && checked>=end && checked<=now && now-checked<86_400_000)continue;
   completed.add(key);
  }
  targets.set(key,id);
 }
 for(const [wallet,pda] of targets){
  // Versioned cursors force one replay of transactions consumed by older decoders.
  const cursorKey=`events-v2:${wallet}`;
  const cursor=db.prepare('SELECT signature FROM history_cursor WHERE profile=? AND wallet=?').get(profile,cursorKey)?.signature;
  const signatures:any[]=[];let before:string|undefined;let complete=false;
  for(let page=0;page<10;page++){
   const batch=await rpc('getSignaturesForAddress',[pda,{limit:100,commitment:'confirmed',...(before?{before}:{}),...(cursor?{until:cursor}:{})}]);
   if(!Array.isArray(batch))throw new Error('Invalid history signature response');
   signatures.push(...batch);if(batch.length<100){complete=true;break;}before=batch.at(-1).signature;
  }
  if(!complete)throw new Error('History scan limit reached; cursor preserved');
  const evidence:HistoryEvidence[]=[];const rows:RentalHistoryRow[]=[];const closes:{event:any;at:number;signature:string}[]=[];
  for(const item of signatures){if(item.err)continue;const tx=await rpc('getTransaction',[item.signature,{encoding:'json',commitment:'confirmed',maxSupportedTransactionVersion:0}]);if(!tx)throw new Error('Historical transaction unavailable; cursor preserved');evidence.push(...historyEvidence(tx,item.signature));rows.push(...decodeAcceptedRentals(tx,item.signature,profile,wallets));if(tx.meta?.err===null && Number.isSafeInteger(tx.blockTime)){for(const event of audit.parseAnchorEvents(tx.meta.logMessages||[],NEXT_GEN_SRSLY_PROGRAM_ID,BigInt(tx.slot||0),item.signature)){if(event.type==='RentalClosed')closes.push({event,at:tx.blockTime*1000,signature:item.signature});}}}
  db.exec('BEGIN');try{
   for(const e of evidence)db.prepare('INSERT OR REPLACE INTO history_evidence VALUES (?,?,?,?)').run(profile,e.signature,e.index,JSON.stringify(e,(_k,v)=>typeof v==='bigint'?v.toString():v));
   for(const row of rows){
    // Block time is an estimate: merge with observed chain timestamps within 60s, never overwrite richer account data.
    const existing=db.prepare('SELECT start,payload FROM rental_history WHERE profile=? AND id=? AND ABS(start-?)<=60000').all(profile,row.id,row.start).find(r=>JSON.parse(String(r.payload)).borrower===row.borrower);
    const prior=existing?JSON.parse(String(existing.payload)):null;
    const merged=prior?{...row,...prior,signature:row.signature,fleet:row.fleet}:row;
    if(!prior?.bidSource){merged.bid=row.bid;merged.currency=row.currency;merged.bidSource=row.bidSource;}
    if(prior && row.rate!==null && prior.rate==null){merged.rate=row.rate;merged.rentTotal=row.rentTotal;}
    if(prior?.startEstimated && !row.startEstimated){
     db.prepare('DELETE FROM rental_history WHERE profile=? AND id=? AND start=?').run(profile,row.id,prior.start);
     merged.start=row.start;merged.end=row.end;merged.startEstimated=false;
    }
    db.prepare('INSERT INTO rental_history VALUES (?,?,?,?) ON CONFLICT(profile,id,start) DO UPDATE SET payload=excluded.payload').run(profile,row.id,merged.start,JSON.stringify(merged));
   }
   for(const close of closes)db.prepare('INSERT OR IGNORE INTO history_close_events VALUES (?,?,?,?,?)').run(profile,close.signature,close.event.rentalState,close.at,JSON.stringify(close.event,(_key,value)=>typeof value==='bigint'?value.toString():value));
   // Include newly inserted rows in this transaction, avoiding a separate connection's snapshot.
   const current=db.prepare('SELECT payload FROM rental_history WHERE profile=?').all(profile).map(r=>JSON.parse(String(r.payload))) as RentalHistoryRow[];
   for(const raw of db.prepare('SELECT * FROM history_close_events WHERE profile=? ORDER BY at').all(profile)){
    const event=JSON.parse(String(raw.payload));event.pointsAwarded=BigInt(event.pointsAwarded);
    applyClosedRental(current,event,Number(raw.at),String(raw.signature));
   }
   const allEvidence=db.prepare('SELECT payload FROM history_evidence WHERE profile=?').all(profile).map(r=>JSON.parse(String(r.payload)));
   const intents=db.prepare('SELECT payload FROM history_intents WHERE profile=?').all(profile).map(r=>JSON.parse(String(r.payload)));
   applyBidEvidence(current,allEvidence,intents);
   for(const row of current)db.prepare('UPDATE rental_history SET payload=? WHERE profile=? AND id=? AND start=?').run(JSON.stringify(row),profile,row.id,row.start);
   if(signatures.length)db.prepare('INSERT INTO history_cursor VALUES (?,?,?) ON CONFLICT(profile,wallet) DO UPDATE SET signature=excluded.signature').run(profile,cursorKey,signatures[0].signature);
   if(completed.has(wallet))markScanned.run(profile,pda,now);
   db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
 }}finally{db.close();}
}

export interface HistoryEvidence extends EarningsEvidence {event:any;slot:number;index:number;at:number;signature:string;keys:string[];}
export function historyEvidence(tx:any,signature:string):HistoryEvidence[]{
 if(tx?.meta?.err!==null || !Number.isSafeInteger(tx.blockTime))return [];
 const keys=[...(tx.transaction?.message?.accountKeys||[]),...(tx.meta.loadedAddresses?.writable||[]),...(tx.meta.loadedAddresses?.readonly||[])].map(x=>typeof x==='string'?x:x.pubkey);
 const events=audit.parseAnchorEvents(tx.meta.logMessages||[],NEXT_GEN_SRSLY_PROGRAM_ID,BigInt(tx.slot||0),signature);
 const earnings=earningsEvidence(tx,keys,events);
 return events.map((event,index)=>({event,slot:Number(tx.slot||0),index,at:tx.blockTime*1000,signature,keys,...earnings[index]}));
}
/** Replay queue lifecycle, require the promoted queue account in the acceptance transaction.
 * A borrower/contract match alone is not enough: displaced/consumed reservations are removed.
 */
export function applyBidEvidence(rows:RentalHistoryRow[],events:HistoryEvidence[],intents:any[]):void{
 const pending=new Map<string,HistoryEvidence>();
 for(const evidence of [...events].sort((a,b)=>a.slot-b.slot || a.signature.localeCompare(b.signature) || a.index-b.index)){
  const e=evidence.event;
  if(e.type==='ReservationPlaced'){pending.set(e.rentalState,evidence);continue;}
  if(e.type==='ReservationKnockedOff'){pending.delete(e.rentalState);continue;}
  if(e.type==='RentalCancelled'){pending.delete(e.rentalState);continue;}
  if(e.type==='ContractClosed'||e.type==='ContractCreated'){
   for(const [id,p] of pending)if(p.event.contract===e.contract)pending.delete(id);
   continue;
  }
  if(e.type!=='RentalAccepted')continue;
  const candidates=[...pending.values()].filter(p=>(p.slot<evidence.slot || p.signature===evidence.signature) && p.event.contract===e.contract && p.event.borrower===e.borrower && String(p.event.escrow)===String(e.escrow) && evidence.keys.includes(p.event.rentalState));
  const row=rows.find(r=>r.id===e.rentalState && r.borrower===e.borrower && r.contract===e.contract && r.start===Number(e.startTime)*1000);
  if(candidates.length===1 && row){
   const p=candidates[0],atlas=Number(p.event.bidAtlas)/1e8,points=Number(p.event.bidPoints)/1e8;
   if(Number.isFinite(atlas)&&Number.isFinite(points)&&atlas>=0&&points>=0&&!(atlas>0&&points>0)){
    row.bid=atlas||points;row.currency=atlas>0?'Atlas':points>0?'Points':'Unknown';
    row.bidSignature=p.signature;row.bidSource='reservation';
    const intent=intents.find(i=>i.signature===p.signature && i.borrower===row.borrower && i.contract===row.contract && i.amount===row.bid && ['Atlas','Points'].includes(i.currency));
    if(row.bid===0 && intent){row.currency=intent.currency;row.bidSource='local-intent';}
   }
  }
  // An acceptance consumes the pending queue for this contract, even for another borrower.
  for(const [id,p] of pending)if(p.event.contract===e.contract)pending.delete(id);
 }
}

const missingEarningsEvidence = new Map<string, number>();
const EARNINGS_PROOF_BATCH = 24;

/** Upgrade only relevant saved events. Preserve the regular rental-history cursors. */
export async function backfillEarningsEvidence(file: string, profile: string, wallets: string[], rpcUrl: string): Promise<void> {
  readRentalHistory(file, profile);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='history_evidence'").get();
    if (!exists) return;
    const stored = db.prepare('SELECT payload FROM history_evidence WHERE profile=?').all(profile)
      .map(row => JSON.parse(String(row.payload)) as HistoryEvidence);
    // Recover old delegates when a saved placement itself identifies this profile.
    const owned = new Set(wallets);
    for (const e of stored) {
      if (e.event.type === 'ReservationPlaced' && (e.reservationProfile === profile || (e.reservationProfile === undefined && e.keys.includes(profile)))) {
        owned.add(e.event.borrower);
      }
    }
    const toInspect = new Set(stored.filter(e => e.event.type === 'ReservationKnockedOff' && owned.has(e.event.displacedBorrower))
      .map(e => `${e.event.contract}:${e.event.displacedBorrower}`));
    for (const [signature, until] of missingEarningsEvidence) {
      if (until <= Date.now()) missingEarningsEvidence.delete(signature);
    }
    const signatures = new Set<string>();
    for (const e of stored) {
      if (e.event.type === 'ReservationKnockedOff' && e.bonusAtlasUnits === undefined
        && owned.has(e.event.displacedBorrower) && String(e.event.bonus) !== '0') signatures.add(e.signature);
      if (e.event.type === 'ReservationPlaced' && (e.reservationProfile === undefined || e.bidCostLamports === undefined)
        && toInspect.has(`${e.event.contract}:${e.event.borrower}`)) signatures.add(e.signature);
    }
    const update = db.prepare('UPDATE history_evidence SET payload=? WHERE profile=? AND signature=? AND idx=?');
    const pending = [...signatures].filter(signature => !missingEarningsEvidence.has(signature)).slice(0, EARNINGS_PROOF_BATCH);
    for (const signature of pending) {
      let tx: any;
      try { tx = await historyRpc(rpcUrl, 'getTransaction', [signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]); }
      catch { return; } // Retry on the next refresh if the provider is unavailable.
      const verified = historyEvidence(tx, signature);
      if (!verified.length) {
        missingEarningsEvidence.set(signature, Date.now() + 5 * 60_000);
        continue;
      }
      // Match event identity before adding proofs to evidence decoded by an earlier SDK.
      const older = stored.filter(item => item.signature === signature);
      for (const item of older) {
        const matches = verified.filter(e => e.event.type === item.event.type && e.event.contract === item.event.contract
          && e.event.rentalState === item.event.rentalState && e.event.borrower === item.event.borrower
          && e.event.displacedBorrower === item.event.displacedBorrower && e.event.newBorrower === item.event.newBorrower
          && String(e.event.bonus) === String(item.event.bonus) && String(e.event.refund) === String(item.event.refund)
          && String(e.event.bidAtlas) === String(item.event.bidAtlas) && String(e.event.bidPoints) === String(item.event.bidPoints)
          && String(e.event.escrow) === String(item.event.escrow));
        if (matches.length !== 1) continue;
        const { bonusAtlasUnits, reservationProfile, bidCostLamports } = matches[0];
        update.run(JSON.stringify({ ...item, bonusAtlasUnits, reservationProfile, bidCostLamports }), profile, signature, item.index);
      }
      missingEarningsEvidence.set(signature, Date.now() + 5 * 60_000);
    }
  } finally { db.close(); }
}
