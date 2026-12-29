const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } = require('electron');
const { configureInstance } = require('./instance.cjs');
const { getHotWalletAddressFromSecret } = require('./wallet-secret.cjs');
const { buildWindowsPortableUpdateScript, compareVersions, parseLatestRelease } = require('./update-policy.cjs');

const { waitForHelper, buildHelperLauncher } = require('./update-handshake.cjs');

const INSTANCE = configureInstance(app, process.argv);
const hasSingleInstanceLock = app.requestSingleInstanceLock({ instance: INSTANCE.instance });
const { installRecovery } = require('./crash-recovery.cjs');
let mainWindow = null;
let recovery;
function armRecovery() {
  recovery = installRecovery(app, INSTANCE);
  if (mainWindow) recovery?.monitor(mainWindow);
}
// During an update the installer owns rollback until readiness is confirmed.
if (hasSingleInstanceLock && !process.argv.includes('--update-ready-file')) armRecovery();

const lcfsTimers = new Map();
let lcfsStateWrite = Promise.resolve();
let bonusTimer = null;
let bonusPolling = false;
let bonusStartupPending = true;
let bonusGeneration = 0;
let bonusStatus = { profile: '', rows: {}, message: '' };
let bonusStatusScope = null;
let bonusSchedule = null;
const bonusMarketCaches = new Map();
let aephiaAccessState = { status: 'unknown', message: 'Aephia API key validation required.', checkedAt: 0, tokenKey: '' };
let aephiaValidationTimer = null;
const LATEST_RELEASE_URL = 'https://api.github.com/repos/aephiaviktor/fleet-rental-bot-2/releases/latest';

async function domainModule(name) {
  return import(`../dist/src/${name}.js`);
}

function emitUpdateProgress(phase, message) {
  if (!mainWindow?.isDestroyed()) mainWindow.webContents.send('update:progress', { phase, message });
}

async function getLatestRelease() {
  const response = await fetch(`${LATEST_RELEASE_URL}?t=${Date.now()}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'Cache-Control': 'no-cache',
      'User-Agent': 'fleet-rental-bot-2-updater',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub Releases request failed: HTTP ${response.status}`);
  return parseLatestRelease(await response.json());
}

async function checkForUpdates() {
  const currentVersion = app.getVersion();
  const latest = await getLatestRelease();
  return {
    currentVersion,
    latestVersion: latest.version,
    updateAvailable: compareVersions(latest.version, currentVersion) > 0,
    releaseUrl: latest.releaseUrl,
    installSupported: app.isPackaged && process.platform === 'win32' && Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
  };
}

function commandLineValue(name) {
  const prefix = `${name}=`;
  const direct = process.argv.find((value) => String(value).startsWith(prefix));
  if (direct) return String(direct).slice(prefix.length);
  const index = process.argv.indexOf(name);
  return index >= 0 ? String(process.argv[index + 1] || '') : '';
}

async function confirmUpdateReadiness() {
  const readyValue = commandLineValue('--update-ready-file');
  const token = commandLineValue('--update-token');
  if (!readyValue || !/^[a-f0-9-]{36}$/i.test(token)) return;
  const readyPath = path.resolve(readyValue);
  const tempRoot = path.resolve(app.getPath('temp'));
  const relative = path.relative(tempRoot, readyPath);
  const parentName = path.basename(path.dirname(readyPath));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)
      || path.basename(readyPath) !== 'ready.json' || !parentName.startsWith('fleet-rental-bot-2-update-')) return;
  await fs.writeFile(readyPath, JSON.stringify({ token, version: app.getVersion(), instance: INSTANCE.instance }), { mode: 0o600 });
  if (mainWindow) armRecovery();
}

function requireTrustedUpdaterRenderer(event) {
  const expectedUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'index.html')).href;
  if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame || event.senderFrame?.url !== expectedUrl) {
    throw new Error('Untrusted updater request rejected.');
  }
}

