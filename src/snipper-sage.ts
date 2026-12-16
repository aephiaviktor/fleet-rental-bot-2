import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { AccountRole, address, createNoopSigner, createSolanaRpc, getAddressDecoder, getAddressEncoder,
  getProgramDerivedAddress, type Address, type Instruction } from '@solana/kit';
import type { ContractSnapshot } from '@sly-rentals/core';
import { MAINNET_SAGE_PROGRAM, MAINNET_SAGE_GAME, rentalSdk } from './rental-sdk.js';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';
import { ships } from './snipper-ships.js';
import type { Metrics } from './snipper-rules.js';

const codama = createRequire(import.meta.url)('@sly-rentals/core/codama') as typeof import('@sly-rentals/core/codama');
export const discriminator = Buffer.from(codama.getContractStateDiscriminatorBytes());
export const contractDecoder = codama.getContractStateDecoder();
export type Contract = ContractSnapshot['contract'];
export type Config = ContractSnapshot['config'];
export const empty = '11111111111111111111111111111111';
const sage = address(MAINNET_SAGE_PROGRAM);
const publicKey = getAddressDecoder();
const accountTag = (name: string) => createHash('sha256').update('account:' + name).digest().subarray(0, 8);
const readName = (data: Uint8Array) => Buffer.from(data).toString('utf8').replace(/\0/g, '').trim();

export function cacheShipCatalog(load: (rpcUrl:string)=>Promise<Map<string,string>>, now=Date.now) {
  let cached: {url:string; at:number; data:Promise<Map<string,string>>} | undefined;
  return (url:string) => {
    const at = now();
    if (!cached || cached.url !== url || at-cached.at >= 86400000) {
      const data = load(url);
      cached = { url, at, data };
      data.catch(()=>{ if (cached?.data === data) cached = undefined; });
    }
    return cached.data;
  };
}

export const shipCatalog = cacheShipCatalog(loadShipCatalog);

async function loadShipCatalog(rpcUrl: string) {
  const game = address(MAINNET_SAGE_GAME);
  const rows = await createSolanaRpc(rpcUrl).getProgramAccounts(sage, {
    commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 137 },
    filters: [{ memcmp: { offset: 0n, encoding: 'base64', bytes: accountTag('Ship').toString('base64') as import('@solana/kit').Base64EncodedBytes } }],
  }).send();
  if (!rows.length) throw new Error('Empty SAGE ship response');
  let gameShips = 0;
  const catalog = new Map<string,string>();
  for (const {pubkey, account} of rows) {
    const bytes = Buffer.from(account.data[0], 'base64');
    if (bytes.length < 137 || publicKey.decode(bytes.subarray(9,41)) !== game) continue;
    gameShips++;
    const mint = publicKey.decode(bytes.subarray(41,73));
    const label = readName(bytes.subarray(73,137));
    const ship = ships.find(item => item.mint ? item.mint === mint : item.name === label);
    if (ship) catalog.set(pubkey, ship.name);
  }
  if (!gameShips) throw new Error('No Starbased ship accounts');
  if (!catalog.size) throw new Error('SAGE ship catalog unavailable');
  return catalog;
}

// SAGE FleetShips header: discriminator, version, fleet, count, bump.
// Each entry contains a Ship address, a u64 amount and a u64 update ID.
export function decodeRoster(bytes: Buffer, fleet: Address, catalog: Map<string,string>, total: number) {
  if (!bytes.subarray(0,8).equals(accountTag('FleetShips')) || publicKey.decode(bytes.subarray(9,41)) !== fleet)
    throw new Error('FleetShips account mismatch');
  const count = bytes.readUInt32LE(41);
  if (bytes.length < 46 + count * 48) throw new Error('Incomplete ship roster');
  const roster = new Map<string,number>();
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const offset = 46 + i * 48;
    const amount = Number(bytes.readBigUInt64LE(offset + 32));
    if (!amount) continue;
    const name = catalog.get(publicKey.decode(bytes.subarray(offset, offset + 32)));
    if (!name) throw new Error('Unrecognized SAGE ship');
    roster.set(name, (roster.get(name) ?? 0) + amount);
    sum += amount;
  }
  if (!total || sum !== total) throw new Error('Ship count mismatch');
  return roster;
}

export async function inspectFleet(rpcUrl: string, contract: Contract, faction: number,
  catalog: Map<string,string> | undefined, slot: number, ata: Address) {
  const fleet = contract.data.fleet;
  const keys = [fleet, ata];
  if (catalog) keys.push(await rosterAddress(fleet));
  const { context, value: [account, balance, roster] } = await createSolanaRpc(rpcUrl).getMultipleAccounts(keys,
    { commitment: 'confirmed', encoding: 'base64', minContextSlot: BigInt(slot) }).send();
  const result = readFleet(contract, faction, account, roster, keys[2], catalog);
  if (result) return { ...result, funding: { slot: context.slot, account: balance } };
}

