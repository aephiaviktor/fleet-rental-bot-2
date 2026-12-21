import { address, createSolanaRpc, getSignatureFromTransaction, getTransactionDecoder, signature } from '@solana/kit';
import type { DatabaseSync } from 'node:sqlite';
import { FACTION_IDS, resolveBonusFaction } from './bonus-strategy.js';
import { ATLAS_MINT, availableAtlasFromSnapshot, loadAtlasBalance, recordPendingFunding } from './funding.js';
import { createSenderTransactionPreparer, submitPreparedToHelius } from './lcfs.js';
import { MAINNET_SAGE_GAME, rentalSdk } from './rental-sdk.js';
import type { AppSettings } from './settings-store.js';
import { valuationEligible, eligibleRules, firstMatch, labels, type Metrics, type Strategy } from './snipper-rules.js';
import { ships } from './snipper-ships.js';
import { claim, openStrategyStore, recentAttempts, saveStrategy, strategyFor } from './snipper-store.js';
import { contractDecoder, discriminator, empty, inspectFleet, prepareAccept, shipCatalog, type Contract, type Config } from './snipper-sage.js';
import { watchContracts, type MarketUpdate } from './snipper-feed.js';

export function preferences(file: string, profile: string, value?: Strategy) {
  const db = openStrategyStore(file);
  try {
    const config = value ? saveStrategy(db, profile, value) : strategyFor(db, profile);
    return { profile, config, labels, ships, attempts: recentAttempts(db, profile) };
  } finally { db.close(); }
}

const { rateAfterStaleDecay } = rentalSdk();
export function listingAt(contract: Contract, config: Config, now: number) {
  const c = contract.data;
  if (c.toClose || c.activeRental !== empty || c.queuedRental !== empty) return null;
  const raw = rateAfterStaleDecay(c, config.data, now);
  const rate = Number(raw) / Number(config.data.stardustToAtlas);
  if (!Number.isSafeInteger(Number(raw)) || !Number.isFinite(rate) || rate <= 0) return null;
  return { rate, owner: c.owner, delay: Number(c.cancelDelayMin) / 86400,
    minDays: Number(c.durationMinSeconds) / 86400, maxDays: Number(c.durationMaxSeconds) / 86400 };
}

export function opportunity(contract: Contract) {
  return [contract.address, contract.data.createdAt, contract.data.staleSince].join(':');
}

async function settle(db: DatabaseSync, settings: AppSettings, active: () => boolean) {
  const pending = db.prepare("SELECT signature,height FROM snipper_attempts WHERE profile=? AND status='Pending' LIMIT 100")
    .all(settings.playerProfile);
  if (!pending.length) return;
  const rpc = createSolanaRpc(settings.rpcUrl);
  const {value} = await rpc.getSignatureStatuses(pending.map(r => signature(String(r.signature))),
    { searchTransactionHistory: true }).send();
  const height = value.some(item => !item) ? await rpc.getBlockHeight({commitment:'finalized'}).send() : 0n;
  if (!active()) return;
  let changed = false;
  pending.forEach((row,i) => {
    const result = value[i];
    let status: string;
    if (!result && height > BigInt(String(row.height))) status = 'Expired';
    else if (result && (result.confirmationStatus === 'confirmed' || result.confirmationStatus === 'finalized'))
      status = result.err ? 'Failed' : 'Rented';
    else return;
    changed = true;
    db.prepare('UPDATE snipper_attempts SET status=? WHERE signature=?').run(status, row.signature);
  });
  if (changed) await loadAtlasBalance(settings.walletAddress, settings.rpcUrl);
}