async function downloadUpdateAndRestart() {
  if (!app.isPackaged || process.platform !== 'win32' || !process.env.PORTABLE_EXECUTABLE_FILE) {
    throw new Error('In-app installation is available only in the packaged Windows portable application.');
  }
  const currentVersion = app.getVersion();
  const latest = await getLatestRelease();
  if (compareVersions(latest.version, currentVersion) <= 0) {
    return { updated: false, currentVersion, latestVersion: latest.version };
  }

  const targetPath = path.resolve(process.env.PORTABLE_EXECUTABLE_FILE);
  const targetDirectory = path.dirname(targetPath);
  const writeProbe = path.join(targetDirectory, `.fleet-rental-bot-2-update-${process.pid}.tmp`);
  await fs.writeFile(writeProbe, '').then(() => fs.unlink(writeProbe)).catch(() => {
    throw new Error('The application folder is not writable; move the portable executable to a writable folder and try again.');
  });

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-rental-bot-2-update-'));
  const stagedPath = path.join(tempDir, latest.asset.name);
  const readyPath = path.join(tempDir, 'ready.json');
  const backupPath = `${targetPath}.update-backup`;
  const token = crypto.randomUUID();
  try {
    emitUpdateProgress('downloading', `Downloading Fleet Rental Bot 2 v${latest.version}…`);
    const response = await fetch(latest.asset.downloadUrl, {
      headers: { 'User-Agent': 'fleet-rental-bot-2-updater' },
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok) throw new Error(`Update download failed: HTTP ${response.status}`);
    const declaredSize = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredSize) && declaredSize > 0 && declaredSize !== latest.asset.size) {
      throw new Error('Update download size does not match the official release metadata.');
    }
    const contents = Buffer.from(await response.arrayBuffer());
    if (contents.length !== latest.asset.size) throw new Error('Downloaded update size does not match the official release asset.');
    if (contents[0] !== 0x4d || contents[1] !== 0x5a) throw new Error('Downloaded update is not a Windows executable.');
    const digest = crypto.createHash('sha256').update(contents).digest('hex');
    if (digest !== latest.asset.sha256) throw new Error('Downloaded update failed SHA-256 verification.');
    await fs.writeFile(stagedPath, contents, { mode: 0o700 });

    emitUpdateProgress('staging', 'Update verified. Preparing a safe restart…');
    const scriptPath = path.join(tempDir, 'install-update.ps1');
    const logPath = path.join(targetDirectory, 'fleet-rental-bot-2-update.log');
    await fs.writeFile(logPath, `${new Date().toISOString()} helper-launch-requested instance=${INSTANCE.instance} appPid=${process.pid} portablePid=${process.ppid}\n`, { mode: 0o600 });
    await fs.writeFile(scriptPath, buildWindowsPortableUpdateScript({
      appPid: process.pid,
      portablePid: process.ppid,
      targetPath,
      stagedPath,
      backupPath,
      readyPath,
      logPath,
      token,
      instance: INSTANCE.instance,
    }), 'utf8');
    // WScript creates an independent hidden console host for PowerShell.
    const launcherPath = path.join(tempDir, 'launch-helper.vbs');
    await fs.writeFile(launcherPath, buildHelperLauncher(scriptPath));
    const helper = spawn('wscript.exe', ['//B', '//Nologo', launcherPath], {
      cwd: tempDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitForHelper(helper, tempDir, token, logPath);
    recovery?.stop();
    helper.unref();
    emitUpdateProgress('restarting', `Fleet Rental Bot 2 v${latest.version} verified. Restarting…`);
    setTimeout(() => app.quit(), 250);
    return { updated: true, currentVersion, latestVersion: latest.version, staged: true };
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function watchlistPath() {
  return path.join(app.getPath('userData'), 'watchlist.json');
}

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function secureSettingsPath() {
  return path.join(app.getPath('userData'), 'secure-settings.json');
}

function lcfsStatePath() {
  return path.join(app.getPath('userData'), 'lcfs-state.json');
}

function sharedDatabasePath() {
  return path.join(path.dirname(path.dirname(INSTANCE.userData)), 'fleet-rental-bot-2.sqlite');
}

async function readLcfsState() {
  try {
    const value = JSON.parse(await fs.readFile(lcfsStatePath(), 'utf8'));
    return value && Array.isArray(value.attempts) ? value : { version: 1, attempts: [] };
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, attempts: [] };
    throw error;
  }
}

async function recordLcfsAttempt(key, status, detail = '') {
  let recorded = false;
  lcfsStateWrite = lcfsStateWrite.catch(() => {}).then(async () => {
    const state = await readLcfsState();
    const existing = state.attempts.find((attempt) => attempt.key === key);
    if (existing && status === 'started') return;
    if (existing) Object.assign(existing, { status, detail, updatedAt: new Date().toISOString() });
    else state.attempts.push({ key, status, detail, updatedAt: new Date().toISOString() });
    state.attempts = state.attempts.slice(-500);
    const filePath = lcfsStatePath();
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporaryPath, filePath);
    if (!key.startsWith('blocked:')) {
      const { appendLcfsDiagnostic } = await domainModule('lcfs-diagnostics');
      await appendLcfsDiagnostic(app.getPath('userData'), { instance: INSTANCE.instance, version: app.getVersion(), key, status, detail }).catch(() => {});
    }
    recorded = true;
  });
  await lcfsStateWrite;
  return recorded;
}

function emitLcfsStatus(entryId, status, detail) {
  if (!mainWindow?.isDestroyed()) mainWindow.webContents.send('lcfs:status', { entryId, status, detail });
}

function clearLcfsTimers() {
  for (const cancel of lcfsTimers.values()) cancel();
  lcfsTimers.clear();
}

function scheduleBonusPoll(atMs = Date.now()) {
  clearTimeout(bonusTimer);
  if (Number.isFinite(atMs) && !bonusPolling && mainWindow && !mainWindow.isDestroyed()) {
    bonusTimer = setTimeout(() => void pollBonusStrategy(), Math.max(0, atMs - Date.now()));
  }
}

function refreshBonusStrategy() {
  bonusGeneration++;
  scheduleBonusPoll();
}

async function getBonusMarketCache(settings) {
  const { bonusMarketCacheKey, loadBonusMarketCache, saveBonusMarketCache } = await domainModule('bonus-store');
  const directory = app.getPath('userData');
  const key = bonusMarketCacheKey(settings.playerProfile, settings.walletAddress, settings.rpcUrl);
  if (!bonusMarketCaches.has(key)) {
    const cache = { key, ready: loadBonusMarketCache(directory, key), pending: null, writing: Promise.resolve() };
    cache.save = () => {
      cache.writing = cache.writing.catch(() => {}).then(async () => saveBonusMarketCache(directory, key, await cache.ready));
      return cache.writing;
    };
    bonusMarketCaches.set(key, cache);
  }
  return bonusMarketCaches.get(key);
}

async function pollBonusStrategy() {
  bonusPolling = true;
  const generation = bonusGeneration;
  const current = () => generation === bonusGeneration && mainWindow && !mainWindow.isDestroyed();
  const status = { profile: '', rows: {}, message: '' };
  let schedule = null;
  let marketCache = null;
  const observed = {};
  let nextPollAtMs = Infinity;
  const publish = () => {
    if (!current()) return;
    bonusStatus = { ...status, rows: { ...status.rows } };
    bonusStatusScope = marketCache?.key ?? null;
    mainWindow.webContents.send('bonus:status', bonusStatus);
  };
  try {
    const [{ loadBonusSettings, loadBonusSchedule, saveBonusSchedule }, { loadWatchlist }, settings,
      { nextBonusCheck, BONUS_RPC_RETRY_MS }, { selectBonusEntries, resolveBonusFaction, pollBonusFleets, chainNow,
        bonusReservationPosition, planBonusReservation, executeBonusBid }, { bonusDemandContext }] = await Promise.all([
      domainModule('bonus-store'), domainModule('watchlist-store'), loadRuntimeSettings(),
      domainModule('bonus-schedule'), domainModule('bonus-strategy'), domainModule('bonus-demand'),
    ]);
    const directory = app.getPath('userData');
    status.profile = settings.playerProfile;
    if (!settings.playerProfile) return;
    const [strategy, watchlist] = await Promise.all([
      loadBonusSettings(directory, settings.playerProfile), loadWatchlist(watchlistPath()),
    ]);
    const armed = selectBonusEntries(strategy.rules, watchlist.entries);
    if (!current()) return;
    if (!settings.hotWalletSecret || !settings.rpcUrl) {
      if (armed.length) status.message = 'To run FCFS, configure the signing wallet and RPC in Settings.';
      return;
    }
    const { playerProfile: profile, walletAddress: wallet } = settings;
    marketCache = await getBonusMarketCache(settings);
    const key = `${profile}:${wallet}`;
    const previous = bonusSchedule?.key === key ? bonusSchedule.checks : await loadBonusSchedule(directory, profile, wallet);
    if (!current()) return;
    const checks = new Map();
    const work = [];
    let scheduleChanged = false;
    const startup = bonusStartupPending;
    const startedAtMs = Date.now();
    for (const candidate of armed) {
      const { contractAddress } = candidate.entry;
      const check = previous.get(contractAddress);
      const due = !check || check.nextAtMs <= startedAtMs;
      if (due) {
        checks.set(contractAddress, nextBonusCheck(startedAtMs, null, check, true));
        scheduleChanged = true;
      } else {
        checks.set(contractAddress, check);
      }
      if (due || startup) work.push({ ...candidate, openingOnly: !due });
      if (bonusStatusScope === marketCache.key && bonusStatus.rows[contractAddress]) {
        status.rows[contractAddress] = bonusStatus.rows[contractAddress];
      }
    }
    schedule = { key, checks, save: scheduleChanged || checks.size !== previous.size
      ? () => saveBonusSchedule(directory, profile, wallet, checks) : null };
    if (!work.length) {
      bonusStartupPending = false;
      return;
    }
    if (startup) nextPollAtMs = startedAtMs + BONUS_RPC_RETRY_MS;
    await requireAephiaAccess();
    const { withRpcDeadline } = await domainModule('rpc-fetch-limiter');
    if (!current()) return;
    const faction = await withRpcDeadline(AbortSignal.timeout(10_000), () => resolveBonusFaction(settings.playerProfile, settings.rpcUrl)).catch(() => null);
    if (!faction) {
      status.message = 'FCFS is paused until the Player Profile faction can be verified.';
      return;
    }
    if (!current()) return;
    const { fleets, outsideFaction } = await withRpcDeadline(AbortSignal.timeout(12_000), () => pollBonusFleets(
      work.map(({ entry }) => entry.contractAddress), settings.rpcUrl, faction,
    ));
    if (outsideFaction.size) status.message = `${outsideFaction.size} FCFS rule(s) paused outside ${faction}.`;
    const duration = ({ entry }) => fleets.get(entry.contractAddress)?.snapshot.minimumDurationSeconds ?? Infinity;
    work.sort((a, b) => duration(a) - duration(b));
    const checkedAtMs = Date.now();
    for (const { entry, rule, openingOnly } of work) {
      if (!current()) break;
      const contract = entry.contractAddress;
      const check = previous.get(contract);
      const fleet = fleets.get(contract);
      if (outsideFaction.has(contract)) {
        if (!openingOnly) checks.set(contract, nextBonusCheck(checkedAtMs, null));
        status.rows[contract] = { status: 'waiting', detail: `Fleet outside ${faction}` };
        observed[contract] = null;
        continue;
      }
      if (!fleet) {
        if (!openingOnly) checks.set(contract, nextBonusCheck(checkedAtMs, null, check));
        status.rows[contract] = { status: 'warning', detail: 'Live rental state unavailable' };
        continue;
      }
      const { snapshot } = fleet;
      const nowMs = chainNow(fleet);
      const endsAtMs = snapshot.activeRentalEndsAtMs;
      const localEndMs = endsAtMs === null ? null : Date.now() + endsAtMs - nowMs;
      if (!openingOnly) checks.set(contract, nextBonusCheck(checkedAtMs, localEndMs, check));
      const position = bonusReservationPosition(fleet.raw, settings);
      const plan = planBonusReservation(entry, rule, snapshot, position === 'ours', nowMs, settings.lcfsLeadTimeSeconds);
      const row = {
        contractAddress: contract, fleetName: snapshot.fleetName || entry.label, faction, checkedAtMs, position,
        demand: bonusDemandContext(fleet.raw),
        rate: snapshot.rentalRateAtlasPerDay, minimumSeconds: snapshot.minimumDurationSeconds,
        endsAtMs: snapshot.activeRentalEndsAtMs, bidAtlas: plan.kind === 'ready' ? plan.bidAtlas : snapshot.currentMinimumBidAtlas,
        requiredAtlas: plan.kind === 'ready' ? plan.requiredAtlas : null,
      };
      observed[contract] = row;
      if (openingOnly && position !== 'empty') {
        status.rows[contract] = row;
        continue;
      }
      try {
        const outcome = await withRpcDeadline(AbortSignal.timeout(15_000), () => executeBonusBid(
          entry, rule, fleet, { ...settings, faction }, directory, historyDatabasePath(), async () => {
            await requireAephiaAccess();
            return Boolean(current());
          }, openingOnly,
        ));
        status.rows[contract] = { ...row, ...outcome };
      } catch {
        if (!openingOnly) checks.set(contract, nextBonusCheck(checkedAtMs, localEndMs, check, true));
        status.rows[contract] = { ...row, status: 'warning', detail: openingOnly
          ? 'Startup FCFS check unavailable' : 'FCFS checks unavailable · retry scheduled' };
      }
    }
    if (current()) {
      bonusStartupPending = false;
      nextPollAtMs = Infinity;
    }
  } catch {
    status.message = 'Bonus Strategy is waiting for valid access and fresh rental data.';
    if (!schedule) {
      const { BONUS_RPC_RETRY_MS } = await domainModule('bonus-schedule');
      nextPollAtMs = Date.now() + BONUS_RPC_RETRY_MS;
    }
  } finally {
    if (current() && schedule) {
      bonusSchedule = schedule;
      nextPollAtMs = Math.min(nextPollAtMs, ...Array.from(schedule.checks.values(), check => check.nextAtMs));
      for (const [contract, check] of schedule.checks) {
        status.rows[contract] = { ...status.rows[contract], nextCheckAtMs: check.nextAtMs };
      }
      if (schedule.save) {
        try { await schedule.save(); }
        catch { status.message = 'FCFS could not save the next check times for restart.'; }
      }
    }
    if (current() && marketCache && Object.keys(observed).length) {
      const { observations } = await marketCache.ready;
      for (const [contract, row] of Object.entries(observed)) {
        if (row === null) delete observations[contract];
        else observations[contract] = row;
      }
      void marketCache.save().catch(() => {});
    }
    publish();
    bonusPolling = false;
    scheduleBonusPoll(current() ? nextPollAtMs : Date.now());
  }
}

async function scheduleLcfsAttempts(watchlist, settings, results, refreshedEntryIds = null) {
  const [{ evaluateLcfsEligibility, executeLcfsAttempt, lcfsAttemptKey, lcfsSchedule }, state,
    { createBonusVerification }, { verifyBonusReservation }, { appendLcfsDiagnostic }] = await Promise.all([
    domainModule('lcfs'), readLcfsState(), domainModule('bonus-verification'), domainModule('bonus-bid-evidence'),
    domainModule('lcfs-diagnostics'),
  ]);
  const attempted = new Set(state.attempts.map((attempt) => attempt.key));
  const eligibleKeys = new Set();
  try {
    await requireAephiaAccess();
  } catch {
    clearLcfsTimers();
    return;
  }
  if (!settings.useHeliusSender || !settings.hotWalletSecret) {
    clearLcfsTimers();
    return;
  }
  const nowMs = Date.now();
  for (const result of results) {
    const entry = watchlist.entries.find((candidate) => candidate.id === result.id);
    if (!entry?.lcfs) continue;
    if (!result.ok) {
      // Audit snapshot failures (for example RPC 429s) so silently skipped
      // fleets leave an auditable reason instead of vanishing without a trace.
      await recordLcfsAttempt(`blocked:${entry.id}:unavailable:${nowMs}`, 'blocked', String(result.error ?? 'snapshot unavailable')).catch(() => {});
      continue;
    }
    const decision = evaluateLcfsEligibility(entry, result.row.snapshot, result.row.position, settings.lcfsLeadTimeSeconds, nowMs);
    if (decision.kind === 'blocked') {
      const end = result.row.snapshot?.activeRentalEndsAtMs;
      const endKey = Number.isFinite(end) && end > 0 ? Math.floor(end / 1000) : 'no-rental';
      // Blocked decisions are auditable but must never be mistaken for an
      // attempted bid, so they use a separate key namespace. The refresh time
      // keeps repeated decisions as events instead of overwriting one row.
      await recordLcfsAttempt(`blocked:${entry.id}:${endKey}:${nowMs}`, 'blocked', decision.reason).catch(() => {});
      continue;
    }
    const key = lcfsAttemptKey(entry.id, decision.plan.activeRentalEndsAtMs);
    eligibleKeys.add(key);
    if (attempted.has(key) || lcfsTimers.has(key)) continue;
    const delay = Math.max(0, decision.prepareAtMs - nowMs);
    if (delay > 2_147_000_000) continue;
    const directory = app.getPath('userData');
    const historyFile = historyDatabasePath();
    const verification = createBonusVerification(decision.prepareAtMs,
      ({ raw, mapped, entry, settings }, stage) => verifyBonusReservation(raw, mapped, entry, settings, directory, historyFile,
        lcfsSchedule(decision.plan.activeRentalEndsAtMs, settings.lcfsLeadTimeSeconds).prepareAtMs, stage),
      detail => {
        void appendLcfsDiagnostic(directory, { instance: INSTANCE.instance, version: app.getVersion(), key,
          status: 'bonus-verification', detail }).catch(() => {});
      });
    verification.schedule(async stage => {
      const [{ loadWatchlist }, { loadBonusSettings }, { loadRawContractSnapshot, mapContractSnapshot }] = await Promise.all([
        domainModule('watchlist-store'), domainModule('bonus-store'), domainModule('protocol-snapshot'),
      ]);
      const current = (await loadWatchlist(watchlistPath())).entries.find(row => row.id === entry.id);
      if (!current?.enabled || !current.canSafelyOperate || !current.lcfs || current.contractAddress !== entry.contractAddress) return null;
      const config = await loadRuntimeSettings();
      if (!config.useHeliusSender || !config.hotWalletSecret || !config.playerProfile) return null;
      const rules = (await loadBonusSettings(directory, config.playerProfile)).rules;
      if (!rules.some(rule => rule.contractAddress === current.contractAddress && rule.maximumBidAtlas > 0)) return null;
      stage('reservation snapshot');
      await requireAephiaAccess();
      const raw = await loadRawContractSnapshot(current.contractAddress, config.rpcUrl);
      const mapped = mapContractSnapshot(raw);
      if (mapped.activeRentalEndsAtMs !== decision.plan.activeRentalEndsAtMs || mapped.reservationDefender !== config.walletAddress) return null;
      return { raw, mapped, entry: current, settings: config };
    });
    const timer = setTimeout(async () => {
      verification.cancel();
      try {
        await requireAephiaAccess(true);
        if (!await recordLcfsAttempt(key, 'started')) return;
        emitLcfsStatus(entry.id, 'sending', 'Preparing LCFS bid and monitoring live reservation state');
        const [{ loadWatchlist }, { loadBonusSettings, readPendingBonusBid, isPendingBonusBid },
          { withRpcDeadline, withUrgentRpcPriority }, { createSolanaRpc }] = await Promise.all([
          domainModule('watchlist-store'), domainModule('bonus-store'),
          domainModule('rpc-fetch-limiter'), import('@solana/kit'),
        ]);
        const [latestWatchlist, latestSettings] = await Promise.all([
          loadWatchlist(watchlistPath()), loadRuntimeSettings(),
        ]);
        const latestEntry = latestWatchlist.entries.find((candidate) => candidate.id === entry.id);
        if (!latestEntry) throw new Error('Watchlist entry no longer exists');
        if (latestEntry.contractAddress !== entry.contractAddress) throw new Error('Rental contract changed after this LCFS attempt was scheduled');
        const profile = latestSettings.playerProfile;
        const bonusRuleFor = async () => (await loadBonusSettings(directory, profile)).rules
          .find(rule => rule.contractAddress === latestEntry.contractAddress && rule.maximumBidAtlas > 0);
        const bonusRule = await bonusRuleFor();
        const schedule = lcfsSchedule(decision.plan.activeRentalEndsAtMs, latestSettings.lcfsLeadTimeSeconds);
        const hasPendingBonusBid = async () => {
          const pending = await readPendingBonusBid(directory, latestSettings.walletAddress, latestEntry.contractAddress);
          return pending ? withRpcDeadline(AbortSignal.timeout(1_200),
            () => isPendingBonusBid(createSolanaRpc(latestSettings.rpcUrl), pending)).catch(() => true) : false;
        };
        const outcome = await withUrgentRpcPriority(sharedDatabasePath(), () => executeLcfsAttempt(
          latestEntry, latestSettings, latestSettings.hotWalletSecret, undefined, {
            validateAccess: (force = false) => requireAephiaAccess(force),
            hasPendingBonusBid,
            ...(bonusRule && {
              bonusMaximumBidAtlas: bonusRule.maximumBidAtlas,
              verifyShortBonusReservation: (raw, mapped) => verification.check(
                async () => ({ raw, mapped, entry: latestEntry, settings: latestSettings }),
                schedule.finalCheckAtMs - Date.now()),
              canReplaceBonusReservation: async () => {
                const [currentWatchlist, currentRule, currentSettings] = await Promise.all([
                  loadWatchlist(watchlistPath()), bonusRuleFor(), loadRuntimeSettings(),
                ]);
                const current = currentWatchlist.entries.find(row => row.id === latestEntry.id);
                return current?.lcfs && current.enabled && current.canSafelyOperate
                  && current.contractAddress === latestEntry.contractAddress
                  && current.requestedDurationSeconds === latestEntry.requestedDurationSeconds
                  && current.maximumReservationBidAtlas === latestEntry.maximumReservationBidAtlas
                  && current.maximumRentalRateAtlasPerDay === latestEntry.maximumRentalRateAtlasPerDay
                  && currentRule?.maximumBidAtlas === bonusRule.maximumBidAtlas
                  && currentSettings.useHeliusSender && currentSettings.playerProfile === profile
                  && currentSettings.walletAddress === latestSettings.walletAddress
                  && currentSettings.rpcUrl === latestSettings.rpcUrl;
              },
            }),
            onTiming: async event => {
              await recordLcfsAttempt(`timing:${key}:${event.phase}`, 'timing', JSON.stringify(event));
              if (event.phase === 'closing-reference') {
                emitLcfsStatus(entry.id, 'scheduled', `Closing bids for ${latestEntry.label}; send target ${new Date(decision.plan.activeRentalEndsAtMs - 1_000).toLocaleTimeString()}`);
              }
            },
            onSubmission: async event => {
              if (event.status === 'submitted' && event.signature) {
                const sentAtMs = event.localMs ?? Date.now();
                void domainModule('lcfs-diagnostics').then(({ observeLcfsConfirmation }) =>
                  observeLcfsConfirmation(latestSettings.rpcUrl, event.signature, sentAtMs,
                    result => recordLcfsAttempt(`confirmation:${key}:${event.signature}`, result.status, JSON.stringify(result))),
                ).catch(() => {});
              }
              await recordLcfsAttempt(
                `submission:${key}:${event.lane}:${Date.now()}`,
                event.status,
                JSON.stringify(event),
              );
            },
            recordIntent: async (wire, amount) => {
              const { getTransactionDecoder, getSignatureFromTransaction } = await import('@solana/kit');
              const signature = getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(wire, 'base64')));
              (await domainModule('rental-history')).recordBidIntent(historyFile, profile, {
                signature, contract: latestEntry.contractAddress, borrower: latestSettings.walletAddress, currency: 'Atlas', amount, source: 'lcfs',
              });
            },
          }, decision.plan.activeRentalEndsAtMs,
        ));
        if (outcome.kind === 'submitted') {
          await recordLcfsAttempt(key, 'submitted', outcome.signature);
          emitLcfsStatus(entry.id, 'submitted', `LCFS transaction submitted: ${outcome.signature}`);
        } else {
          await recordLcfsAttempt(key, 'blocked', outcome.reason);
          emitLcfsStatus(entry.id, 'blocked', outcome.reason);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await recordLcfsAttempt(key, 'failed', detail).catch(() => {});
        emitLcfsStatus(entry.id, 'failed', detail);
      } finally {
        lcfsTimers.delete(key);
      }
    }, delay);
    lcfsTimers.set(key, () => { clearTimeout(timer); verification.cancel(); });
    emitLcfsStatus(entry.id, 'scheduled', `LCFS preparation scheduled for ${new Date(decision.prepareAtMs).toLocaleTimeString()}; send target ${new Date(decision.sendAtMs).toLocaleTimeString()}`);
  }
  for (const [key, cancel] of lcfsTimers) {
    if (refreshedEntryIds && ![...refreshedEntryIds].some((entryId) => key.startsWith(`${entryId}:`))) continue;
    if (!eligibleKeys.has(key)) { cancel(); lcfsTimers.delete(key); }
  }
}

