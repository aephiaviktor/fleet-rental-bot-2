import { ships } from './snipper-ships.js';
import { requireSolanaAddress } from './solana-address.js';

export const labels = {
  ship: 'Ship', minQty: 'Min qty', maxQty: 'Max qty', exclude: 'Exclude ship',
  minShips: 'Min ship count', crew: 'Crew provided',
  maxMinDays: 'Max minimum days', minMaxDays: 'Min maximum days', maxDelay: 'Max cancel delay (days)',
  minMining: 'Min mining rate', maxFood: 'Max food/s', maxAmmo: 'Max ammo/s',
  minCargo: 'Min cargo capacity', minFuel: 'Min fuel capacity',
  minSubwarp: 'Min subwarp (AU/s)', minWarp: 'Min warp (AU/s)', minDistance: 'Min warp distance (AU)',
  maxCooldown: 'Max warp cooldown (s)', minSdu: 'Min SDU/scan', maxScan: 'Max scan cooldown (s)',
  minMiningValue: 'Min mining rate per ATLAS/d', minCargoValue: 'Min cargo per ATLAS/d',
  owner: 'Include owner', excludeOwner: 'Exclude owner',
};
type Key = keyof typeof labels;
export type Condition = { key: Key; value: string | number };
export type Rule = { on: boolean; days: number; maxRate: number; conditions: Condition[] };
export type Strategy = { maxCost: number; maxRentals: number; crew: boolean; sender: boolean; rules: Rule[] };
export const defaults: Strategy = { maxCost: 250000, maxRentals: 3, crew: true, sender: true, rules: [] };
export type Listing = {
  rate: number; owner: string; minDays: number; maxDays: number; delay: number;
};
export type Metrics = Record<Exclude<Key, 'ship' | 'minQty' | 'maxQty' | 'exclude' | 'owner' | 'excludeOwner'
  | 'crew' | 'maxMinDays' | 'minMaxDays' | 'maxDelay' | 'minMiningValue' | 'minCargoValue'>, number>
  & { crew: boolean; ships?: Map<string, number> };

function number(value: unknown, min: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > Number.MAX_SAFE_INTEGER
    || (integer && !Number.isSafeInteger(value))) throw new Error('Check numeric limits and quantities');
  return value;
}

export function validateStrategy(input: Strategy): Strategy {
  if (!input || !Array.isArray(input.rules) || typeof input.crew !== 'boolean' || typeof input.sender !== 'boolean')
    throw new Error('Invalid Snipper Strategy');
  const rules = input.rules.map(rule => {
    if (typeof rule.on !== 'boolean' || !Array.isArray(rule.conditions)) throw new Error('Invalid rule');
    const seen = new Set<Key>();
    let ship = false;
    const conditions = rule.conditions.map(({ key, value }: Condition) => {
      if (!Object.hasOwn(labels, key)) throw new Error('Unknown condition');
      if (key === 'ship' || key === 'exclude') {
        if (!ships.some(item => item.name === value)) throw new Error('Choose a ship');
        ship = key === 'ship';
        seen.delete('minQty');
        seen.delete('maxQty');
      } else if (key === 'crew') {
        if (seen.has(key) || !['Yes', 'No'].includes(String(value))) throw new Error('Choose one crew condition');
      } else if (key === 'owner' || key === 'excludeOwner') {
        value = requireSolanaAddress(String(value), 'Owner');
      } else {
        const qty = key === 'minQty' || key === 'maxQty';
        if (qty && (!ship || seen.has(key))) throw new Error('Set quantity once per selected ship');
        number(value, qty ? 1 : 0, qty || key === 'minShips');
      }
      seen.add(key);
      return { key, value };
    });
    if (rule.on && !conditions.length) throw new Error('Add a condition before enabling a rule');
    return { on: rule.on, days: number(rule.days, 1, true), maxRate: number(rule.maxRate, 0.00000001), conditions };
  });
  return { maxCost: number(input.maxCost, 0.00000001), maxRentals: number(input.maxRentals, 1, true),
    crew: input.crew, sender: input.sender, rules };
}

export function eligibleRules(config: Strategy, listing: Listing) {
  return config.rules.filter(rule => rule.on && listing.rate > 0 && listing.rate <= rule.maxRate
    && listing.rate * rule.days <= config.maxCost && rule.days >= listing.minDays && rule.days <= listing.maxDays
    && rule.conditions.every(({key, value}) => {
      switch (key) {
        case 'owner': return listing.owner === value;
        case 'excludeOwner': return listing.owner !== value;
        case 'maxMinDays': return listing.minDays <= Number(value);
        case 'minMaxDays': return listing.maxDays >= Number(value);
        case 'maxDelay': return listing.delay <= Number(value);
        default: return true;
      }
    }));
}

export function firstMatch(config: Strategy, listing: Listing, fleet: Metrics) {
  return eligibleRules(config, listing).find(rule => {
    const override = rule.conditions.find(c => c.key === 'crew');
    if (override ? fleet.crew !== (override.value === 'Yes') : config.crew && !fleet.crew) return false;
    let count = 0;
    return rule.conditions.every(({ key, value }) => {
      switch (key) {
        case 'ship':
          count = fleet.ships?.get(String(value)) ?? 0;
          return count > 0;
        case 'exclude': return fleet.ships != null && !fleet.ships.has(String(value));
        case 'minQty': return count >= Number(value);
        case 'maxQty': return count <= Number(value);
        case 'minMiningValue': return fleet.minMining / listing.rate >= Number(value);
        case 'minCargoValue': return fleet.minCargo / listing.rate >= Number(value);
        case 'crew': case 'owner': case 'excludeOwner': case 'maxMinDays': case 'minMaxDays': case 'maxDelay': return true;
        default: return key.startsWith('min') ? fleet[key] >= Number(value) : fleet[key] <= Number(value);
      }
    });
  });
}