type Runtime = AppSettings & { hotWalletSecret: string };
export function startStrategy(file: string, settings: Runtime, allowed: () => boolean, report: (message: string) => void) {
  const db = openStrategyStore(file);
  const {rpcUrl, walletAddress: wallet, playerProfile: profile} = settings;
  const config = strategyFor(db, profile);
  const fees = { ...settings, useHeliusSender: config.sender, heliusSenderTipSol: settings.senderMaxTipSol };
  let stopped = false;
  let online = false;
  let stopFeed: (() => void) | undefined;
  let retry: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  let confirmation: NodeJS.Timeout | undefined;
  const active = () => !stopped;
  const info = (message: string) => { if (!stopped) report(online && !message.startsWith('Connected') ? 'Connected · ' + message : message); };
  const enabled = config.rules.filter(rule => rule.on);
  async function initialize() {
    if (settings.sniperPaused) return info('Paused');
    if (!config.valuations.some(v => v.on) && !enabled.length) return info('No enabled rules');
    if (!wallet || !profile || !settings.hotWalletSecret) return info('Set a player profile and signing wallet');
    if (config.sender && !settings.heliusApiKey?.trim() && !(new URL(rpcUrl).hostname.endsWith('.helius-rpc.com') && new URL(rpcUrl).searchParams.get('api-key'))) return info('Add a Helius project key in Settings');
    const sdk = rentalSdk();
    const rpc = createSolanaRpc(rpcUrl);
    const needsRoster = config.valuations.some(v => v.on) || enabled.some(rule => rule.conditions.some(c => c.key === 'ship' || c.key === 'exclude'));
    const [factionName, protocol, catalog, borrower, clock] = await Promise.all([
      resolveBonusFaction(profile, rpcUrl), sdk.fetchConfig(rpcUrl), needsRoster ? shipCatalog(rpcUrl) : undefined,
      sdk.deriveBorrowerState(wallet), sdk.fetchChainNowSeconds(rpcUrl),
    ]);
    if (stopped) return;
    const offset = clock - Date.now() / 1000;
    const now = () => Math.floor(Date.now()/1000 + offset);
    const faction = FACTION_IDS[factionName];
    if (protocol.data.atlasMint !== ATLAS_MINT) throw new Error('Invalid mint');
    const [accept, borrowerState, ata] = await Promise.all([
      prepareAccept(wallet, profile, faction, protocol), rpc.getAccountInfo(borrower, { encoding:'base64' }).send(),
      sdk.deriveAssociatedTokenAccount(address(wallet),protocol.data.atlasMint),
    ]);
    if (stopped) return;
    let initializeBorrower = !borrowerState.value;
    type Candidate = { contract: Contract; rate: number; slot: number; metrics?: Metrics;
      outsideFaction?: boolean; triggered?: number; previousRate?: number };
    const current = new Map<string, Candidate>();
    const attempted = db.prepare('SELECT 1 FROM snipper_attempts WHERE opportunity=?');
    const busy = new Set<string>();
    const catalogNeeded = (rules: Strategy['rules']) => rules.some(r => r.conditions.some(c => c.key === 'ship' || c.key === 'exclude'));
    let preparing: { at: number; ready: ReturnType<typeof createSenderTransactionPreparer> } | undefined;
    function signer() {
      if (!preparing || Date.now() - preparing.at > 30000) {
        preparing = { at: Date.now(), ready: createSenderTransactionPreparer(fees, settings.hotWalletSecret) };
        preparing.ready.catch(() => { preparing = undefined; });
      }
      return preparing.ready;
    }
    async function evaluate(record: Candidate, received: number) {
      const {contract, slot} = record;
      const key = opportunity(contract);
      const listing = listingAt(contract, protocol, now());
      if (!listing || !online || stopped || !allowed() || attempted.get(key) || busy.has(key)) return;
      const rules = eligibleRules(config, listing);
      const valuing = valuationEligible(config, listing);
      if (!valuing && !rules.length) return;
      busy.add(key);
      const valid = () => !stopped && online && allowed() && current.get(contract.address) === record && Date.now() - received < 15000;
      try {
        // Start cold reads in parallel with classification. No contract refetch or simulation after matching.
        const [fleet, prepare] = await Promise.all([
          inspectFleet(rpcUrl, contract, faction, (valuing || catalogNeeded(rules)) ? catalog : undefined, slot, ata),
          signer(),
        ]);
        if (!valid()) return;
        if (!fleet) { record.outsideFaction = true; return; }
        record.metrics = fleet.metrics;
        // A timer should only match a newly affordable rule, never the startup inventory.
        if (record.previousRate && firstMatch(config, {...listing, rate:record.previousRate}, fleet.metrics)) return;
        const rule = firstMatch(config, listing, fleet.metrics);
        if (!rule) return;
        const cost = listing.rate * rule.days;
        const instructions = await accept(contract, rule.days, initializeBorrower);
        const signed = await prepare(instructions);
        const bytes = Buffer.from(signed.wire,'base64');
        if (bytes.length > 1232) return info(fleet.name + ' · transaction exceeds Solana size limit');
        const sig = getSignatureFromTransaction(getTransactionDecoder().decode(bytes));
        if (!valid()) return;
        const available = availableAtlasFromSnapshot(wallet, fleet.funding);
        if (available == null || available < cost) return info(fleet.name + ' · insufficient or unknown ATLAS balance');
        const elapsed = Date.now() - received;
        if (!claim(db, { opportunity:key, profile, wallet, signature:sig, height:signed.lastValidBlockHeight,
          fleet:fleet.name, days:rule.days, rate:listing.rate, elapsed }, config.maxRentals)) {
          return info(fleet.name + ' · duplicate or 24h limit reached');
        }
        recordPendingFunding(wallet, signed.wire, cost);
        const sent = fees.useHeliusSender
          ? submitPreparedToHelius(signed.wire, fees, AbortSignal.timeout(6000))
          : rpc.sendTransaction(signed.wire, {encoding:'base64',skipPreflight:true,maxRetries:0n}).send({abortSignal:AbortSignal.timeout(6000)});
        info(fleet.name + ' · sent in ' + elapsed + ' ms · confirmation pending');
        void sent.catch(() => info(fleet.name + ' · acknowledgement unavailable, checking signature'));
      } finally {
        busy.delete(key);
        const latest = current.get(contract.address);
        if (latest?.triggered && latest !== record && !stopped && opportunity(latest.contract) === key) launch(latest, latest.triggered);
      }
    }
    function launch(record: Candidate, received: number) {
      record.triggered = received;
      void evaluate(record, received).catch(() => info('Rental preparation failed · check RPC, Helius key and fleet data'));
    }
    function receive(row: MarketUpdate, initial: boolean) {
      const previous = current.get(row.address);
      current.delete(row.address);
      if (!row.data) return;
      const bytes = Buffer.from(row.data,'base64');
      if (!bytes.subarray(0,8).equals(discriminator)) return;
      const contract = { address:address(row.address), data:contractDecoder.decode(bytes) };
      if (contract.data.gameId !== MAINNET_SAGE_GAME || contract.data.owner === wallet
        || contract.data.ownerProfile === profile) return;
      const listing = listingAt(contract, protocol, now());
      if (!listing) return;
      const record = { contract, rate:listing.rate, slot:row.slot };
      current.set(row.address,record);
      if (!initial && (!previous || opportunity(previous.contract) !== opportunity(contract) || listing.rate < previous.rate))
        launch(record,row.changed);
    }
    stopFeed = watchContracts(db,rpcUrl,receive,connected => {
      online = connected;
      info(connected ? 'Connected · ' + factionName : 'Reconnecting');
    });
    async function discount(record: Candidate, previousRate: number) {
      const received = Date.now();
      const contract = await sdk.fetchContract(record.contract.address, rpcUrl);
      if (stopped || !online || current.get(contract.address) !== record ||
          opportunity(contract) !== opportunity(record.contract) || contract.data.owner !== record.contract.data.owner ||
          contract.data.gameId !== record.contract.data.gameId || contract.data.fleet !== record.contract.data.fleet) return;
      const listing = listingAt(contract, protocol, now());
      if (!listing || listing.rate >= previousRate) return;
      const next = { ...record, contract, previousRate, rate:listing.rate };
      current.set(contract.address,next);
      launch(next, received);
    }
    timer = setInterval(() => {
      if (!online || !allowed()) return;
      for (const record of current.values()) {
        const c = record.contract.data;
        if (!c.staleDiscountMaxBps || !c.staleSince || record.outsideFaction) continue;
        const listing = listingAt(record.contract, protocol, now());
        if (!listing || listing.rate >= record.rate) continue;
        const previousRate = record.rate;
        record.rate = listing.rate;
        const rules = eligibleRules(config, listing);
        const valuing = valuationEligible(config,listing);
        if (!valuing && !rules.length) continue;
        const before = {...listing,rate:previousRate};
        const previousRules = eligibleRules(config,before);
        const crossed = (valuing && !valuationEligible(config,before)) || rules.some(rule => !previousRules.includes(rule));
        const efficiency = rules.some(r => r.conditions.some(c => c.key === 'minMiningValue' || c.key === 'minCargoValue'));
        // Learn the roster once, then use cached metrics until the price crosses a threshold.
        if (!crossed) {
          if (!valuing && !efficiency) continue;
          const metrics = record.metrics;
          if (metrics && (!valuing || metrics.ships) &&
              (firstMatch(config,before,metrics) || !firstMatch(config,listing,metrics))) continue;
        }
        if (!attempted.get(opportunity(record.contract))) void discount(record, previousRate).catch(() => {
          if (!stopped) info('Could not read discounted listing');
        });
      }
    },1000);
    let settling = false;
    confirmation = setInterval(async () => {
      if (settling) return;
      settling = true;
      try {
        await settle(db,settings,active);
        if (initializeBorrower && !stopped && db.prepare("SELECT 1 FROM snipper_attempts WHERE wallet=? AND status='Rented'").get(wallet))
          initializeBorrower = false;
      } catch { /* Retry pending signatures on the next pass. */ }
      finally { settling = false; }
    },5000);
    info('Connecting · ' + factionName);
  }
  function start() {
    if (stopped) return;
    void initialize().catch(() => {
      if (stopped) return;
      info('Setup failed · retrying in 30s');
      retry = setTimeout(start,30000);
    });
  }
  start();
  function stop() {
    stopped = true;
    clearTimeout(retry);
    clearInterval(timer);
    clearInterval(confirmation);
    stopFeed?.();
    db.close();
  }
  return Object.assign(stop, { status: () => ({profile, attempts:recentAttempts(db, profile)}) });
}