async function readSecureDocument() {
  try {
    const document = JSON.parse(await fs.readFile(secureSettingsPath(), 'utf8'));
    return document && typeof document === 'object' ? document : { version: 1 };
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1 };
    throw error;
  }
}

async function readSecureValue(key) {
  const document = await readSecureDocument();
  const encrypted = String(document[key] || '');
  if (!encrypted) return '';
  if (!safeStorage.isEncryptionAvailable()) throw new Error('OS safe storage is unavailable.');
  return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
}

async function writeSecureValues(replacements) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('OS safe storage is unavailable; secure settings were not changed.');
  const document = await readSecureDocument();
  for (const [key, value] of Object.entries(replacements)) {
    document[key] = value ? safeStorage.encryptString(String(value)).toString('base64') : '';
  }
  document.version = 1;
  const filePath = secureSettingsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporaryPath, filePath);
}

const fallbackKeys = ['rpcFallback1', 'rpcFallback2'];
async function readRpcFallbacks() {
  return Promise.all(fallbackKeys.map(key => readSecureValue(key)));
}

async function loadSettingsWithSecrets() {
  const { loadSettings, saveSettings } = await domainModule('settings-store');
  const settings = await loadSettings(settingsPath());
  let aephiaApiKey = await readSecureValue('aephiaApiKey');
  if (!aephiaApiKey && settings.aephiaApiKey) {
    aephiaApiKey = settings.aephiaApiKey;
    await writeSecureValues({ aephiaApiKey });
    await saveSettings(settingsPath(), { ...settings, aephiaApiKey: '' });
  }
  return { ...settings, aephiaApiKey, heliusApiKey: await readSecureValue('heliusApiKey'), hotWalletSecret: await readSecureValue('hotWalletSecret') };
}

