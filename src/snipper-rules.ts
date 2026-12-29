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
export type Valuation = {
  on: boolean; days: number; minimum: number | null;
  noOtherShips?: boolean;
  ships: { name: string; maxRate: number }[];
};
export type Strategy = { valuations: Valuation[]; maxCost: number; maxRentals: number; crew: boolean; sender: boolean; rules: Rule[] };
export const defaults: Strategy = { maxCost: 250000, maxRentals: 3, crew: true, sender: true, rules: [],
  valuations: [] };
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

// Calculate in integer ATLAS base units so decimal totals match at the exact boundary.
const units = (amount: number) => BigInt(Math.round(amount * 1e8));
function atlas(value: number) {
  number(value, 1e-8);
  const raw = Number(units(value));
  if (!Number.isSafeInteger(raw) || raw / 1e8 !== value) throw new Error('Use at most eight ATLAS decimals');
  return value;
}

function validateValuation(input: Valuation): Valuation {
  if (!input || typeof input.on !== 'boolean' || !Array.isArray(input.ships)) throw new Error('Invalid fleet valuation');
  if (input.noOtherShips !== undefined && typeof input.noOtherShips !== 'boolean')
    throw new Error('Invalid No other ship setting');
  if (input.on && !input.ships.length) throw new Error('Add at least one ship to Fleet Valuation');
  if (input.on && !(Number(input.minimum) > 0)) throw new Error('Enter Min fleet value/d');
  const seen = new Set<string>();
  const entries = input.ships.map(({name,maxRate}) => {
    if (!ships.some(ship => ship.name === name)) throw new Error('Choose a ship for each valuation');
    if (seen.has(name)) throw new Error('Only one valuation per ship is allowed');
    seen.add(name);
    return { name, maxRate: atlas(maxRate) };
  });
  return { on: input.on, days: number(input.days,1,true), ships: entries,
    ...(input.noOtherShips ? { noOtherShips:true } : {}),
    minimum: input.minimum === null ? null : atlas(input.minimum) };
}

export function validateStrategy(input: Strategy): Strategy {
  if (!input || !Array.isArray(input.rules) || typeof input.crew !== 'boolean')
    throw new Error('Invalid Sniper Strategy');
  // v0.1.84 kept a single placeholder even when no valuation was configured.
  const legacy = (input as Strategy & {valuation?: Valuation}).valuation;
  const rows = input.valuations ?? (legacy && (legacy.on || legacy.ships.length || legacy.minimum !== null) ? [legacy] : []);
  if (!Array.isArray(rows)) throw new Error('Invalid fleet valuations');
  const valuations = rows.map(validateValuation);
  const rules = input.rules.map(rule => {
    if (typeof rule.on !== 'boolean' || !Array.isArray(rule.conditions)) throw new Error('Invalid rule');
    const seen = new Set<Key>();
    let ship = false;
    const conditions = rule.conditions.map(({ key, value }: Condition) => {
      if (!Object.hasOwn(labels, key)) throw new Error('Unknown condition');
      if (key === 'ship' || key === 'exclude') {
        if (!ships.some(item => item.name === value)) throw new Error('Choose a ship');
        if (rule.on && valuations.some(v => v.on && v.ships.some(s => s.name === value)))
          throw new Error(String(value) + ' is valued above. Remove it from Custom Rules before saving.');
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
    // Retain the field in exports for older versions. Imports cannot disable Sender Max.
    crew: input.crew, sender: true, rules, valuations };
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

export function valuationEligible(config: Strategy, listing: Listing) {
  return config.valuations.some(rule => canValue(rule, listing, config.maxCost));
}

function canValue(rule:Valuation, listing:Listing, maxCost:number) {
  const {on, days, minimum, ships} = rule;
  return on && minimum !== null && minimum > 0 && ships.length > 0 && listing.rate > 0
    && days >= listing.minDays && days <= listing.maxDays && listing.rate * days <= maxCost;
}

export function fleetValue(rule: Valuation, fleet: Metrics) {
  let total = 0n;
  for (const ship of rule.ships) total += units(ship.maxRate) * BigInt(fleet.ships?.get(ship.name) ?? 0);
  return total;
}

export function firstMatch(config: Strategy, listing: Listing, fleet: Metrics) {
  if (fleet.ships && (!config.crew || fleet.crew)) {
    for (const valuation of config.valuations) {
      if (!canValue(valuation, listing, config.maxCost)) continue;
      // decodeRoster verifies the full count and drops zero-quantity entries.
      if (valuation.noOtherShips && [...fleet.ships.keys()].some(name =>
        !valuation.ships.some(ship => ship.name === name))) continue;
      const value = fleetValue(valuation, fleet);
      if (value >= units(valuation.minimum!) && value >= units(listing.rate)) return valuation;
    }
  }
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
