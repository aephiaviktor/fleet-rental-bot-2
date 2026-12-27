import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { generateKeyPairSync } from 'node:crypto';
import { address, getAddressDecoder, getAddressEncoder, getTransactionDecoder, getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction } from '@solana/kit';
import { claimAtlas, claimInstruction, readClaim } from '../src/atlas-claim.js';
import { DEFAULT_SETTINGS } from '../src/settings-store.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from '../src/model.js';
import { ATLAS_MINT } from '../src/funding.js';

const sdk = createRequire(import.meta.url)('@sly-rentals/core/codama') as typeof import('@sly-rentals/core/codama');

test('Borrower claims return the full refund balance to the signing wallet only', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({format:'der',type:'spki'}).subarray(-32);
  const wallet = getAddressDecoder().decode(pub);
  const secret = Buffer.concat([privateKey.export({format:'der',type:'pkcs8'}).subarray(-32), pub]);
  const settings = { ...DEFAULT_SETTINGS, rpcUrl:'https://mock.invalid', walletAddress:wallet, hotWalletSecret:secret.toString('hex') };
  const load = async () => settings;
  const ix = await claimInstruction(wallet);
  const a = sdk.parseClaimBorrowerInstruction(ix).accounts;
  assert.equal(a.borrower.address,wallet);
  assert.equal(a.payer.address,wallet);
  assert.equal(a.mint.address,ATLAS_MINT);
  assert.equal(ix.programAddress,NEXT_GEN_SRSLY_PROGRAM_ID);
  const state = Buffer.from(sdk.getBorrowerStateEncoder().encode({
    version:1,bump:1,authority:wallet,activeRentals:[],activeRentalCount:0,capturePoints:0n,
    managedTokenAccount:a.borrowerManagedTokenAccount.address,createdAt:0n,updatedAt:0n,
  }));
  const token = Buffer.alloc(165);
  token.set(getAddressEncoder().encode(address(ATLAS_MINT)));
  token.set(getAddressEncoder().encode(a.borrowerState.address),32);
  token[108]=1;
  const units=22114780064000n;
  const account = (owner:string,data:Buffer)=>({owner,data:[data.toString('base64'),'base64'],executable:false,lamports:1,rentEpoch:0});
  let missing=true, simulated=false, failSimulation=false, sends=0, confirmed=false;
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async (url,init)=>{
    assert.match(String(url),/^https:\/\/mock.invalid/);
    const {id,method,params}=JSON.parse(String(init?.body));
    const reply=(result:unknown)=>Response.json({jsonrpc:'2.0',id,result});
    const value=(value:unknown)=>reply({context:{slot:123},value});
    if (method==='getMultipleAccounts') {
      assert.deepEqual(params[0],[a.borrowerState.address,a.borrowerManagedTokenAccount.address]);
      return value(missing?[null,null]:[account(ix.programAddress,state),account(a.tokenProgram.address,token)]);
    }
    if (method==='getLatestBlockhash') return value({blockhash:'1'.repeat(32),lastValidBlockHeight:500});
    if (method==='simulateTransaction') {
      simulated=true;
      return value({err:failSimulation?'AccountNotFound':null});
    }
    if (method==='sendTransaction') {
      assert.ok(simulated);
      sends++;
      const tx=getTransactionDecoder().decode(Buffer.from(params[0],'base64'));
      const msg=getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      assert.equal(msg.instructions.length,2);
      const claim=msg.instructions[1];
      assert.equal(msg.staticAccounts[claim.programAddressIndex],ix.programAddress);
      assert.deepEqual(claim.accountIndices?.map(i=>msg.staticAccounts[i]),ix.accounts.map(x=>x.address));
      assert.deepEqual(Buffer.from(claim.data!),Buffer.from(ix.data));
      return reply(getSignatureFromTransaction(tx));
    }
    if (method==='getSignatureStatuses') return value([confirmed?{confirmationStatus:'confirmed',err:null}:null]);
    if (method==='getBlockHeight') return reply(400);
    throw Error(method);
  };
  assert.equal((await readClaim(settings)).units,'0');
  missing=false;
  const yes=async()=>true;
  assert.match((await claimAtlas(load,yes)).message,/No ATLAS/);
  token.writeBigUInt64LE(units,64);
  token[0]^=1;
  await assert.rejects(readClaim(settings),/Invalid borrower/);
  token[0]^=1;
  assert.equal((await readClaim(settings)).units,String(units));
  assert.match((await claimAtlas(load,async()=>false)).message,/cancelled/);
  let loads=0;
  assert.match((await claimAtlas(async()=>++loads===1?settings:{...settings,playerProfile:'other'},yes)).message,/Settings changed/);
  assert.match((await claimAtlas(load,async()=>{token.writeBigUInt64LE(units+1n,64);return true;})).message,/Balance changed/);
  assert.equal(simulated,false);
  failSimulation=true;
  assert.match((await claimAtlas(load,yes)).message,/simulation failed/);
  assert.equal(sends,0);
  failSimulation=false;
  const result=await claimAtlas(load,async(w,u)=>{
    assert.equal(w,wallet);
    assert.equal(u,String(units+1n));
    assert.match((await claimAtlas(load,yes)).message,/progress/);
    return true;
  });
  assert.match(result.message,/submitted/);
  assert.match((await claimAtlas(load,yes)).message,/pending/);
  assert.equal(sends,1);
  confirmed=true;
  token.writeBigUInt64LE(0n,64);
  const final=await readClaim(settings);
  assert.equal(final.units,'0');
  assert.match(final.message!,/confirmed/);
});

import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';

test('Opening earnings only reads the balance and the claim button requires a positive balance', async () => {
  const source = readFileSync('ui/app.js','utf8');
  const controls = new Map<string,any>();
  const $ = (id:string) => {
    if (!controls.has(id)) controls.set(id,{});
    return controls.get(id);
  };
  let calls=0;
  let units='0';
  const refresh = runInNewContext(source.slice(source.indexOf('let claimBusy'),source.indexOf("$('open-earnings').onclick"))+'\nupdateClaim',
    { $, clearTimeout, n:(v:number)=>v.toFixed(2), window:{fleetRentalBot:{
      loadClaimBalance:async()=>({units}), claimAtlas:async()=>{ calls++;return {message:'Claim cancelled.'}; },
    }}});
  await refresh();
  assert.equal($('claim-atlas').disabled,true);
  units='22114780064000';
  await refresh();
  assert.equal($('claim-balance').textContent,'221147.80 ATLAS');
  assert.equal($('claim-atlas').disabled,false);
  assert.equal(calls,0);
  $('claim-atlas').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.equal($('claim-status').textContent,'Claim cancelled.');
});