function aephiaTokenKey(token) {
  return token ? crypto.createHash('sha256').update(token).digest('hex') : '';
}

function publicAephiaAccessState() {
  const { tokenKey: _tokenKey, ...state } = aephiaAccessState;
  return state;
}

function emitAephiaAccessState() {
  if (!mainWindow?.isDestroyed()) mainWindow.webContents.send('access:status', publicAephiaAccessState());
}

async function validateAephiaAccessToken(token, force = false) {
  const normalized = String(token || '').trim();
  const tokenKey = aephiaTokenKey(normalized);
  const { AEPHIA_VALIDATION_TTL_MS, isFreshValidAephiaAccess, validateAephiaApiKey } = await domainModule('aephia-access');
  if (!force && tokenKey && tokenKey === aephiaAccessState.tokenKey
      && isFreshValidAephiaAccess(aephiaAccessState, Date.now(), AEPHIA_VALIDATION_TTL_MS)) {
    return aephiaAccessState;
  }
  aephiaAccessState = {
    status: 'checking', message: 'Checking Aephia API key…', checkedAt: Date.now(), tokenKey,
  };
  emitAephiaAccessState();
  const result = await validateAephiaApiKey(normalized);
  aephiaAccessState = { ...result, tokenKey };
  if (result.status !== 'valid') clearLcfsTimers();
  emitAephiaAccessState();
  return aephiaAccessState;
}

async function validateStoredAephiaAccess(force = false) {
  try {
    const settings = await loadSettingsWithSecrets();
    return validateAephiaAccessToken(settings.aephiaApiKey, force);
  } catch {
    aephiaAccessState = {
      status: 'temporary_error',
      message: 'Stored Aephia access could not be read securely.',
      checkedAt: Date.now(),
      tokenKey: '',
    };
    clearLcfsTimers();
    emitAephiaAccessState();
    return aephiaAccessState;
  }
}

async function requireAephiaAccess(force = false) {
  const state = await validateStoredAephiaAccess(force);
  if (state.status === 'missing') throw new Error('Aephia API key required.');
  if (state.status !== 'valid') throw new Error(`Aephia API key validation required. ${state.message}`);
  return state;
}

async function loadRuntimeSettings() {
  const { getRpcRequestsPerSecond } = await domainModule('fleet-database');
  const settings = await loadSettingsWithSecrets();
  const walletAddress = settings.hotWalletSecret
    ? getHotWalletAddressFromSecret(settings.hotWalletSecret)
    : settings.walletAddress;
  return { ...settings, walletAddress, rpcRequestsPerSecond: getRpcRequestsPerSecond(sharedDatabasePath()), rpcUrl: settings.rpcUrl };
}

function secureSettingsStatus(settings) {
  return {
    aephiaApiKey: Boolean(settings.aephiaApiKey),
    heliusApiKey: Boolean(settings.heliusApiKey),
    hotWalletSecret: Boolean(settings.hotWalletSecret),
  };
}

