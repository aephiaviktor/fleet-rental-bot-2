import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { requireSolanaAddress } from './solana-address.js';

export interface SenderSettings {
  useHeliusSender: boolean;
  transactionPriorityFeeMicroLamports: number;
  heliusSenderTipSol: number;
}

export interface AppSettings extends SenderSettings {
  version: 1;
  aephiaApiKey: string;
  playerProfile: string;
  /** Legacy flag retained only for settings-file compatibility; the general limiter is no longer used. */
  useRpcLimiter: boolean;
  rpcUrl: string;
  warmUpAddresses: string[];
  defensiveRaiseOpponent: string;
  rpcRequestsPerSecond: number;
  /** Legacy fixed interval retained only for settings-file compatibility; adaptive scheduling is authoritative. */
  refreshIntervalSeconds: number;
  lcfsLeadTimeSeconds: number;
  bonusSender: SenderSettings;
  /** Retained only to migrate early 0.1.x settings; no longer shown in the UI. */
  walletAddress: string;
  /** Retained only to keep unsigned review compatibility during migration. */
  challengerProfileAddress: string;
}

const MIN_HELIUS_TIP_SOL = 0.0002;
const DEFAULT_BONUS_SENDER: SenderSettings = {
  useHeliusSender: false,
  transactionPriorityFeeMicroLamports: 1_000,
  heliusSenderTipSol: MIN_HELIUS_TIP_SOL,
};

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  aephiaApiKey: '',
  playerProfile: '',
  useRpcLimiter: false,
  rpcUrl: 'https://api.mainnet-beta.solana.com',
  warmUpAddresses: [],
  defensiveRaiseOpponent: '',
  rpcRequestsPerSecond: 5,
  refreshIntervalSeconds: 60,
  ...DEFAULT_BONUS_SENDER,
  useHeliusSender: true,
  lcfsLeadTimeSeconds: 5,
  bonusSender: DEFAULT_BONUS_SENDER,
  walletAddress: '',
  challengerProfileAddress: '',
};