export async function rosterAddress(fleet: Address) {
  const [roster] = await getProgramDerivedAddress({ programAddress: sage,
    seeds: [Buffer.from('FleetShips'), getAddressEncoder().encode(fleet)] });
  return roster;
}
type FleetAccount = {owner:string; data:readonly [string,string]} | null;

export function readFleet(contract: Contract, faction: number, account: FleetAccount, roster: FleetAccount,
  rosterKey: Address, catalog: Map<string,string> | undefined) {
  const fleet = contract.data.fleet;
  if (account?.owner !== sage) throw new Error('Missing fleet');
  const bytes = Buffer.from(account.data[0], 'base64');
  if (!bytes.subarray(0,8).equals(accountTag('Fleet'))) throw new Error('Invalid fleet');
  const data = codama.getFleetDecoder().decode(bytes.subarray(8));
  if (data.faction !== faction) return;
  if (data.gameId !== contract.data.gameId || data.ownerProfile !== contract.data.ownerProfile) throw new Error('Fleet mismatch');
  const { movementStats: movement, cargoStats: cargo, miscStats: misc } = data.stats;
  const metrics: Metrics = {
    minShips: data.shipCounts.total, crew: misc.rentedCrew > 0,
    minMining: cargo.miningRate / 10000, maxFood: cargo.foodConsumptionRate / 10000,
    maxAmmo: cargo.ammoConsumptionRate / 10000, minCargo: cargo.cargoCapacity, minFuel: cargo.fuelCapacity,
    minWarp: movement.warpSpeed / 1e6, minSubwarp: movement.subwarpSpeed / 1e6,
    minDistance: movement.maxWarpDistance / 100, maxCooldown: movement.warpCoolDown,
    minSdu: misc.sduPerScan, maxScan: misc.scanCoolDown,
  };
  if (catalog) {
    if (roster?.owner !== sage || data.fleetShips !== rosterKey) throw new Error('Invalid ship roster');
    metrics.ships = decodeRoster(Buffer.from(roster.data[0], 'base64'), fleet, catalog, metrics.minShips);
  }
  return { metrics, name: readName(Buffer.from(data.fleetLabel)) || fleet };
}

// Mirrors SDK 6.1 acceptRental for an empty contract. Reuse the already decoded fleet
// and pre-derived accounts instead of the convenience wrapper's second fleet read.
export async function prepareAccept(wallet: string, profile: string, faction: number, config: Config) {
  const sdk = rentalSdk();
  const borrower = createNoopSigner(address(wallet));
  const game = address(MAINNET_SAGE_GAME);
  const vault = config.data.slyvault;
  const mint = config.data.atlasMint;
  const [accounts, authority, borrowerTokenAccount, vaultTokenAccount] = await Promise.all([
    sdk.deriveGameAccounts(profile, faction, game), sdk.deriveRentalAuthority(),
    sdk.deriveAssociatedTokenAccount(borrower.address, mint), sdk.deriveAssociatedTokenAccount(vault, mint),
  ]);
  return async (contract: Contract, days: number, initialize: boolean): Promise<Instruction[]> => {
    if (contract.data.gameId !== game || contract.data.activeRental !== empty || contract.data.queuedRental !== empty
      || contract.data.toClose) throw new Error('Contract unavailable');
    const thread = contract.data.thread !== empty ? await sdk.deriveContractThread(contract.address, authority) : undefined;
    const ix = await codama.getAcceptRentalInstructionAsync({
      borrower, borrowerTokenAccount, fleet: contract.data.fleet, contract: contract.address,
      vault, vaultTokenAccount, contractTokenAccount: await sdk.deriveAssociatedTokenAccount(contract.address, mint),
      contractThread: thread, closeRentalFiber: thread ? await sdk.deriveFiber(thread, 1) : undefined,
      sageProgram: sage, duration: BigInt(days * 86400), discountSignature: null, discountMemberNonce: null,
      discountBps: null, discountExpiresAt: null,
    }, { programAddress: address(NEXT_GEN_SRSLY_PROGRAM_ID) });
    const accept = { ...ix, accounts: [...ix.accounts,
      ...[address(profile), accounts.profileFaction, game, accounts.starbase].map(key => ({ address: key, role: AccountRole.READONLY })),
      { address: accounts.starbasePlayer, role: AccountRole.WRITABLE }] };
    const instructions: Instruction[] = [];
    if (initialize) instructions.push(await codama.getCreateBorrowerInstructionAsync({borrower, mint}));
    instructions.push(accept);
    return [...sdk.prepareInstructions(instructions, { computeUnits: 600_000 })];
  };
}