function hotWalletAddress(settings) {
  return settings.hotWalletSecret ? getHotWalletAddressFromSecret(settings.hotWalletSecret) : '';
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#07111a',
    title: INSTANCE.title,
    icon: INSTANCE.icon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  recovery?.monitor(mainWindow);
  mainWindow.removeMenu();
  void mainWindow.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));
  mainWindow.webContents.once('did-finish-load', () => { void confirmUpdateReadiness(); });
  mainWindow.on('closed', () => { stopSnipper(); mainWindow = null; });
  refreshBonusStrategy();
}

ipcMain.handle('app:get-bootstrap', async () => ({
  version: app.getVersion(),
  dataDirectory: app.getPath('userData'),
  readOnly: false,
  instance: INSTANCE.instance,
}));

ipcMain.handle('access:status', async () => {
  await validateStoredAephiaAccess(true);
  return publicAephiaAccessState();
});

ipcMain.handle('access:unlock', async (event, apiKey) => {
  requireTrustedUpdaterRenderer(event);
  const token = String(apiKey || '').trim();
  const state = await validateAephiaAccessToken(token, true);
  if (state.status !== 'valid') return publicAephiaAccessState();
  try {
    await writeSecureValues({ aephiaApiKey: token });
  } catch {
    aephiaAccessState = {
      status: 'temporary_error',
      message: 'The verified Aephia API key could not be stored securely.',
      checkedAt: Date.now(),
      tokenKey: '',
    };
    clearLcfsTimers();
    emitAephiaAccessState();
  }
  return publicAephiaAccessState();
});

ipcMain.handle('watchlist:load', async () => {
  await requireAephiaAccess();
  const [{ loadWatchlist }, { COLUMN_DEFINITIONS }] = await Promise.all([
    domainModule('watchlist-store'),
    domainModule('columns'),
  ]);
  return { document: await loadWatchlist(watchlistPath()), columns: COLUMN_DEFINITIONS };
});

ipcMain.handle('watchlist:cached', async () => {
  await requireAephiaAccess();
  const [{ loadWatchlist }, { loadCachedRows }] = await Promise.all([
    domainModule('watchlist-store'), domainModule('fleet-database'),
  ]);
  const watchlist = await loadWatchlist(watchlistPath());
  const contracts = new Map(watchlist.entries.map((entry) => [entry.id, entry.contractAddress]));
  return loadCachedRows(sharedDatabasePath(), INSTANCE.instance)
    .filter((cached) => watchlist.entries.find((entry) => entry.id === cached.row.entry.id)?.enabled
      && contracts.get(cached.row.entry.id) === cached.row.entry.contractAddress)
    .map((cached) => ({
      id: cached.row.entry.id,
      ok: true,
      row: cached.row,
      source: 'cache',
      fetchedAtMs: cached.fetchedAtMs,
    }));
});

ipcMain.handle('watchlist:save', async (_event, document) => {
  await requireAephiaAccess();
  const { saveWatchlist } = await domainModule('watchlist-store');
  await saveWatchlist(watchlistPath(), document);
  refreshBonusStrategy();
  return { ok: true };
});

let stopStrategy = null;
let strategyGeneration = 0;
let snipperMessage = 'Off';

function stopSnipper() {
  strategyGeneration++;
  stopStrategy?.();
  stopStrategy = null;
  snipperMessage = 'Off';
}

function refreshSnipper() {
  stopSnipper();
  const generation = strategyGeneration;
  void (async () => {
    const settings = await loadRuntimeSettings();
    if (settings.sniperPaused || !settings.playerProfile || !mainWindow || generation !== strategyGeneration) return;
    const [{ startStrategy }, { isFreshValidAephiaAccess }] = await Promise.all([
      domainModule('snipper'), domainModule('aephia-access'),
    ]);
    if (generation !== strategyGeneration) return;
    snipperMessage = 'Preparing';
    stopStrategy = startStrategy(sharedDatabasePath(), settings,
      () => generation === strategyGeneration && isFreshValidAephiaAccess(aephiaAccessState)
        && aephiaAccessState.tokenKey === aephiaTokenKey(settings.aephiaApiKey),
      message => { snipperMessage = message; });
  })().catch(() => { if (generation === strategyGeneration) snipperMessage = 'Could not load strategy'; });
}

for (const action of ['import', 'export']) {
  ipcMain.handle('sniper:' + action, async (event, rows) => {
    requireTrustedUpdaterRenderer(event);
    const { importSniperRules, exportSniperRules, maxRuleBytes } = await domainModule('sniper-transfer');
    const filters = [{ name: 'Sniper rules', extensions: ['json'] }];
    if (action === 'export') {
      const json = exportSniperRules(rows);
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        title: 'Export Sniper rules', defaultPath: 'Sniper-rules-' + INSTANCE.instance + '.json', filters,
      });
      if (canceled) return false;
      if (path.extname(filePath).toLowerCase() !== '.json') throw new Error('Choose a .json filename.');
      await fs.writeFile(filePath, json, 'utf8');
      return true;
    }
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Import Sniper rules', properties: ['openFile'], filters,
    });
    if (canceled) return null;
    const stat = await fs.stat(filePaths[0]);
    if (!stat.isFile() || stat.size > maxRuleBytes) throw new Error('Select a JSON file up to 1 MB.');
    return importSniperRules(await fs.readFile(filePaths[0], 'utf8'));
  });
}

for (const action of ['load', 'check', 'save', 'status']) {
  ipcMain.handle(action === 'check' ? 'sniper:check' : 'snipper:' + action, async (event, profile, config) => {
    requireTrustedUpdaterRenderer(event);
    if (action === 'status') {
      if (!stopStrategy || aephiaAccessState?.status !== 'valid') return null;
      return { ...stopStrategy.status(), message: snipperMessage };
    }
    await requireAephiaAccess();
    const [{preferences}, {ruleChecker}, {loadSettings}] = await Promise.all([
      domainModule('snipper'), domainModule('snipper-check'), domainModule('settings-store'),
    ]);
    const savedSettings = await loadSettings(settingsPath());
    const { sniperPaused, playerProfile, rpcUrl, walletAddress } = savedSettings;
    if (!playerProfile) throw new Error('Select a player profile in Settings');
    if (action !== 'load' && (profile !== playerProfile || !config)) throw new Error('Reload rules for this profile');
    const context = { playerProfile, rpcUrl, walletAddress };
    if (action === 'check') return ruleChecker.check(context, config);
    let result = preferences(sharedDatabasePath(), playerProfile);
    if (sniperPaused) {
      // Only change the editor copy until this instance explicitly saves checked rules.
      for (const rule of [...result.config.valuations, ...result.config.rules]) rule.on = false;
      snipperMessage = 'No enabled rules';
    }
    if (action === 'save') {
      const checked = ruleChecker.authorize(context, result.config, config);
      const activeRules = value => JSON.stringify({ ...value,
        rules: value.rules.filter(rule => rule.on), valuations: value.valuations.filter(rule => rule.on) });
      const restart = activeRules(result.config) !== activeRules(checked);
      result = preferences(sharedDatabasePath(), profile, checked);
      ruleChecker.reset();
      if (sniperPaused) {
        const { saveSettings } = await domainModule('settings-store');
        await saveSettings(settingsPath(), { ...savedSettings, sniperPaused: false });
      }
      if (restart || sniperPaused) refreshSnipper();
    }
    return { ...result, message: snipperMessage };
  });
}

ipcMain.handle('bonus:load', async event => {
  await requireAephiaAccess();
  requireTrustedUpdaterRenderer(event);
  const [{ loadBonusSettings }, settings] = await Promise.all([domainModule('bonus-store'), loadRuntimeSettings()]);
  const profile = settings.playerProfile;
  const cache = await getBonusMarketCache(settings);
  return {
    profile, configuration: await loadBonusSettings(app.getPath('userData'), profile),
    status: bonusStatusScope === cache.key ? bonusStatus : null,
  };
});

