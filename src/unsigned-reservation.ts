import { createRequire } from 'node:module';
import { address, createNoopSigner, createSolanaRpc, type Instruction, type TransactionSigner } from '@solana/kit';
import type { ContractSnapshot, ReserveRentalParams } from '@sly-rentals/core';
import type { AtlasReservationPlan } from './reservation-plan.js';
import { rentalSdk } from './rental-sdk.js';
import { requireSolanaAddress } from './solana-address.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';

const { getReserveRentalInstruction, parseReserveRentalInstruction, RentalStatus } = createRequire(import.meta.url)('@sly-rentals/core/codama') as typeof import('@sly-rentals/core/codama');

export type ReserveRentalBuilder = (
  params: ReserveRentalParams,
  config?: { rpcUrl?: string; programs?: 'mainnet' },
) => Promise<unknown>;

export interface UnsignedReservationInput {
  plan: AtlasReservationPlan;
  walletAddress: string;
  challengerProfile: string;
  rpcUrl: string;
  snapshot: ContractSnapshot;
  reserve?: ReserveRentalBuilder;
  initializeBorrower?: (signer: TransactionSigner, rpcUrl: string) => Promise<unknown>;
}

function unwrapInstructions(value: unknown): Instruction[] {
  if (Array.isArray(value)) return value as Instruction[];
  if (value && typeof value === 'object' && Symbol.iterator in value) {
    return [...value as Iterable<Instruction>];
  }
  throw new Error('SDK did not return instructions');
}

async function buildBorrowerInitialization(signer: TransactionSigner, rpcUrl: string): Promise<Instruction[]> {
  const sdk = rentalSdk() as typeof import('@sly-rentals/core') & {
    deriveBorrowerState: (borrower: TransactionSigner) => Promise<string>;
    createBorrower: (params: { borrower: TransactionSigner }, config?: { rpcUrl?: string; programs?: 'mainnet' }) => Promise<unknown>;
  };
  const borrowerState = await sdk.deriveBorrowerState(signer);
  const account = await createSolanaRpc(rpcUrl).getAccountInfo(address(borrowerState), { encoding: 'base64' }).send();
  if (account.value !== null) return [];
  return unwrapInstructions(await sdk.createBorrower({ borrower: signer }, { rpcUrl, programs: 'mainnet' }));
}

export async function buildUnsignedAtlasReservation(input: UnsignedReservationInput): Promise<unknown> {
  if (input.plan.kind !== 'ready') throw new Error('A ready reservation plan is required');
  const walletAddress = requireSolanaAddress(input.walletAddress, 'walletAddress');
  const challengerProfile = requireSolanaAddress(input.challengerProfile, 'challengerProfile');
  const rawRate = BigInt(input.snapshot.contract.data.rate);
  const signer = createNoopSigner(address(walletAddress));
  const initializeBorrower = input.initializeBorrower ?? buildBorrowerInitialization;
  const reserve = input.reserve ?? (rentalSdk() as { reserveRental: ReserveRentalBuilder }).reserveRental;

  const borrowerInstructions = unwrapInstructions(await initializeBorrower(signer, input.rpcUrl));
  const result = await reserve({
    challenger: signer,
    challengerProfile,
    contract: input.plan.contractAddress,
    bidAtlas: { atlas: input.plan.bidAtlas },
    bidPoints: { points: 0 },
    duration: { seconds: input.plan.requestedDurationSeconds },
    rate: { stardust: rawRate },
    autoMinBid: false,
    computeUnits: 300_000,
    snapshot: input.snapshot,
  }, { rpcUrl: input.rpcUrl, programs: 'mainnet' });
  return [...borrowerInstructions, ...unwrapInstructions(result)];
}

/** Reuse SDK-resolved fleet and profile accounts throughout one closing window. */
export async function prepareAtlasReservationBuilder(initial: UnsignedReservationInput) {
  const built = unwrapInstructions(await buildUnsignedAtlasReservation(initial));
  const instructions = built.filter(instruction => instruction.programAddress === NEXT_GEN_SRSLY_PROGRAM_ID);
  const template = instructions[0];
  // First-use initialization can become obsolete after a successful bid.
  if (instructions.length !== 1 || !template?.accounts || !template.data) return buildUnsignedAtlasReservation;
  const parsed = parseReserveRentalInstruction({ ...template, accounts: template.accounts, data: template.data });
  const a = parsed.accounts;
  const remainingAccounts = template.accounts.slice(Object.keys(a).length);
  const sdk = rentalSdk();
  const challenger = createNoopSigner(address(initial.walletAddress));
  return async (input: UnsignedReservationInput): Promise<unknown> => {
    const { plan, snapshot } = input;
    if (plan.kind !== 'ready' || snapshot.contract.address !== initial.snapshot.contract.address
      || snapshot.config.address !== initial.snapshot.config.address
      || snapshot.config.data.atlasMint !== initial.snapshot.config.data.atlasMint
      || snapshot.contract.data.fleet !== initial.snapshot.contract.data.fleet
      || snapshot.contract.data.gameId !== initial.snapshot.contract.data.gameId) return buildUnsignedAtlasReservation(input);
    const queued = snapshot.queuedRental?.data;
    const defender = queued?.status === RentalStatus.Queued ? queued.borrowerState : undefined;
    const defenderManagedTokenAccount = defender ? await sdk.deriveAssociatedTokenAccount(defender, snapshot.config.data.atlasMint) : undefined;
    const updated = getReserveRentalInstruction({
      challenger,
      config: a.config.address,
      contract: a.contract.address,
      contractThread: a.contractThread.address,
      closeRentalFiber: a.closeRentalFiber.address,
      contractTokenAccount: a.contractTokenAccount.address,
      defenderState: defender === a.challengerState.address ? undefined : defender,
      defenderManagedTokenAccount,
      challengerState: a.challengerState.address,
      challengerTokenAccount: a.challengerTokenAccount.address,
      activeRental: a.activeRental.address,
      rentalState: a.rentalState.address,
      rentalAuthority: a.rentalAuthority.address,
      sageProgram: a.sageProgram.address,
      slyvaultProgram: a.slyvaultProgram.address,
      antegenProgram: a.antegenProgram.address,
      fiberProgram: a.fiberProgram.address,
      tokenProgram: a.tokenProgram.address,
      associatedTokenProgram: a.associatedTokenProgram.address,
      systemProgram: a.systemProgram.address,
      bidAtlas: BigInt(Math.round(plan.bidAtlas * 100_000_000)),
      bidPoints: 0n,
      duration: BigInt(plan.requestedDurationSeconds),
      discountSignature: null,
      discountMemberNonce: null,
      discountBps: null,
      discountExpiresAt: null,
    }, { programAddress: template.programAddress });
    return built.map(instruction => instruction === template
      ? { ...updated, accounts: [...updated.accounts, ...remainingAccounts] }
      : instruction);
  };
}
