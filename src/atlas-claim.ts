import { createRequire } from 'node:module';
import { address, createNoopSigner, createSolanaRpc, getAddressDecoder, getSignatureFromTransaction,
  getTransactionDecoder, type Base64EncodedWireTransaction, type Signature } from '@solana/kit';
import { ATLAS_MINT } from './funding.js';
import { prepareSenderTransaction } from './lcfs.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';
import type { AppSettings } from './settings-store.js';

const sdk = createRequire(import.meta.url)('@sly-rentals/core/codama') as typeof import('@sly-rentals/core/codama');
type Settings = AppSettings & { hotWalletSecret: string };
type Pending = { signature: Signature; lastValidBlockHeight: bigint };
const pending = new Map<string, Pending>();
const busy = new Set<string>();

// Only the wallet's canonical SRSLY account can be swept, to its own ATLAS ATA.
export async function claimInstruction(wallet: string) {
  const borrower = address(wallet);
  return sdk.getClaimBorrowerInstructionAsync({
    payer: createNoopSigner(borrower), borrower, mint: address(ATLAS_MINT),
  }, { programAddress: address(NEXT_GEN_SRSLY_PROGRAM_ID) });
}

async function balance(settings: Settings) {
  const ix = await claimInstruction(settings.walletAddress);
  const a = sdk.parseClaimBorrowerInstruction(ix).accounts;
  const rpc = createSolanaRpc(settings.rpcUrl);
  const { value: [state, token] } = await rpc.getMultipleAccounts(
    [a.borrowerState.address, a.borrowerManagedTokenAccount.address],
    { encoding:'base64', commitment:'confirmed' }).send();
  if (!state && !token) return { ix, units:'0' };
  if (!state || !token || state.owner !== ix.programAddress || token.owner !== a.tokenProgram.address)
    throw new Error('Invalid borrower accounts');
  const bytes = Buffer.from(state.data[0], 'base64');
  const data = sdk.getBorrowerStateDecoder().decode(bytes);
  const ata = Buffer.from(token.data[0], 'base64');
  const key = getAddressDecoder();
  if (!bytes.subarray(0,8).equals(Buffer.from(sdk.getBorrowerStateDiscriminatorBytes()))
    || data.authority !== settings.walletAddress || data.managedTokenAccount !== a.borrowerManagedTokenAccount.address
    || ata.length !== 165 || ata[108] !== 1 || key.decode(ata) !== ATLAS_MINT
    || key.decode(ata.subarray(32)) !== a.borrowerState.address) throw new Error('Invalid borrower balance');
  return { ix, units:ata.readBigUInt64LE(64).toString() };
}

async function checkPending(settings: Settings) {
  const item = pending.get(settings.walletAddress);
  if (!item) return;
  const rpc = createSolanaRpc(settings.rpcUrl);
  const { value:[status] } = await rpc.getSignatureStatuses([item.signature], {searchTransactionHistory:true}).send();
  let outcome: string;
  if (status?.err) outcome = 'Claim failed.';
  else if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') outcome = 'Claim confirmed.';
  else if (!status && await rpc.getBlockHeight({commitment:'finalized'}).send() > item.lastValidBlockHeight)
    outcome = 'Claim expired without confirmation.';
  else return { signature:item.signature, message:'Claim pending. Refresh earnings to check again.', pending:true };
  pending.delete(settings.walletAddress);
  return { signature:item.signature, message:outcome, pending:false, confirmed:!!status && !status.err };
}

export async function readClaim(settings: Settings) {
  const wallet = settings.walletAddress;
  if (!wallet || !settings.hotWalletSecret) return { units:undefined, message:'Configure a bot wallet in Settings.' };
  const status = await checkPending(settings);
  const { units } = await balance(settings);
  return { wallet, units, ...status };
}

export async function claimAtlas(load: () => Promise<Settings>, confirm: (wallet:string, units:string) => Promise<boolean>) {
  const settings = await load();
  const wallet = settings.walletAddress;
  if (!wallet || !settings.hotWalletSecret || busy.has(wallet)) return { message:'Claim unavailable or already in progress.' };
  busy.add(wallet);
  try {
    const previous = await checkPending(settings);
    if (previous) return previous;
    const { units } = await balance(settings);
    if (units === '0') return { message:'No ATLAS to claim.' };
    if (!await confirm(wallet, units)) return { message:'Claim cancelled.' };
    const current = await load();
    if (current.walletAddress !== wallet || current.playerProfile !== settings.playerProfile
      || current.rpcUrl !== settings.rpcUrl || !current.hotWalletSecret) return { message:'Settings changed. Review the wallet again.' };
    const fresh = await balance(current);
    if (fresh.units !== units) return { message:'Balance changed. Review the amount again.' };
    const prepared = await prepareSenderTransaction([fresh.ix],
      { ...current, useHeliusSender:false, transactionPriorityFeeMicroLamports:0 }, current.hotWalletSecret);
    const signature = getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(prepared.wire,'base64')));
    const rpc = createSolanaRpc(current.rpcUrl);
    const wire = prepared.wire as Base64EncodedWireTransaction;
    const simulation = await rpc.simulateTransaction(wire, { encoding:'base64', commitment:'confirmed', sigVerify:true }).send();
    if (simulation.value.err !== null) return { message:'Claim simulation failed. Check your SOL balance and refresh.' };
    pending.set(wallet, { signature, lastValidBlockHeight:prepared.lastValidBlockHeight });
    try {
      await rpc.sendTransaction(wire, { encoding:'base64', skipPreflight:false, preflightCommitment:'confirmed' }).send();
    } catch {
      // Delivery may have succeeded. Keep the local signature and never resend automatically.
      return { signature, pending:true, message:'Submission uncertain. Refresh earnings to check confirmation.' };
    }
    return { signature, pending:true, message:'Claim submitted. Waiting for confirmation…' };
  } finally { busy.delete(wallet); }
}