ipcMain.handle('bonus:market', async (event, refresh, cachedOnly) => {
  await requireAephiaAccess();
  requireTrustedUpdaterRenderer(event);
  const settings = await loadRuntimeSettings();
  const { rpcUrl, playerProfile: profile, walletAddress } = settings;
  if (!profile) return { rows: [], faction: null, error: 'Configure a Player Profile in Settings to scan its faction.' };
  const [cache, { BONUS_MARKET_CACHE_MS }] = await Promise.all([getBonusMarketCache(settings), domainModule('bonus-store')]);
  const data = await cache.ready;
  const response = (error = null) => ({
    rows: [], faction: null, ...data.market, error,
    nextScanAtMs: error ? Date.now() + 5 * 60_000 : (data.market?.fetchedAtMs ?? 0) + BONUS_MARKET_CACHE_MS,
    proofs: data.proofs, observations: data.observations,
  });
  if (cachedOnly === true) return data.market ? response() : null;
  if (cache.pending) return cache.pending;
  if (refresh !== true && data.market && Date.now() - data.market.fetchedAtMs < BONUS_MARKET_CACHE_MS) return response();
  cache.pending = (async () => {
    try {
      const [{ discoverBonusMarket, resolveBonusFaction }, { withRpcDeadline }] = await Promise.all([
        domainModule('bonus-strategy'), domainModule('rpc-fetch-limiter'),
      ]);
      const faction = await withRpcDeadline(AbortSignal.timeout(10_000), () => resolveBonusFaction(profile, rpcUrl)).catch(() => null);
      if (!faction) return response('The Player Profile faction could not be verified. Check the profile and configured RPC.');
      const rows = await withRpcDeadline(AbortSignal.timeout(120_000), () => discoverBonusMarket(
        rpcUrl, faction, { playerProfile: profile, walletAddress },
      ));
      data.market = { rows, faction, fetchedAtMs: Date.now() };
      await cache.save().catch(() => {});
      return response();
    } catch {
      return response('Market scan unavailable. Check the configured RPC.');
    } finally {
      cache.pending = null;
    }
  })();
  return cache.pending;
});

ipcMain.handle('bonus:demand', async (event, profile, contracts) => {
  await requireAephiaAccess();
  requireTrustedUpdaterRenderer(event);
  const settings = await loadRuntimeSettings();
  if (profile !== settings.playerProfile) return [];
  if (!Array.isArray(contracts) || contracts.length > 4) throw new Error('Invalid demand check request');
  const cache = await getBonusMarketCache(settings);
  const { market, observations, proofs } = await cache.ready;
  if (!market) return [];
  const lookup = new Map(market.rows.map(row => [row.contractAddress, row.demand]));
  for (const [contract, row] of Object.entries(observations)) {
    if (row.faction === market.faction && row.checkedAtMs >= market.fetchedAtMs) lookup.set(contract, row.demand);
  }
  const [{ withRpcDeadline }, { diagnoseBonusDemand }] = await Promise.all([
    domainModule('rpc-fetch-limiter'), domainModule('bonus-demand'),
  ]);
  let changed = false;
  const results = await Promise.all([...new Set(contracts)].filter(contract => lookup.has(contract)).map(async contract => {
    const context = lookup.get(contract);
    if (!context) return { contract, revision: null, diagnostic: {
      status: 'state-unavailable', detail: 'The market scan could not verify the latest rental state.', transactionsScanned: 0,
    } };
    const saved = proofs[contract];
    if (saved?.revision === context.revision) return saved;
    const diagnostic = await withRpcDeadline(AbortSignal.timeout(120_000), () => diagnoseBonusDemand(settings.rpcUrl, context, saved?.diagnostic));
    const proof = { contract, revision: context.revision, diagnostic };
    if ((diagnostic.status === 'verified' && !diagnostic.historyPartial) || diagnostic.status === 'no-completed-period') {
      proofs[contract] = proof;
      changed = true;
    }
    return proof;
  }));
  if (changed) await cache.save().catch(() => {});
  return results;
});

ipcMain.handle('bonus:save', async (event, profile, configuration) => {
  await requireAephiaAccess();
  requireTrustedUpdaterRenderer(event);
  const [{ loadBonusSettings, saveBonusSettings }, settings] = await Promise.all([domainModule('bonus-store'), loadRuntimeSettings()]);
  if (!profile || profile !== settings.playerProfile) throw new Error('The active Player Profile changed. Reload Bonus Strategy.');
  const directory = app.getPath('userData');
  const previous = await loadBonusSettings(directory, profile);
  const saved = await saveBonusSettings(directory, profile, configuration);
  // Min rate/d controls discovery only. Keep the current FCFS poll and timer intact.
  if (JSON.stringify(previous.rules) !== JSON.stringify(saved.rules)) refreshBonusStrategy();
  return saved;
});

ipcMain.handle('sender:check', async event => {
  requireTrustedUpdaterRenderer(event);
  await requireAephiaAccess();
  const { checkSenderAccess, onSenderUnauthorized } = await domainModule('lcfs');
  onSenderUnauthorized(() => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sender:unauthorized');
  });
  return checkSenderAccess(await loadSettingsWithSecrets());
});

ipcMain.handle('settings:load', async () => {
  await requireAephiaAccess();
  const [{ getRpcRequestsPerSecond }, settings] = await Promise.all([
    domainModule('fleet-database'), loadSettingsWithSecrets(),
  ]);
  if (!settings.sniperPaused && !stopStrategy) refreshSnipper();
  return {
    ...settings,
    useRpcLimiter: false,
    rpcRequestsPerSecond: getRpcRequestsPerSecond(sharedDatabasePath()),
    aephiaApiKey: '',
    heliusApiKey: '',
    hotWalletSecret: '',
    hotWalletAddress: hotWalletAddress(settings),
    secureSettingsStatus: secureSettingsStatus(settings),
  };
});

ipcMain.handle('settings:save', async (_event, settings) => {
  await requireAephiaAccess();
  const [{ saveSettings, validateSettings }, { setRpcRequestsPerSecond }] = await Promise.all([
    domainModule('settings-store'), domainModule('fleet-database'),
  ]);
  const current = await loadSettingsWithSecrets();
  const replacementKey = String(settings?.aephiaApiKey || '').trim();
  const senderKey = String(settings?.heliusApiKey || '').trim();
  const replacementWallet = String(settings?.hotWalletSecret || '').trim();
  const nextWallet = replacementWallet || current.hotWalletSecret;
  if (replacementKey) {
    const access = await validateAephiaAccessToken(replacementKey, true);
    if (access.status !== 'valid') throw new Error(access.message);
  }
  if (replacementWallet) getHotWalletAddressFromSecret(replacementWallet);
  const replacements = {};
  if (replacementKey) replacements.aephiaApiKey = replacementKey;
  if (senderKey || settings?.clearHeliusApiKey) replacements.heliusApiKey = senderKey;
  if (replacementWallet) replacements.hotWalletSecret = replacementWallet;
  const nextSettings = validateSettings({ ...current, ...settings, sniperPaused: current.sniperPaused, aephiaApiKey: '',
    walletAddress: nextWallet ? getHotWalletAddressFromSecret(nextWallet) : current.walletAddress });
  const { RpcRoutes, configureRpcRoutes } = await domainModule('rpc-routes');
  const fallbacks = await readRpcFallbacks();
  for (const [i, key] of fallbackKeys.entries()) {
    const raw = String(settings?.[key] || '').trim();
    if (raw || settings?.[key + 'Clear']) {
      fallbacks[i] = settings[key + 'Clear'] ? '' : raw;
      replacements[key] = fallbacks[i];
    }
  }
  new RpcRoutes(nextSettings.rpcUrl, ...fallbacks);
  stopSnipper();
  if (Object.keys(replacements).length) await writeSecureValues(replacements);
  await saveSettings(settingsPath(), nextSettings);
  configureRpcRoutes(nextSettings.rpcUrl, ...fallbacks);
  setRpcRequestsPerSecond(sharedDatabasePath(), nextSettings.rpcRequestsPerSecond);
  refreshBonusStrategy();
  refreshSnipper();
  const next = { ...current, ...replacements, aephiaApiKey: replacementKey || current.aephiaApiKey, hotWalletSecret: nextWallet };
  return { ok: true, hotWalletAddress: hotWalletAddress(next), secureSettingsStatus: secureSettingsStatus(next) };
});

ipcMain.handle('settings:remove-hot-wallet', async () => {
  await requireAephiaAccess();
  const { saveSettings } = await domainModule('settings-store');
  const current = await loadSettingsWithSecrets();
  stopSnipper();
  await saveSettings(settingsPath(), { ...current, aephiaApiKey: '', walletAddress: '' });
  await writeSecureValues({ hotWalletSecret: '' });
  refreshBonusStrategy();
  return { ok: true, hotWalletAddress: '', secureSettingsStatus: { hotWalletSecret: false } };
});

ipcMain.handle('profile:faction', async () => {
  await requireAephiaAccess();
  const settings = await loadSettingsWithSecrets();
  if (!settings.playerProfile) return { faction: null, profileFactionAddress: null };
  const { resolvePlayerFaction } = await domainModule('profile-faction');
  return resolvePlayerFaction(settings.playerProfile, settings.rpcUrl);
});