function validateSenderSettings(value: unknown, defaults: SenderSettings, section: string): SenderSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid sender settings for ${section}`);
  const candidate = value as Partial<SenderSettings>;
  const transactionPriorityFeeMicroLamports = candidate.transactionPriorityFeeMicroLamports ?? defaults.transactionPriorityFeeMicroLamports;
  if (!Number.isInteger(transactionPriorityFeeMicroLamports) || transactionPriorityFeeMicroLamports < 1) {
    throw new Error(`Transaction priority fee for ${section} must be a positive integer`);
  }
  const heliusSenderTipSol = candidate.heliusSenderTipSol ?? defaults.heliusSenderTipSol;
  if (!Number.isFinite(heliusSenderTipSol) || heliusSenderTipSol < 0) {
    throw new Error(`Helius Sender tip for ${section} must be a non-negative number`);
  }
  const useHeliusSender = candidate.useHeliusSender ?? defaults.useHeliusSender;
  if (typeof useHeliusSender !== 'boolean') throw new Error(`Use Helius Sender for ${section} must be a boolean`);
  if (useHeliusSender && heliusSenderTipSol < MIN_HELIUS_TIP_SOL) {
    throw new Error(`Helius Sender tip for ${section} must be at least ${MIN_HELIUS_TIP_SOL} SOL when enabled`);
  }
  return { useHeliusSender, transactionPriorityFeeMicroLamports, heliusSenderTipSol };
}

export function validateSettings(value: unknown): AppSettings {
  if (typeof value !== 'object' || value === null) throw new Error('Settings must be an object');
  const candidate = value as Partial<AppSettings> & { usturPlayerProfile?: unknown };
  if (candidate.version !== 1) throw new Error('Unsupported settings version');
  if (typeof candidate.rpcUrl !== 'string') throw new Error('RPC URL is required');
  let url: URL;
  try { url = new URL(candidate.rpcUrl); } catch { throw new Error('RPC URL must be a valid URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('RPC URL must use HTTP or HTTPS');
  const rawWarmUpAddresses: unknown = (candidate as { warmUpAddresses?: unknown }).warmUpAddresses ?? [];
  if (!Array.isArray(rawWarmUpAddresses) && typeof rawWarmUpAddresses !== 'string') {
    throw new Error('Warm-up addresses must be a comma-separated string or an array');
  }
  const warmUpValues: unknown[] = Array.isArray(rawWarmUpAddresses)
    ? rawWarmUpAddresses
    : rawWarmUpAddresses.split(',');
  const warmUpAddresses: string[] = [];
  const seenWarmUpAddresses = new Set<string>();
  for (const [index, rawAddress] of warmUpValues.entries()) {
    if (typeof rawAddress !== 'string') throw new Error(`Warm-up address ${index + 1} must be a string`);
    const trimmed = rawAddress.trim();
    if (!trimmed) continue;
    let normalized: string;
    try { normalized = requireSolanaAddress(trimmed, `Warm-up address ${index + 1}`); }
    catch (error) { throw new Error(`Warm-up address ${index + 1} must be a valid Solana address: ${(error as Error).message}`); }
    if (!seenWarmUpAddresses.has(normalized)) {
      seenWarmUpAddresses.add(normalized);
      warmUpAddresses.push(normalized);
    }
  }
  const aephiaApiKey = candidate.aephiaApiKey ?? '';
  if (typeof aephiaApiKey !== 'string') throw new Error('Aephia API key must be a string');
  const legacyProfile = candidate.usturPlayerProfile ?? candidate.challengerProfileAddress ?? '';
  const playerProfile = candidate.playerProfile ?? legacyProfile;
  if (typeof playerProfile !== 'string') throw new Error('Player Profile must be a string');
  const defensiveRaiseOpponent = candidate.defensiveRaiseOpponent ?? '';
  if (typeof defensiveRaiseOpponent !== 'string') throw new Error('Defensive raise opponent must be a wallet address');
  const walletAddress = candidate.walletAddress ?? '';
  if (typeof walletAddress !== 'string') throw new Error('Wallet address must be a string');
  const rpcRequestsPerSecond = candidate.rpcRequestsPerSecond ?? 5;
  if (!Number.isFinite(rpcRequestsPerSecond) || rpcRequestsPerSecond < 1 || rpcRequestsPerSecond > 10) {
    throw new Error('Fleet Rental Bot 2 RPC rate must be between 1 and 10 requests per second');
  }
  const refreshIntervalSeconds = candidate.refreshIntervalSeconds;
  if (!Number.isInteger(refreshIntervalSeconds) || refreshIntervalSeconds! < 15 || refreshIntervalSeconds! > 3600) {
    throw new Error('Refresh interval must be between 15 and 3600 seconds');
  }
  // Keep old files with a tip below the minimum loadable when they omit the legacy switch.
  const legacyTip = candidate.heliusSenderTipSol;
  const fleetDefaults = typeof legacyTip === 'number' && legacyTip < MIN_HELIUS_TIP_SOL
    ? { ...DEFAULT_SETTINGS, useHeliusSender: false } : DEFAULT_SETTINGS;
  const fleetSender = validateSenderSettings(candidate, fleetDefaults, 'Fleet Reservations');
  const bonusSender = validateSenderSettings(candidate.bonusSender ?? {}, DEFAULT_BONUS_SENDER, 'Bonus Strategy');
  const configuredLcfsLeadTimeSeconds = candidate.lcfsLeadTimeSeconds ?? 5;
  if (!Number.isInteger(configuredLcfsLeadTimeSeconds) || configuredLcfsLeadTimeSeconds < 0) {
    throw new Error('LCFS lead time must be a non-negative integer number of seconds');
  }
  const lcfsLeadTimeSeconds = Math.max(5, configuredLcfsLeadTimeSeconds);
  const normalizedProfile = playerProfile.trim() === '' ? '' : requireSolanaAddress(playerProfile, 'playerProfile');
  return {
    version: 1,
    aephiaApiKey: aephiaApiKey.trim(),
    playerProfile: normalizedProfile,
    useRpcLimiter: false,
    rpcUrl: candidate.rpcUrl,
    warmUpAddresses,
    defensiveRaiseOpponent: defensiveRaiseOpponent.trim() ? requireSolanaAddress(defensiveRaiseOpponent.trim(), 'Defensive raise opponent') : '',
    rpcRequestsPerSecond,
    refreshIntervalSeconds: refreshIntervalSeconds!,
    ...fleetSender,
    lcfsLeadTimeSeconds,
    bonusSender,
    walletAddress: walletAddress.trim() === '' ? '' : requireSolanaAddress(walletAddress, 'walletAddress'),
    challengerProfileAddress: normalizedProfile,
  };
}

export async function loadSettings(filePath: string): Promise<AppSettings> {
  try { return validateSettings(JSON.parse(await readFile(filePath, 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_SETTINGS, bonusSender: { ...DEFAULT_BONUS_SENDER } };
    throw error;
  }
}

export async function saveSettings(filePath: string, settings: unknown): Promise<void> {
  const validated = validateSettings(settings);
  await mkdir(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, filePath);
}
