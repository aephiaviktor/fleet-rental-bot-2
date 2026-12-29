import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { BONUS_RPC_RETRY_MS, nextBonusCheck } from '../src/bonus-schedule.js';
import { BONUS_MARKET_CACHE_MS } from '../src/bonus-store.js';
import { selectBonusEntries } from '../src/bonus-strategy.js';

test('Electron shell keeps renderer sandboxed and runs both automated bid strategies in the main process', async () => {
  const main = await readFile('electron/main.cjs', 'utf8');
  assert.match(main, /contextIsolation:\s*true/);
  assert.match(main, /nodeIntegration:\s*false/);
  assert.match(main, /sandbox:\s*true/);
  assert.match(main, /readOnly:\s*false/);
  assert.match(main, /scheduleLcfsAttempts/);
  assert.match(main, /recordLcfsAttempt/);
  assert.match(main, /blocked:\$\{entry\.id\}:unavailable:\$\{nowMs\}/);
  assert.match(main, /const endKey = Number\.isFinite\(end\).+no-rental/);
  assert.match(main, /blocked:\$\{entry\.id\}:\$\{endKey\}:\$\{nowMs\}/);
  assert.match(main, /executeLcfsAttempt/);
  assert.match(main, /executeBonusBid/);
  assert.match(main, /safeStorage\.encryptString/);
  assert.match(main, /safeStorage\.decryptString/);
  assert.match(main, /configureInstance/);
  assert.match(main, /requestSingleInstanceLock/);
  assert.match(main, /INSTANCE\.title/);
  assert.match(main, /icon:\s*INSTANCE\.icon/);
});

test('FCFS checks due fleets at any rate, resumes its saved schedule, and retries a delayed handover', async () => {
  const main = await readFile('electron/main.cjs', 'utf8');
  const source = main.slice(main.indexOf('function scheduleBonusPoll('), main.indexOf('async function scheduleLcfsAttempts('));
  const initialTime = 2_000_000_000_000;
  const day = 86_400_000;
  let now = initialTime;
  let rentalEnd: number | null = now + 120_000;
  let timerDelay: number | undefined;
  let failingBid: string | undefined;
  let marketUnavailable = false;
  let status: { rows: Record<string, { nextCheckAtMs: number; detail?: string }> };
  const batches: string[][] = [];
  const attempts: string[] = [];
  const openingAttempts: string[] = [];
  const occupied = new Set<string>();
  const armed = (contractAddress: string) => ({ contractAddress, fcfs: true, maximumBidAtlas: 4000, market: true as const });
  let rules = [armed('one'), armed('two'), armed('later'), { ...armed('disabled'), fcfs: false }, armed('unsafe')];
  let saved = new Map([['later', { nextAtMs: now + day, handoverAtMs: null }], ['disabled', { nextAtMs: now, handoverAtMs: null }]]);
  const cachedObservations: Record<string, { endsAtMs: number | null }> = {};
  const modules = {
    'bonus-store': {
      loadBonusSettings: async () => ({ minimumRateAtlasPerDay: 3000, rules }),
      loadBonusSchedule: async () => saved,
      saveBonusSchedule: async (_directory: string, _profile: string, _wallet: string, checks: typeof saved) => { saved = checks; },
      bonusMarketCacheKey: () => 'scope',
      loadBonusMarketCache: async () => ({ observations: cachedObservations }),
      saveBonusMarketCache: async () => {},
    },
    'bonus-demand': { bonusDemandContext: () => ({ revision: 'rental' }) },
    'watchlist-store': { loadWatchlist: async () => ({ entries: [{ ...armed('unsafe'), enabled: true, canSafelyOperate: false }] }) },
    'bonus-schedule': { nextBonusCheck, BONUS_RPC_RETRY_MS },
    'rpc-fetch-limiter': { withRpcDeadline: (_signal: AbortSignal, operation: () => unknown) => operation() },
    'bonus-strategy': {
      selectBonusEntries, resolveBonusFaction: async () => 'MUD', chainNow: () => now,
      pollBonusFleets: async (contracts: string[]) => {
        batches.push(Array.from(contracts));
        if (marketUnavailable) throw new Error('RPC unavailable');
        return { outsideFaction: new Set(), fleets: new Map(contracts.map(contract => [contract, {
          raw: contract,
          snapshot: { activeRentalEndsAtMs: rentalEnd, rentalRateAtlasPerDay: contract === 'one' ? 441 : 3500, minimumDurationSeconds: 86400 },
        }])) };
      },
      bonusReservationPosition: (contract: string) => occupied.has(contract) ? 'other' : 'empty',
      planBonusReservation: () => ({ kind: 'blocked' }),
      executeBonusBid: async ({ contractAddress }: { contractAddress: string }, _rule: unknown, _fleet: unknown,
        _settings: unknown, _directory: unknown, _historyFile: unknown, _stillEnabled: unknown, openingOnly: boolean) => {
        attempts.push(contractAddress);
        if (openingOnly) openingAttempts.push(contractAddress);
        if (contractAddress === failingBid) throw new Error('RPC timed out');
        return { status: 'waiting', detail: 'Our bid is holding' };
      },
    },
  };
  const start = (startup = false) => runInNewContext(`${source}\npollBonusStrategy;`, {
    AbortSignal, Date: { now: () => now }, clearTimeout: () => { timerDelay = undefined; },
    setTimeout: (_callback: () => void, delay: number) => { timerDelay = delay; },
    bonusGeneration: 0, bonusTimer: null, bonusPolling: false, bonusStartupPending: startup, bonusSchedule: null, bonusStatus: { profile: '', rows: {} },
    bonusStatusScope: null, bonusMarketCaches: new Map(),
    mainWindow: { isDestroyed: () => false, webContents: { send(_channel: string, value: typeof status) { status = value; } } },
    app: { getPath: () => '/data' }, watchlistPath: () => '/watchlist', historyDatabasePath: () => '/history',
    domainModule: async (name: keyof typeof modules) => modules[name],
    loadRuntimeSettings: async () => ({
      playerProfile: 'profile', walletAddress: 'wallet', useHeliusSender: false,
      bonusSender: { useHeliusSender: false }, hotWalletSecret: 'test', rpcUrl: 'rpc',
    }),
    requireAephiaAccess: async () => {},
  });
  await start()();
  assert.deepEqual(batches, [['one', 'two']]);
  assert.deepEqual(attempts, ['one', 'two']);
  assert.equal(saved.has('disabled'), false);
  assert.equal(timerDelay, 130_000);

  const poll = start();
  await poll();
  assert.equal(batches.length, 1);
  assert.equal(timerDelay, 130_000);
  assert.equal(status!.rows.one.nextCheckAtMs, now + 130_000);
  assert.equal(status!.rows.later.nextCheckAtMs, now + day);
  now += 130_000;
  rentalEnd = null;
  await poll();
  assert.deepEqual(batches[1], ['one', 'two']);
  assert.equal(timerDelay, 60_000);
  now += 60_000;
  rentalEnd = now + 5 * day;
  await poll();
  assert.equal(saved.get('one')?.nextAtMs, now + day);
  assert.equal(saved.get('two')?.nextAtMs, now + day);
  assert.equal(cachedObservations.one.endsAtMs, rentalEnd);
  now += day;
  await poll();
  assert.deepEqual(batches.at(-1), ['one', 'two', 'later']);
  assert.equal(timerDelay, day);

  now += day;
  failingBid = 'one';
  await poll();
  assert.equal(timerDelay, 15 * 60_000);
  assert.match(status!.rows.one.detail!, /retry scheduled/);
  assert.equal(status!.rows.two.nextCheckAtMs, now + day);

  rules = [];
  await poll();
  assert.equal(timerDelay, undefined);
  assert.equal(saved.size, 0);

  rules = [armed('open'), armed('occupied'), { ...armed('disabled'), fcfs: false }, armed('unsafe')];
  occupied.add('occupied');
  const checkAtMs = now + day;
  saved.set('open', { nextAtMs: checkAtMs, handoverAtMs: null });
  saved.set('occupied', { nextAtMs: checkAtMs, handoverAtMs: null });
  rentalEnd = now + 5 * day;
  const startupPoll = start(true);
  const attemptsBeforeStartup = attempts.length;
  marketUnavailable = true;
  await startupPoll();
  assert.equal(attempts.length, attemptsBeforeStartup);
  assert.equal(timerDelay, BONUS_RPC_RETRY_MS);
  now += BONUS_RPC_RETRY_MS;
  marketUnavailable = false;
  await startupPoll();
  assert.deepEqual(batches.at(-1), ['open', 'occupied']);
  assert.deepEqual(attempts.slice(attemptsBeforeStartup), ['open']);
  assert.deepEqual(openingAttempts, ['open']);
  assert.equal(status!.rows.open.nextCheckAtMs, checkAtMs);
  assert.equal(status!.rows.occupied.nextCheckAtMs, checkAtMs);
  const batchesAfterStartup = batches.length;
  await startupPoll();
  assert.equal(batches.length, batchesAfterStartup);
  now = checkAtMs;
  await startupPoll();
  assert.deepEqual(attempts.slice(-2), ['open', 'occupied']);
  assert.deepEqual(openingAttempts, ['open']);
});