ipcMain.handle('rpc-limiter:status', async () => {
  await requireAephiaAccess();
  const { getRpcRequestsPerSecond } = await domainModule('fleet-database');
  const { getRpcRoutes } = await domainModule('rpc-routes');
  const routes = getRpcRoutes();
  return { requestsPerSecond: getRpcRequestsPerSecond(sharedDatabasePath()), ...routes?.status(),
    configured: [Boolean(routes?.urls[1]), Boolean(routes?.urls[2])] };
});

ipcMain.handle('rpc-usage:day', async (_event, utcDate) => {
  await requireAephiaAccess();
  const { readRpcUsageDay } = await domainModule('fleet-database');
  return readRpcUsageDay(sharedDatabasePath(), String(utcDate || ''));
});

ipcMain.handle('refresh:next-delay', async (_event, endTimes) => {
  await requireAephiaAccess();
  const { nextRefreshDelayMs } = await domainModule('refresh-schedule');
  const values = Array.isArray(endTimes)
    ? endTimes.map((value) => value === null || Number.isFinite(value) ? value : null)
    : [];
  return nextRefreshDelayMs(values);
});

ipcMain.handle('updates:check', async (event) => {
  await requireAephiaAccess();
  requireTrustedUpdaterRenderer(event);
  return checkForUpdates();
});

ipcMain.handle('updates:download-and-restart', async (event) => {
  await requireAephiaAccess();
  requireTrustedUpdaterRenderer(event);
  return downloadUpdateAndRestart();
});

ipcMain.handle('history:open-transaction', async (_event, value) => {
  await requireAephiaAccess();
  if(typeof value!=='string'||! /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value))throw new Error('Invalid transaction signature');
  await shell.openExternal(`https://solscan.io/tx/${value}`);
});

ipcMain.handle('history:open-account', async (_event, value) => {
  await requireAephiaAccess();
  const { requireSolanaAddress } = await domainModule('solana-address');
  const account = requireSolanaAddress(value, 'Explorer account');
  await shell.openExternal(`https://solscan.io/account/${account}`);
});

const historyRefreshes = new Map();
const historyFleetNames = new Map();
const earningsRefreshes = new Map();
function historyDatabasePath() {
  return path.join(app.getPath('userData'), 'rental-history.sqlite');
}
const missingHistoryNames = new Map();
async function refreshStoredRentalHistory(settings, wallets, forceCompleted = false) {
  const file = historyDatabasePath();
  const key = `${settings.playerProfile}:${settings.rpcUrl}`;
  // Serialize a requested full scan behind any automatic incremental scan.
  if (forceCompleted && historyRefreshes.has(key)) await historyRefreshes.get(key).catch(() => {});
  if (!historyRefreshes.has(key)) {
    const refresh = (async () => {
      const { discoverRentals, recordRentals } = await domainModule('rental-history');
      const rows = await discoverRentals(settings.playerProfile, settings.rpcUrl);
      recordRentals(file, settings.playerProfile, rows);
      if (!wallets.length) throw new Error('Profile wallets unavailable; backfill deferred');
      const { backfillRentals } = await domainModule('history-backfill');
      await backfillRentals(file, settings.playerProfile, wallets, settings.rpcUrl, forceCompleted);
    })().finally(() => { historyRefreshes.delete(key); });
    historyRefreshes.set(key, refresh);
  }
  await historyRefreshes.get(key);
}
ipcMain.handle('history:load', async (_event, refresh = false) => {
  await requireAephiaAccess();
  const settings = await loadRuntimeSettings();
  const { readRentalHistory } = await domainModule('rental-history');
  const file = historyDatabasePath();
  let error = null;
  let roles = { addresses: [], main: null };
  if (settings.playerProfile) {
    try { roles = await (await domainModule('player-profile')).resolveHistoryWallets(settings.playerProfile, settings.rpcUrl); }
    catch (e) { error = e.message; }
  }
  if (refresh && settings.playerProfile) {
    try { await refreshStoredRentalHistory(settings, roles.addresses, refresh === 'full'); }
    catch (e) { error = e.message; }
  }
  const { loadCachedRows } = await domainModule('fleet-database');
  const names = new Map(loadCachedRows(sharedDatabasePath(), INSTANCE.instance)
    .map(item => [item.row.entry.contractAddress, item.row.snapshot.fleetName]));
  const historyRows=readRentalHistory(file, settings.playerProfile);
  const attemptedNames = new Set();
  for(const row of historyRows){
    if(names.has(row.contract))continue;
    if(!historyFleetNames.has(row.contract)){
      if (attemptedNames.has(row.contract)) continue;
      attemptedNames.add(row.contract);
      if (refresh !== 'full' && row.status === 'Completed' && missingHistoryNames.get(row.contract) > Date.now()) continue;
      try{
        const sdk=require('@sly-rentals/core');
        const fleetAddress=row.fleet || (await sdk.getContractSnapshot({contractAddress:row.contract,rpcUrl:settings.rpcUrl})).contract.data.fleet;
        const fleet=await sdk.fetchFleet(fleetAddress,settings.rpcUrl);
        historyFleetNames.set(row.contract,Buffer.from(fleet.fleetLabel).toString('utf8').replace(/\0/g,'').trim());
        missingHistoryNames.delete(row.contract);
      } catch {
        // Deleted historical fleets should not trigger fresh snapshot lookups every 15 minutes.
        if (row.status === 'Completed') missingHistoryNames.set(row.contract, Date.now() + 86_400_000);
      }
    }
    if(historyFleetNames.get(row.contract))names.set(row.contract,historyFleetNames.get(row.contract));
  }
  return { rows: historyRows.map(row => ({ ...row,
    fleetName: names.get(row.contract) || row.contract,
    walletLabel: row.borrower === settings.walletAddress ? 'Bot' : row.borrower===roles.main ? 'Main' : 'Other',
  })), error, configured: Boolean(settings.playerProfile) };
});

ipcMain.handle('earnings:balance', async event => {
  requireTrustedUpdaterRenderer(event);
  await requireAephiaAccess();
  const { readClaim } = await domainModule('atlas-claim');
  try { return await readClaim(await loadRuntimeSettings()); }
  catch { return { message: 'Claimable balance unavailable. Refresh earnings to retry.' }; }
});

ipcMain.handle('earnings:claim', async event => {
  requireTrustedUpdaterRenderer(event);
  const { claimAtlas } = await domainModule('atlas-claim');
  try {
    return await claimAtlas(async () => {
      requireTrustedUpdaterRenderer(event);
      await requireAephiaAccess();
      return loadRuntimeSettings();
    }, async (wallet, units) => {
      const amount = (Number(units) / 1e8).toLocaleString(undefined, { maximumFractionDigits: 8 });
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question', buttons: ['Cancel', 'Claim ATLAS'], defaultId: 0, cancelId: 0, noLink: true,
        title: 'Claim ATLAS', message: `Claim the full balance of ${amount} ATLAS?`,
        detail: `Destination hot wallet (${INSTANCE.instance})\n${wallet}\n\nSRSLY transfers all available refunds and bonuses at execution. The borrower account stays open. A SOL network fee applies. No Sender tip.`,
      });
      return response === 1;
    });
  } catch { return { message: 'Unable to prepare claim. Check your wallet and RPC settings.' }; }
});

ipcMain.handle('earnings:load', async (_event, refresh = false) => {
  await requireAephiaAccess();
  const settings = await loadRuntimeSettings();
  const file = historyDatabasePath();
  const [{ readAtlasEarnings, recordEarningsWalletScope }, { loadCachedRows }] = await Promise.all([
    domainModule('atlas-earnings'), domainModule('fleet-database'),
  ]);
  let error = false;
  if (refresh && settings.playerProfile) {
    const key = `${settings.playerProfile}:${settings.rpcUrl}`;
    if (!earningsRefreshes.has(key)) {
      const task = (async () => {
        const roles = await (await domainModule('player-profile')).resolveHistoryWallets(settings.playerProfile, settings.rpcUrl);
        recordEarningsWalletScope(file, settings.playerProfile, roles.addresses, roles.main);
        let failed = false;
        const scannedWallets = [...new Set([...roles.addresses, settings.walletAddress].filter(Boolean))];
        try { await refreshStoredRentalHistory(settings, scannedWallets); } catch { failed = true; }
        const { backfillEarningsEvidence } = await domainModule('history-backfill');
        await backfillEarningsEvidence(file, settings.playerProfile, roles.addresses, settings.rpcUrl);
        const { refreshEarningsRates } = await domainModule('earnings-prices');
        const { rows } = readAtlasEarnings(file, settings.playerProfile, roles.addresses);
        const bidTimes = rows.filter(row => row.solFeesAtlas === null && row.bidCostSol > 0).map(row => row.bidAtMs);
        try { await refreshEarningsRates(file, bidTimes, settings.aephiaApiKey); } catch { failed = true; }
        return failed;
      })().finally(() => { earningsRefreshes.delete(key); });
      earningsRefreshes.set(key, task);
    }
    try { error = await earningsRefreshes.get(key); } catch { error = true; }
  }
  const report = readAtlasEarnings(file, settings.playerProfile, undefined, hotWalletAddress(settings));
  const names = new Map(loadCachedRows(sharedDatabasePath(), INSTANCE.instance).flatMap(({ row }) =>
    row.snapshot.fleetName ? [[row.entry.contractAddress, row.snapshot.fleetName]] : []));
  if (refresh && !error) {
    const unknown = [...new Set(report.rows.map(row => row.contract))]
      .filter(contract => !names.has(contract) && !historyFleetNames.has(contract)).slice(0, 8);
    const { rentalSdk } = await domainModule('rental-sdk');
    const sdk = rentalSdk();
    await Promise.allSettled(unknown.map(async contract => {
      const account = await sdk.fetchContract(contract, settings.rpcUrl);
      const fleet = await sdk.fetchFleet(account.data.fleet, settings.rpcUrl);
      const name = Buffer.from(fleet.fleetLabel).toString('utf8').replace(/\0/g, '').trim();
      if (name) historyFleetNames.set(contract, name);
    }));
  }
  return {
    ...report, configured: Boolean(settings.playerProfile), error,
    rows: report.rows.map(row => ({ ...row, fleetName: names.get(row.contract) || historyFleetNames.get(row.contract) || null })),
  };
});

