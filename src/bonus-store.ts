import { createHash, randomUUID } from 'node:crypto';
import { createSolanaRpc, signature } from '@solana/kit';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BonusCheck } from './bonus-schedule.js';
import type { BonusDemandDiagnostic } from './bonus-demand.js';
import type { BonusFaction, BonusMarketFleet } from './bonus-strategy.js';
import { requireSolanaAddress } from './solana-address.js';

export const DEFAULT_BONUS_MINIMUM_RATE = 3_000;
export const BONUS_MARKET_CACHE_MS = 24 * 60 * 60_000;

export interface BonusMarketCacheData {
  market: { faction: BonusFaction; fetchedAtMs: number; rows: BonusMarketFleet[] } | null;
  proofs: Record<string, { contract: string; revision: string; diagnostic: BonusDemandDiagnostic }>;
  observations: Record<string, Omit<BonusMarketFleet, 'endsAtMs'> & {
    faction: BonusFaction; checkedAtMs: number; endsAtMs: number | null;
  }>;
}

export function bonusMarketCacheKey(profile: string, wallet: string, rpcUrl: string): string {
  return createHash('sha256').update(JSON.stringify([profile, wallet, rpcUrl])).digest('hex');
}

export interface BonusRule {
  contractAddress: string;
  fcfs: boolean;
  maximumBidAtlas: number;
  /** Explicit FCFS authorization from the market list, also valid outside the watchlist. */
  market?: true;
}

export interface BonusStrategySettings {
  minimumRateAtlasPerDay: number;
  rules: BonusRule[];
}

export interface PendingBonusBid {
  signature: string;
  lastValidBlockHeight: string;
}

export async function isPendingBonusBid(rpc: ReturnType<typeof createSolanaRpc>, pending: PendingBonusBid): Promise<boolean> {
  const { value: [observed] } = await rpc.getSignatureStatuses([signature(pending.signature)], { searchTransactionHistory: true }).send();
  return observed?.confirmationStatus !== 'finalized'
    && Boolean(observed || await rpc.getBlockHeight({ commitment: 'finalized' }).send() <= BigInt(pending.lastValidBlockHeight));
}

function validAtlas(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    && Number.isSafeInteger(Math.round(value * 100_000_000)) && Number(value.toFixed(8)) === value;
}

function validateSettings(value: BonusStrategySettings): BonusStrategySettings {
  if (!value || !validAtlas(value.minimumRateAtlasPerDay) || !Array.isArray(value.rules)) {
    throw new Error('Bonus Strategy requires a valid minimum rate and fleet rules.');
  }
  const contracts = new Set<string>();
  const rules = value.rules.map(rule => {
    if (!rule || !validAtlas(rule.maximumBidAtlas) || typeof rule.fcfs !== 'boolean') {
      throw new Error('Enter a valid Max bid for each Bonus Strategy fleet.');
    }
    if (rule.fcfs && rule.maximumBidAtlas === 0) throw new Error('Set a positive Max bid before enabling FCFS.');
    const contractAddress = requireSolanaAddress(rule.contractAddress, 'Rental contract');
    if (contracts.has(contractAddress)) throw new Error('Bonus Strategy fleet rules must be unique.');
    contracts.add(contractAddress);
    return { contractAddress, fcfs: rule.fcfs, maximumBidAtlas: rule.maximumBidAtlas, ...(rule.market === true ? { market: true as const } : {}) };
  });
  return { minimumRateAtlasPerDay: value.minimumRateAtlasPerDay, rules };
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function loadBonusMarketCache(directory: string, key: string): Promise<BonusMarketCacheData> {
  const saved = await readJson<BonusMarketCacheData>(path.join(directory, 'bonus-market-v1', `${key}.json`)).catch(() => undefined);
  const market = saved?.market;
  // Migrate revisions that also included staleSince and the current rental deadline.
  const migrate = (item?: { revision: string }) => {
    if (typeof item?.revision !== 'string') return;
    const parts = item.revision.split(':');
    if (parts.length === 5) item.revision = [parts[0], parts[2], parts[3]].join(':');
  };
  if (Array.isArray(market?.rows)) for (const row of market.rows) migrate(row.demand);
  for (const row of Object.values(saved?.observations ?? {})) migrate(row.demand);
  for (const proof of Object.values(saved?.proofs ?? {})) migrate(proof);
  return {
    market: market && Array.isArray(market.rows) && Number.isSafeInteger(market.fetchedAtMs) ? market : null,
    // Older diagnostics contain only the wallet count. Preserve the market and FCFS cache.
    proofs: Object.fromEntries(Object.entries(saved?.proofs ?? {}).filter(([, proof]) =>
      proof.diagnostic.status !== 'verified' || Array.isArray(proof.diagnostic.outbids))),
    observations: saved?.observations ?? {},
  };
}

export function saveBonusMarketCache(directory: string, key: string, cache: BonusMarketCacheData): Promise<void> {
  return writeJson(path.join(directory, 'bonus-market-v1', `${key}.json`), cache);
}

function settingsPath(directory: string, profile: string): string {
  return path.join(directory, 'bonus-strategy', `${requireSolanaAddress(profile, 'Player Profile')}.json`);
}

export async function loadBonusSettings(directory: string, profile: string): Promise<BonusStrategySettings> {
  const saved = profile ? await readJson<BonusStrategySettings>(settingsPath(directory, profile)) : undefined;
  return saved === undefined ? { minimumRateAtlasPerDay: DEFAULT_BONUS_MINIMUM_RATE, rules: [] } : validateSettings(saved);
}

export async function saveBonusSettings(directory: string, profile: string, settings: BonusStrategySettings): Promise<BonusStrategySettings> {
  const validated = validateSettings(settings);
  await writeJson(settingsPath(directory, profile), validated);
  return validated;
}

function schedulePath(directory: string, profile: string, wallet: string): string {
  return path.join(directory, 'bonus-scheduler', `${requireSolanaAddress(profile, 'Player Profile')}-${requireSolanaAddress(wallet, 'Wallet')}.json`);
}

export async function loadBonusSchedule(directory: string, profile: string, wallet: string): Promise<Map<string, BonusCheck>> {
  const saved = await readJson<Record<string, BonusCheck>>(schedulePath(directory, profile, wallet)).catch(error => {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  });
  return new Map(Object.entries(saved ?? {}).filter(([, check]) => check
    && Number.isSafeInteger(check.nextAtMs) && check.nextAtMs > 0
    && (check.handoverAtMs === null || (Number.isSafeInteger(check.handoverAtMs) && check.handoverAtMs > 0))));
}

export function saveBonusSchedule(directory: string, profile: string, wallet: string, checks: Map<string, BonusCheck>): Promise<void> {
  return writeJson(schedulePath(directory, profile, wallet), Object.fromEntries(checks));
}

function pendingPath(directory: string, wallet: string, contract: string): string {
  return path.join(directory, 'bonus-pending', `${requireSolanaAddress(wallet, 'Wallet')}-${requireSolanaAddress(contract, 'Rental contract')}.json`);
}

export const readPendingBonusBid = (directory: string, wallet: string, contract: string) =>
  readJson<PendingBonusBid>(pendingPath(directory, wallet, contract));

export const savePendingBonusBid = (directory: string, wallet: string, contract: string, pending: PendingBonusBid) =>
  writeJson(pendingPath(directory, wallet, contract), pending);

export const clearPendingBonusBid = (directory: string, wallet: string, contract: string) =>
  rm(pendingPath(directory, wallet, contract), { force: true });