test('renderer uses a restrictive content security policy', async () => {
  const html = await readFile('ui/index.html', 'utf8');
  assert.match(html, /default-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\//);
});

test('layout follows My Star Atlas with collapsible left navigation and settings drawer', async () => {
  const html = await readFile('ui/index.html', 'utf8');
  const renderer = await readFile('ui/app.js', 'utf8');
  assert.match(html, /class="left-nav"/);
  assert.match(html, /id="sidebar-toggle"/);
  assert.match(html, /id="open-settings"/);
  assert.match(html, /id="open-rpc-usage"/);
  assert.match(html, /class="nav-columns"/);
  assert.match(html, /id="column-options"/);
  assert.doesNotMatch(html, /id="columns-button"/);
  assert.doesNotMatch(html, /id="refresh-button"/);
  assert.match(html, /class="settings-drawer"/);
  assert.match(html, /Aephia API key/);
  assert.match(html, />Player Profile</);
  assert.doesNotMatch(html, /USTUR player profile/);
  assert.match(html, /id="profile-faction"/);
  assert.match(renderer, /getPlayerFaction/);
  assert.match(renderer, /Checking…/);
  assert.match(renderer, /Unknown/);
  assert.match(renderer, /nav-collapsed/);
  assert.match(renderer, /Status unavailable/);
  assert.doesNotMatch(renderer, /summary-locked|summary-defenses|summary-enabled|summary-refreshed/);
  assert.match(renderer, /Stored securely — enter a new value to replace/);
  assert.doesNotMatch(html, /Refresh interval seconds/);
  assert.match(html, /Shared across MUD \/ ONI \/ UST/);
  assert.match(html, /id="settings-rpc-rate"/);
  assert.doesNotMatch(html, /id="settings-use-limiter"/);
  assert.match(renderer, /getNextRefreshDelay/);
  assert.match(renderer, /refresh\(\[id\]\)/);
  assert.match(renderer, /loadCachedWatchlist/);
  assert.doesNotMatch(renderer, /setInterval/);
  assert.match(renderer, /Cached —/);
  assert.match(renderer, /Estimated net value \/ day/);
  assert.match(renderer, /UNKNOWN — BIDDING/);
  assert.match(renderer, /Profile ownership could not be verified; acquisition-first fallback active/);
  assert.match(html, /id="add-rule-row-btn"/);
  assert.match(html, /id="rental-rules-body"/);
  assert.doesNotMatch(html, /class="settings-rail"/);
});

test('update control mirrors the established upper-right modal workflow', async () => {
  const [html, styles, renderer, preload, main] = await Promise.all([
    readFile('ui/index.html', 'utf8'),
    readFile('ui/styles.css', 'utf8'),
    readFile('ui/app.js', 'utf8'),
    readFile('electron/preload.cjs', 'utf8'),
    readFile('electron/main.cjs', 'utf8'),
  ]);
  assert.match(html, /class="panel-toolbar"[\s\S]*id="update-btn"/);
  assert.match(html, /id="update-modal"/);
  assert.match(html, /id="update-current-version"/);
  assert.match(html, /id="update-latest-version"/);
  assert.match(html, /id="update-confirm-btn"/);
  assert.match(styles, /\.update-btn\.update-available/);
  assert.match(renderer, /void checkForUpdates\(\)/);
  assert.match(renderer, /classList\.toggle\('update-available'/);
  assert.match(renderer, /downloadUpdateAndRestart/);
  assert.match(preload, /updates:check/);
  assert.match(preload, /updates:download-and-restart/);
  assert.match(preload, /update:progress/);
  assert.match(main, /releases\/latest/);
  assert.match(main, /PORTABLE_EXECUTABLE_FILE/);
  assert.match(main, /createHash\('sha256'\)/);
  assert.match(main, /confirmUpdateReadiness/);
  assert.match(main, /requireTrustedUpdaterRenderer/);
  assert.match(main, /senderFrame !== mainWindow\.webContents\.mainFrame/);
});

test('watchlist writes are exposed only through the validated IPC boundary', async () => {
  const preload = await readFile('electron/preload.cjs', 'utf8');
  const main = await readFile('electron/main.cjs', 'utf8');
  assert.match(preload, /saveWatchlist/);
  assert.doesNotMatch(preload, /require\(['"]node:fs/);
  assert.match(main, /saveWatchlist\(watchlistPath\(\), document\)/);
  assert.match(main, /refreshWatchlist\(selectedEntries, settings\)/);
  assert.match(main, /saveCachedRow/);
  assert.match(main, /mergeRefreshWithCache/);
  assert.match(main, /installLimitedRpcFetch/);
  assert.match(main, /withUrgentRpcPriority/);
  assert.match(main, /refresh:next-delay/);
  assert.match(preload, /watchlist:cached/);
  assert.match(preload, /watchlist:refresh', entryIds/);
  assert.match(main, /prepareReservationReview\(entry, settings\)/);
  assert.match(preload, /reservation:review/);
  assert.match(main, /simulateReservation\(entry, settings\)/);
  assert.match(preload, /reservation:simulate/);
  assert.match(preload, /getPlayerFaction/);
  assert.match(main, /profile:faction/);
});

test('Aephia access is a non-dismissible fail-closed application gate', async () => {
  const [html, styles, renderer, preload, main, access] = await Promise.all([
    readFile('ui/index.html', 'utf8'),
    readFile('ui/styles.css', 'utf8'),
    readFile('ui/app.js', 'utf8'),
    readFile('electron/preload.cjs', 'utf8'),
    readFile('electron/main.cjs', 'utf8'),
    readFile('src/aephia-access.ts', 'utf8'),
  ]);
  assert.match(html, /id="aephia-access-gate"/);
  assert.match(html, /First, enter your Aephia API key/);
  assert.match(html, /id="aephia-unlock-key"/);
  assert.doesNotMatch(html.match(/id="aephia-access-gate"[\s\S]*?<\/form>/)?.[0] ?? '', /RPC URL/i);
  assert.match(styles, /\.access-gate/);
  assert.match(renderer, /getAephiaAccessStatus/);
  assert.match(renderer, /verifyAephiaApiKey/);
  assert.match(renderer, /bootUnlocked/);
  assert.match(preload, /access:status/);
  assert.match(preload, /access:unlock/);
  assert.match(access, /https:\/\/api\.aephia\.com\/token\/validate/);
  assert.match(main, /requireAephiaAccess/);
  for (const channel of ['watchlist:load', 'watchlist:cached', 'watchlist:save', 'settings:load', 'settings:save', 'settings:remove-hot-wallet', 'profile:faction', 'rpc-limiter:status', 'rpc-usage:day', 'refresh:next-delay', 'updates:check', 'updates:download-and-restart', 'watchlist:refresh', 'reservation:review', 'reservation:simulate', 'lcfs:state', 'bonus:load', 'bonus:market', 'bonus:demand', 'bonus:save']) {
    const start = main.indexOf(`ipcMain.handle('${channel}'`);
    assert.notEqual(start, -1, `${channel} handler must exist`);
    assert.match(main.slice(start, start + 220), /await requireAephiaAccess\(\)/, `${channel} must fail closed behind Aephia access`);
  }
  assert.match(main, /Aephia API key required/);
  assert.match(main, /Aephia API key validation required/);
  assert.match(main, /clearLcfsTimers/);
});

test('repeat clicks toggle each column picker and switching panels closes other pickers', async () => {
  const [html, renderer] = await Promise.all([readFile('ui/index.html', 'utf8'), readFile('ui/app.js', 'utf8')]);
  assert.match(html, /id="reservation-columns" class="nav-columns"[^>]*hidden/);
  assert.match(html, /id="history-columns" class="nav-columns" hidden/);
  assert.match(html, /id="earnings-panel"[^>]* hidden/);
  const ids = ['open-reservations', 'open-history', 'open-earnings', 'open-bonus', 'open-snipper', 'snipper-panel', 'reservations-panel', 'history-panel', 'earnings-panel', 'bonus-panel', 'reservation-columns', 'history-columns', 'bonus-columns'];
  const elements = new Map(ids.map(id => [id, { hidden: true, classList: { toggle() {} } }]));
  const source = renderer.slice(renderer.indexOf('const mainPanels ='), renderer.indexOf('async function showRentalHistory'));
  const select = runInNewContext(`${source}\nselectMainPanel;`, { $: (id: string) => elements.get(id) });
  select('open-reservations');
  assert.equal(elements.get('reservations-panel')!.hidden, false);
  assert.equal(elements.get('reservation-columns')!.hidden, true);
  select('open-reservations');
  assert.equal(elements.get('reservation-columns')!.hidden, false);
  select('open-reservations');
  assert.equal(elements.get('reservation-columns')!.hidden, true);
  select('open-history');
  select('open-history');
  assert.equal(elements.get('history-columns')!.hidden, false);
  select('open-bonus');
  assert.equal(elements.get('bonus-panel')!.hidden, false);
  assert.equal(elements.get('history-columns')!.hidden, true);
  select('open-bonus');
  assert.equal(elements.get('bonus-columns')!.hidden, false);
  select('open-snipper');
  assert.equal(elements.get('bonus-columns')!.hidden, true);
  assert.equal(elements.get('snipper-panel')!.hidden, false);
  assert.equal(elements.get('bonus-panel')!.hidden, true);
  select('open-earnings');
  assert.equal(elements.get('earnings-panel')!.hidden, false);
  for (const id of ['reservation-columns', 'history-columns', 'bonus-columns', 'history-panel', 'reservations-panel', 'bonus-panel']) {
    assert.equal(elements.get(id)!.hidden, true);
  }
});

test('ATLAS Earned places both bids between locked ATLAS and bonus and displays at most two decimals', async () => {
  const [html, renderer] = await Promise.all([readFile('ui/index.html', 'utf8'), readFile('ui/app.js', 'utf8')]);
  const header = html.match(/class="rules-table earnings-table">\s*<thead>(.*?)<\/thead>/)?.[1] ?? '';
  assert.deepEqual([...header.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map(([, label]) => label),
    ['Fleet', 'Outbid at (UTC)', 'Time held', 'ATLAS locked', 'My bid', 'Challenger bid', 'Bonus earned', 'SOL fees (ATLAS)', 'Net profit (ATLAS)', 'APR']);

  class Element {
    title = '';
    children: Element[] = [];
    constructor(public textContent = '') {}
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren() { this.children.length = 0; }
    setAttribute() {}
  }
  const elements = new Map(['earnings-total', 'earnings-apr', 'earnings-body', 'earnings-status', 'claim-history-body', 'claim-history-table', 'claim-history-status'].map(id => [id, new Element()]));
  const numberFormatter = renderer.slice(renderer.indexOf('const n='), renderer.indexOf('\n'));
  const source = renderer.slice(renderer.indexOf('function renderAtlasEarnings'), renderer.indexOf('async function showAtlasEarnings'));
  const render = runInNewContext(`${numberFormatter}\n${source}\nrenderAtlasEarnings;`, {
    $: (id: string) => elements.get(id), el: (_tag: string, value: string) => new Element(value),
    RulesDisplay: { utc: () => '2026-10-29 17:04:31 UTC' }, heldTime: () => '2d',
  });
  render({ configured: true, claims:[{at:1234,amount:221147.80064,signature:'claim-signature',walletLabel:'Hot',borrower:'hot-address'}], totalBonusAtlas: 218.9781, aprPct: 42.1234, verifiedCount: 1, aprCount: 1, rows: [{
    fleetName: 'TPT-M', atlasLocked: 49945.1234, myBid: { amount: 12.3456, currency: 'Points' },
    challengerBid: { amount: 2404.129, currency: 'ATLAS' }, bonusAtlas: 218.9781, aprPct: 42.1234,
    bidCostSol: 0.0002053, solFeesAtlas: 161.3544, netProfitAtlas: 57.6237,
  }] });
  const formatted = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
  assert.match(html,/Claimable Atlas Hot wallet/);
  const cells = elements.get('claim-history-body')!.children[0].children;
  assert.equal(cells[0].textContent,'2026-10-29 17:04:31');
  assert.equal(cells[1].textContent,formatted(221147.80064));
  assert.equal(cells[2].textContent,'Hot');
  assert.equal(cells[2].title,'hot-address');
  assert.equal(cells[3].children[0].textContent,'View on Solscan');
  assert.equal(elements.get('earnings-total')!.textContent, `${formatted(218.9781)} ATLAS`);
  assert.equal(elements.get('earnings-apr')!.textContent, `${formatted(42.1234)}%`);
  assert.deepEqual(elements.get('earnings-body')!.children[0].children.slice(3).map(cell => cell.textContent), [
    formatted(49945.1234), `${formatted(12.3456)} Points`, `${formatted(2404.129)} ATLAS`, formatted(218.9781),
    formatted(161.3544), formatted(57.6237), `${formatted(42.1234)}%`,
  ]);
});

test('reservations panel reports only recent completed LCFS outcomes', async () => {
  const [html, renderer, display, preload, main] = await Promise.all([
    readFile('ui/index.html', 'utf8'),
    readFile('ui/app.js', 'utf8'),
    readFile('ui/rules-display.js', 'utf8'),
    readFile('electron/preload.cjs', 'utf8'),
    readFile('electron/main.cjs', 'utf8'),
  ]);
  const note = html.indexOf('id="lcfs-outcome-note"');
  const zeroBid = html.indexOf('class="zero-bid-note"');
  assert.ok(note > -1, 'outcome note must exist');
  assert.ok(note < zeroBid, 'outcome note must sit before the zero-bid note');
  assert.match(preload, /getLcfsState: \(\) => ipcRenderer\.invoke\('lcfs:state'\)/);
  assert.match(main, /ipcMain\.handle\('lcfs:state'/);
  assert.match(renderer, /renderLcfsOutcomes/);
  assert.match(renderer, /getLcfsState\(\)/);
  assert.match(renderer, /lcfsOutcomeLines/);
  assert.ok(renderer.includes("lines.join('\\n')"));
  assert.match(display, /LCFS bid sent/);
  assert.match(display, /no LCFS bid sent/);
  assert.doesNotMatch(renderer, /no LCFS attempt recorded yet/);
});

test('RPC Usage shows request telemetry instead of limiter settings', async () => {
  const [html, renderer, preload, main] = await Promise.all([
    readFile('ui/index.html', 'utf8'),
    readFile('ui/app.js', 'utf8'),
    readFile('electron/preload.cjs', 'utf8'),
    readFile('electron/main.cjs', 'utf8'),
  ]);
  assert.match(html, /id="rpc-usage-date"/);
  assert.match(html, /id="rpc-usage-instance"/);
  assert.match(html, /id="rpc-usage-method"/);
  assert.match(html, /UTC-day total/);
  assert.match(html, /Filtered subtotal/);
  assert.match(html, /<th>Method<\/th><th>Requests<\/th><th>Day share<\/th><th>Retries<\/th><th>Instance \/ provider<\/th>/);
  assert.doesNotMatch(html, /id="rpc-status"|id="rpc-rate"|id="rpc-state-file"/);
  assert.match(renderer, /getRpcUsageDay\(utcDate\)/);
  assert.match(renderer, /row\.instance===instance/);
  assert.match(renderer, /row\.method===method/);
  assert.match(preload, /getRpcUsageDay: \(utcDate\) => ipcRenderer\.invoke\('rpc-usage:day', utcDate\)/);
  assert.match(main, /ipcMain\.handle\('rpc-usage:day'/);
});

test('Bonus Strategy lists active rentals and sorts by verified wallet counts as diagnostics arrive', async () => {
  const [html, renderer, main] = await Promise.all([
    readFile('ui/index.html', 'utf8'), readFile('ui/app.js', 'utf8'), readFile('electron/main.cjs', 'utf8'),
  ]);
  class Element {
    children: Element[] = [];
    value = '';
    hidden = false;
    classList = { toggle() {} };
    attributes = new Map<string, string>();
    constructor(public textContent = '') {}
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren() { this.children.length = 0; }
    contains() { return false; }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    removeAttribute(name: string) { this.attributes.delete(name); }
  }
  const ids = ['bonus-panel', 'bonus-search', 'bonus-min-rate', 'bonus-body', 'bonus-status', 'bonus-market-status', 'bonus-scan',
    'bonus-demand-status'];
  const elements = new Map<string, object>(ids.map(id => [id, new Element()]));
  const headers = new Map(Array.from(html.matchAll(/<th scope="col"( aria-sort="ascending")?><button type="button" data-bonus-sort="(\w+)">([^<]+)<\/button>/g),
    ([, ascending, column, label]) => {
      const header = new Element(label);
      if (ascending) header.setAttribute('aria-sort', 'ascending');
      return [column, header];
    }));
  type HeaderButton = { dataset: { bonusSort: string }; parentElement: Element };
  const head = {
    children: Array.from(headers.values()),
    onclick: (_event: { target: { closest: () => HeaderButton } }) => {},
    querySelector: () => Array.from(headers.values()).find(header => header.attributes.has('aria-sort')),
  };
  elements.set('bonus-head', head);
  const clickSort = (column: string) => head.onclick({
    target: { closest: () => ({ dataset: { bonusSort: column }, parentElement: headers.get(column)! }) },
  });
  const demand = new Map<string, { revision?: string; diagnostic: { status: string; wallets?: number; outbids?: {count:number;total:number;maximum:number}[] } }>([['incomplete', { diagnostic: { status: 'incomplete-history' } }],
    ['zero', { diagnostic: { status: 'verified', wallets: 0 } }], ['three', { diagnostic: { status: 'verified', wallets: 3, outbids:[{count:2,total:100,maximum:90},{count:1,total:20,maximum:20}] } }],
    ['twelve', { diagnostic: { status: 'verified', wallets: 12, outbids:[{count:1,total:60,maximum:60}] } }]]);
  const now = Date.now();
  const rows = [['unchecked', 3500], ['incomplete', 3500], ['zero', 3500], ['three', 3500], ['twelve', 3500], ['below-rate', 2999],
    ['waiting', 3500, null], ['expired', 3500, now - 1]]
    .map(([contractAddress, rate, endsAtMs = now + 60_000]) => ({
      contractAddress, fleetName: contractAddress, rate, endsAtMs, minimumSeconds: 86400,
      bidAtlas: contractAddress === 'incomplete' ? null : contractAddress === 'twelve' ? 12 : 3,
      position: contractAddress === 'zero' ? 'ours' : contractAddress === 'three' ? 'other' : 'empty',
    }));
  const observations: Record<string, object> = {};
  const sources = [
    renderer.slice(renderer.indexOf('let bonusSort = '), renderer.indexOf('async function scanBonusMarket(')),
    renderer.slice(renderer.indexOf('function bonusDemandLabel('), renderer.indexOf('function showBonusDemand(')),
  ];
  const rules = ['zero', 'three', 'waiting', 'expired'].map(contractAddress => ({
    contractAddress, fcfs: true, market: true, maximumBidAtlas: 5000,
  }));
  const render = runInNewContext(`${sources.join('\n')}\nrenderBonusStrategy;`, {
    $: (id: string) => elements.get(id), el: (_tag: string, text: string) => new Element(text),
    input: () => new Element(), n: String, heldTime: String,
    document: { activeElement: null }, S: { settings: { playerProfile: 'p', rpcUrl: 'r' }, live: new Map() },
    bonusStrategy: { profile: 'p', configuration: { minimumRateAtlasPerDay: 3000, rules } },
    bonusMarket: { profile: 'p', rpcUrl: 'r', report: { rows, faction: 'MUD', fetchedAtMs: 1, observations }, demand },
    bonusMarketRequest: null, bonusDemandRequest: null, RulesDisplay: { utc: String },
    latestBonusStatus: { profile: 'p', rows: { three: { nextCheckAtMs: now + 60_000 } } },
    bonusError: '', bonusSaving: false, bonusDemandError: '',
  });
  render();
  const body = elements.get('bonus-body') as Element;
  const rendered = body.children.map(row => [row.children[0].textContent,
    (row.children[10]?.children[0] ?? row.children[10])?.textContent]);
  assert.deepEqual(rendered, [['incomplete', 'History incomplete'], ['three', '3 wallets'], ['twelve', '12 wallets'],
    ['unchecked', '—'], ['zero', '0 wallets']]);
  const statusOf = (name: string) => body.children.find(row => row.children[0].textContent === name)!.children[9].children;
  assert.equal(statusOf('zero')[0].textContent, 'Our bid is holding');
  assert.equal(statusOf('three')[0].textContent, 'Other bid is holding');
  assert.match(statusOf('three')[1].textContent, /^Next FCFS check in /);
  assert.equal(statusOf('unchecked')[0].textContent, 'Reservation available');
  const fleetOrder = () => body.children.map(row => row.children[0].textContent);
  clickSort('avgOutbid');
  assert.deepEqual(fleetOrder().slice(0,2), ['twelve','three']);
  clickSort('maxOutbid');
  assert.equal(fleetOrder()[0],'three');
  assert.deepEqual(body.children[0].children.slice(11).map(cell=>cell.textContent),['40','90']);
  clickSort('wallets');
  assert.equal(headers.get('duration')!.attributes.has('aria-sort'), false);
  assert.equal(headers.get('wallets')!.attributes.get('aria-sort'), 'descending');
  assert.deepEqual(fleetOrder(), ['twelve', 'three', 'zero', 'incomplete', 'unchecked']);
  clickSort('wallets');
  assert.equal(headers.get('wallets')!.attributes.get('aria-sort'), 'ascending');
  assert.deepEqual(fleetOrder(), ['zero', 'three', 'twelve', 'incomplete', 'unchecked']);
  demand.set('unchecked', { diagnostic: { status: 'verified', wallets: 5 } });
  render();
  assert.deepEqual(fleetOrder(), ['zero', 'three', 'unchecked', 'twelve', 'incomplete']);
  clickSort('nextBid');
  assert.equal(headers.get('wallets')!.attributes.has('aria-sort'), false);
  assert.deepEqual(fleetOrder(), ['three', 'unchecked', 'zero', 'twelve', 'incomplete']);
  clickSort('nextBid');
  assert.deepEqual(fleetOrder(), ['twelve', 'three', 'unchecked', 'zero', 'incomplete']);
  const search = elements.get('bonus-search') as Element;
  search.value = '  HRe  ';
  headers.get('rate')!.hidden = true;
  render();
  assert.deepEqual(fleetOrder(), ['three']);
  assert.equal(body.children[0].children[1].hidden, true);
  assert.equal(body.children[0].children[2].hidden, false);
  search.value = 'missing';
  render();
  assert.deepEqual(fleetOrder(), []);
  assert.match((elements.get('bonus-status') as Element).textContent, /No fleet names/);
  search.value = '';
  render();
  assert.deepEqual(fleetOrder(), ['twelve', 'three', 'unchecked', 'zero', 'incomplete']);
  rows.find(row => row.contractAddress === 'three')!.rate = 2999;
  render();
  assert.ok(fleetOrder().includes('three'));
  assert.match(statusOf('three')[1].textContent, /^Next FCFS check in /);
  assert.ok(!fleetOrder().includes('below-rate'));
  rules.find(rule => rule.contractAddress === 'three')!.fcfs = false;
  render();
  assert.ok(!fleetOrder().includes('three'));
  const previous = rows.find(row => row.contractAddress === 'zero')!;
  previous.endsAtMs = now - 1;
  observations.zero = { ...previous, faction: 'MUD', checkedAtMs: now, endsAtMs: now + 86_400_000, position: 'other',
    demand: { revision: 'new-period' } };
  render();
  assert.ok(fleetOrder().includes('zero'));
  assert.equal(statusOf('zero')[0].textContent, 'Other bid is holding');
  const demandForZero = () => body.children.find(row => row.children[0].textContent === 'zero')!.children[10]!;
  assert.equal(demandForZero().textContent, '—');
  demand.set('zero', { revision: 'new-period', diagnostic: { status: 'verified', wallets: 0 } });
  render();
  assert.equal(demandForZero().children[0].textContent, '0 wallets');
  const scan = renderer.slice(renderer.indexOf('async function scanBonusMarket('), renderer.indexOf('function bonusDemandLabel('));
  assert.match(scan, /void checkBonusDemand\(\)/);
  assert.doesNotMatch(renderer, /bonus-check-demand/);
  const bidding = main.slice(main.indexOf('async function pollBonusStrategy('), main.indexOf('async function scheduleLcfsAttempts('));
  assert.match(bidding, /executeBonusBid/);
  assert.doesNotMatch(bidding, /diagnoseBonusDemand|verifyBonusDemand/);
});

test('Bonus Strategy reuses market and verified demand until their refresh conditions are met', async () => {
  const main = await readFile('electron/main.cjs', 'utf8');
  const source = main.slice(main.indexOf("ipcMain.handle('bonus:market'"), main.indexOf("ipcMain.handle('bonus:save'"));
  const observed = { contractAddress: 'fleet', demand: { revision: 'first-period' } };
  const data = {
    market: { faction: 'MUD', rows: [observed], fetchedAtMs: 1_000_000 },
    proofs: { fleet: { revision: 'first-period', diagnostic: { status: 'verified', wallets: 0 } } },
    observations: {} as Record<string, object>,
  };
  let now = data.market.fetchedAtMs + BONUS_MARKET_CACHE_MS - 1;
  let discoveries = 0;
  let factions = 0;
  let demandReads = 0;
  let marketUnavailable = false;
  const cache = { ready: Promise.resolve(data), pending: null, save: async () => {} };
  const modules = {
    'bonus-store': { BONUS_MARKET_CACHE_MS },
    'bonus-strategy': {
      resolveBonusFaction: async () => { factions++; return 'MUD'; },
      discoverBonusMarket: async () => {
        discoveries++;
        if (marketUnavailable) throw new Error('RPC unavailable');
        return [observed];
      },
    },
    'bonus-demand': { diagnoseBonusDemand: async () => { demandReads++; return { status: 'verified', wallets: 1 }; } },
    'rpc-fetch-limiter': { withRpcDeadline: (_signal: AbortSignal, action: () => unknown) => action() },
  };
  const handlers: Record<string, (...args: unknown[]) => Promise<any>> = {};
  runInNewContext(source, {
    ipcMain: { handle: (name: string, handler: typeof handlers[string]) => { handlers[name] = handler; } },
    requireAephiaAccess: async () => {}, requireTrustedUpdaterRenderer() {},
    Date: { now: () => now }, AbortSignal,
    loadRuntimeSettings: async () => ({ playerProfile: 'p', rpcUrl: 'rpc', walletAddress: 'wallet' }),
    getBonusMarketCache: async () => cache, domainModule: async (name: keyof typeof modules) => modules[name],
  });
  const market = handlers['bonus:market'];
  const demand = handlers['bonus:demand'];
  assert.equal((await market(null, false, true)).proofs.fleet.diagnostic.wallets, 0);
  assert.equal((await market(null, false)).fetchedAtMs, data.market.fetchedAtMs);
  assert.equal((await demand(null, 'p', ['fleet']))[0].diagnostic.wallets, 0);
  assert.deepEqual([discoveries, factions, demandReads], [0, 0, 0]);

  now++;
  const [refreshed] = await Promise.all([market(null, false), market(null, false)]);
  assert.equal(refreshed.fetchedAtMs, now);
  assert.deepEqual([discoveries, factions, demandReads], [1, 1, 0]);
  data.observations.fleet = { faction: 'MUD', checkedAtMs: now + 1, demand: { revision: 'next-period' } };
  assert.equal((await demand(null, 'p', ['fleet']))[0].diagnostic.wallets, 1);
  assert.equal((await demand(null, 'p', ['fleet']))[0].diagnostic.wallets, 1);
  assert.equal(demandReads, 1);

  marketUnavailable = true;
  const fallback = await market(null, true);
  assert.equal(discoveries, 2);
  assert.ok(fallback.error);
  assert.equal(fallback.fetchedAtMs, refreshed.fetchedAtMs);
  assert.equal(fallback.rows[0].contractAddress, 'fleet');
});

test('threshold edits skip newly hidden fleets and reuse in-flight outbid results when shown again', async () => {
  const renderer = await readFile('ui/app.js', 'utf8');
  const source = renderer.slice(renderer.indexOf('function activeBonusListings('), renderer.indexOf('function renderBonusStrategy('))
    + renderer.slice(renderer.indexOf('async function checkBonusDemand('), renderer.indexOf('async function showBonusStrategy('));
  const rows = [1000, 2000, 3000].map(rate => ({
    rate, contractAddress: String(rate), endsAtMs: Date.now() + 60000, demand: { revision: 'one' },
  }));
  const configuration = { minimumRateAtlasPerDay: 1000, rules: [] };
  const calls: string[] = [];
  const check = runInNewContext(source + '\ncheckBonusDemand', {
    $: () => ({ hidden: false }), S: { settings: { rpcUrl: 'rpc', playerProfile: 'p', hotWalletAddress: 'w', rpcRequestsPerSecond: 1 } },
    bonusMarket: { profile: 'p', rpcUrl: 'rpc', walletAddress: 'w', report: { rows }, demand: new Map() },
    bonusStrategy: { profile: 'p', configuration }, latestBonusStatus: null, bonusDemandRequest: null,
    bonusDemandError: '', renderBonusStrategy() {},
    window: { fleetRentalBot: { checkBonusDemand: async (_: string, contracts: string[]) => {
      calls.push(...contracts);
      if (calls.length === 1) configuration.minimumRateAtlasPerDay = 3000;
      return contracts.map(contract => ({ contract, revision: rows.find(row => row.contractAddress === contract)!.demand.revision,
        diagnostic: { status: 'verified', outbids: [] } }));
    } } },
  });
  await check();
  assert.deepEqual(calls, ['1000', '3000']);
  configuration.minimumRateAtlasPerDay = 1000;
  await check();
  configuration.minimumRateAtlasPerDay = 3000;
  await check();
  configuration.minimumRateAtlasPerDay = 1000;
  await check();
  assert.deepEqual(calls, ['1000', '3000', '2000']);
  rows[2].demand.revision = 'two';
  await check();
  assert.deepEqual(calls, ['1000', '3000', '2000', '3000']);
});

test('saving only the Bonus threshold leaves the FCFS scheduler alone', async () => {
  const main = await readFile('electron/main.cjs', 'utf8');
  const source = main.slice(main.indexOf("ipcMain.handle('bonus:save'"), main.indexOf("ipcMain.handle('sender:check'"));
  let refreshes = 0;
  const save = runInNewContext(source.replace("ipcMain.handle('bonus:save',", '('), {
    requireAephiaAccess() {}, requireTrustedUpdaterRenderer() {}, app: { getPath: () => 'directory' },
    loadRuntimeSettings: () => ({ playerProfile: 'p' }), refreshBonusStrategy: () => refreshes++,
    domainModule: () => ({
      loadBonusSettings: () => ({ minimumRateAtlasPerDay: 3000, rules: [] }),
      saveBonusSettings: (_: string, profile: string, value: unknown) => value,
    }),
  });
  await save(null, 'p', { minimumRateAtlasPerDay: 2000, rules: [] });
  assert.equal(refreshes, 0);
  await save(null, 'p', { minimumRateAtlasPerDay: 2000, rules: [{ contractAddress: 'fleet', fcfs: true }] });
  assert.equal(refreshes, 1);
});

test('Bonus sidebar double-click toggles once and saved columns survive reopening without a market reload', async () => {
  const renderer = await readFile('ui/app.js', 'utf8');
  const source = [
    renderer.slice(renderer.indexOf('const mainPanels ='), renderer.indexOf('async function showRentalHistory')),
    renderer.slice(renderer.indexOf('function setupBonusColumns()'), renderer.indexOf('bonusHead.onclick =')),
    renderer.slice(renderer.indexOf('setupBonusColumns();'), renderer.indexOf("$('bonus-scan').onclick")),
  ].join('\n');
  const prefs = new Map<string,string>();
  function open() {
    const nav = { onclick: (_: {detail: number}) => {}, classList: { toggle() {} } };
    const picker = { hidden: true };
    const checks: {checked: boolean; disabled: boolean; onchange: () => void}[] = [];
    const bonusHeaders = ['name', 'rate'].map(bonusSort => ({
      hidden: false, textContent: bonusSort, querySelector: () => ({ dataset: { bonusSort } }),
    }));
    let loads = 0;
    runInNewContext(source, {
      bonusHeaders, showBonusStrategy: () => loads++, renderBonusStrategy() {},
      $: (id: string) => id === 'open-bonus' ? nav : id === 'bonus-columns' ? picker
        : { classList: { toggle() {} }, append() {} },
      localStorage: { getItem: prefs.get.bind(prefs), setItem: prefs.set.bind(prefs) },
      document: { createTextNode: String }, el: () => ({ append() {} }),
      input: () => { const box = {checked: false, disabled: false, onchange() {}}; checks.push(box); return box; },
    });
    function doubleClick() { nav.onclick({detail: 1}); nav.onclick({detail: 2}); }
    doubleClick();
    assert.equal(picker.hidden, false);
    doubleClick();
    assert.equal(picker.hidden, true);
    doubleClick();
    assert.equal(picker.hidden, false);
    assert.equal(loads, 1);
    return { checks, bonusHeaders };
  }
  const first = open();
  first.checks[1].checked = false;
  first.checks[1].onchange();
  assert.equal(first.checks[0].disabled, true);
  const reopened = open();
  assert.equal(reopened.bonusHeaders[1].hidden, true);
  assert.equal(reopened.checks[1].checked, false);
  assert.equal(reopened.checks[0].disabled, true);
});