async function preflightContext() {
  const [{ loadWatchlist }, { loadCachedRows }] = await Promise.all([
    domainModule('watchlist-store'), domainModule('fleet-database'),
  ]);
  const [watchlist, settings] = await Promise.all([loadWatchlist(watchlistPath()), loadRuntimeSettings()]);
  const cached = new Map(loadCachedRows(sharedDatabasePath(), INSTANCE.instance).map(item => [item.row.entry.id, item]));
  const rows = watchlist.entries.filter(entry => entry.enabled).flatMap(entry => {
    const item = cached.get(entry.id);
    if (!item || item.row.entry.contractAddress !== entry.contractAddress) return [];
    return [{ row: { ...item.row, entry }, fetchedAtMs: item.fetchedAtMs }];
  });
  return { rows, settings };
}

function schedulePreflightRetry(id, delayMs) {
  // Read current local settings again without repeating the full funding RPC sweep.
  // Busy or closing fleets can still retry on the regular funding refresh.
  setTimeout(() => {
    void (async () => {
      await requireAephiaAccess();
      const { rows, settings } = await preflightContext();
      if (!settings.hotWalletSecret) return;
      const { collectReservationPreflights } = await domainModule('reservation-preflight');
      collectReservationPreflights(rows.map(item => item.row), settings, Date.now(), new Set(),
        { schedule: schedulePreflightRetry, onlyId: id });
    })().catch(() => { /* The regular refresh will retry after access or cache errors. */ });
  }, delayMs).unref();
}

ipcMain.handle('funding:refresh', async () => {
  await requireAephiaAccess();
  const [{ loadAtlasBalance, estimateFunding }, { collectReservationPreflights },
    { findChangedReservations }, { withRpcDeadline }] = await Promise.all([
    domainModule('funding'), domainModule('reservation-preflight'),
    domainModule('protocol-snapshot'), domainModule('rpc-fetch-limiter'),
  ]);
  const { rows, settings } = await preflightContext();
  const [available, changed] = await Promise.all([
    loadAtlasBalance(settings.walletAddress, settings.rpcUrl),
    withRpcDeadline(AbortSignal.timeout(10_000), () => findChangedReservations(rows.map(item => item.row), settings.rpcUrl)).catch(() => new Set()),
  ]);
  const preflights = settings.hotWalletSecret ? collectReservationPreflights(rows.map(item => item.row), settings, Date.now(), changed, { schedule: schedulePreflightRetry }) : new Map();
  return rows.map(({ row, fetchedAtMs }) => {
    const { entry, snapshot } = row;
    const preflight = preflights.get(entry.id) ?? null;
    return {
      id: entry.id, contractAddress: entry.contractAddress, requestedDurationSeconds: entry.requestedDurationSeconds,
      lcfs: entry.lcfs, canSafelyOperate: entry.canSafelyOperate, maximumReservationBidAtlas: entry.maximumReservationBidAtlas,
      maximumRentalRateAtlasPerDay: entry.maximumRentalRateAtlasPerDay, fetchedAtMs,
      refreshNeeded: changed.has(entry.id) || preflight?.status === 'stale',
      funding: estimateFunding(entry, snapshot, available), preflight,
    };
  });
});

ipcMain.handle('watchlist:refresh', async (_event, entryIds) => {
  await requireAephiaAccess();
  const [{ loadWatchlist }, { refreshWatchlist, mergeRefreshWithCache }, { loadCachedRows, saveCachedRow }] = await Promise.all([
    domainModule('watchlist-store'), domainModule('live-refresh'), domainModule('fleet-database'),
  ]);
  const [watchlist, settings] = await Promise.all([
    loadWatchlist(watchlistPath()), loadRuntimeSettings(),
  ]);
  const requestedIds = Array.isArray(entryIds) ? new Set(entryIds.filter((value) => typeof value === 'string')) : null;
  const selectedEntries = requestedIds
    ? watchlist.entries.filter((entry) => requestedIds.has(entry.id))
    : watchlist.entries;
  const liveResults = await refreshWatchlist(selectedEntries, settings);
  for (const result of liveResults) {
    if (result.ok) saveCachedRow(sharedDatabasePath(), INSTANCE.instance, result.row, result.fetchedAtMs);
  }
  await scheduleLcfsAttempts(watchlist, settings, liveResults, new Set(selectedEntries.map((entry) => entry.id)));
  const expectedContracts = new Map(watchlist.entries.map((entry) => [entry.id, entry.contractAddress]));
  return mergeRefreshWithCache(liveResults, loadCachedRows(sharedDatabasePath(), INSTANCE.instance), expectedContracts);
});

ipcMain.handle('reservation:review', async (_event, entryId) => {
  await requireAephiaAccess();
  if (typeof entryId !== 'string' || !entryId) throw new Error('Watchlist entry ID is required');
  const [{ loadWatchlist }, { prepareReservationReview }] = await Promise.all([
    domainModule('watchlist-store'), domainModule('reservation-review'),
  ]);
  const [watchlist, settings] = await Promise.all([
    loadWatchlist(watchlistPath()), loadRuntimeSettings(),
  ]);
  const entry = watchlist.entries.find((candidate) => candidate.id === entryId);
  if (!entry) throw new Error('Watchlist entry not found');
  return prepareReservationReview(entry, settings);
});

ipcMain.handle('lcfs:state', async () => {
  await requireAephiaAccess();
  const state = await readLcfsState();
  return state.attempts;
});
ipcMain.handle('reservation:simulate', async (_event, entryId) => {
  await requireAephiaAccess();
  if (typeof entryId !== 'string' || !entryId) throw new Error('Watchlist entry ID is required');
  const [{ loadWatchlist }, { simulateReservation }] = await Promise.all([
    domainModule('watchlist-store'), domainModule('reservation-simulation'),
  ]);
  const [watchlist, settings] = await Promise.all([
    loadWatchlist(watchlistPath()), loadRuntimeSettings(),
  ]);
  const entry = watchlist.entries.find((candidate) => candidate.id === entryId);
  if (!entry) throw new Error('Watchlist entry not found');
  return simulateReservation(entry, settings);
});

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(async () => {
    const { installLimitedRpcFetch } = await domainModule('rpc-fetch-limiter');
    const { loadSettings } = await domainModule('settings-store');
    const { configureRpcRoutes } = await domainModule('rpc-routes');
    try {
      const { rpcUrl } = await loadSettings(settingsPath());
      configureRpcRoutes(rpcUrl, ...await readRpcFallbacks());
    } catch { console.warn('Check the saved RPC settings. Fallback routing is unavailable.'); }
    installLimitedRpcFetch(sharedDatabasePath(), INSTANCE.instance);
    createWindow();
    aephiaValidationTimer = setInterval(() => {
      void validateStoredAephiaAccess(true).catch(() => clearLcfsTimers());
    }, 5 * 60 * 1_000);
    aephiaValidationTimer.unref();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    clearLcfsTimers();
    refreshBonusStrategy();
    if (aephiaValidationTimer) clearInterval(aephiaValidationTimer);
    aephiaValidationTimer = null;
    if (process.platform !== 'darwin') app.quit();
  });
}
