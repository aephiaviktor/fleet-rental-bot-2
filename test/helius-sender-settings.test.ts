import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { address } from '@solana/kit';
import { lcfsFeeInstructions, submitPreparedTransaction, submitPreparedToHelius, checkSenderAccess, onSenderUnauthorized } from '../src/lcfs.js';
import { bonusRpcSettings } from '../src/bonus-strategy.js';
import { DEFAULT_SETTINGS, validateSettings } from '../src/settings-store.js';

test('Helius Sender defaults on for Fleet Reservations and off for Bonus Strategy', () => {
  assert.equal(DEFAULT_SETTINGS.useHeliusSender, true);
  assert.equal(DEFAULT_SETTINGS.transactionPriorityFeeMicroLamports, 1_000);
  assert.equal(DEFAULT_SETTINGS.heliusSenderTipSol, 0.000005);
  assert.deepEqual(DEFAULT_SETTINGS.bonusSender, {
    transactionPriorityFeeMicroLamports: 1_000,
  });
  assert.equal('aggressiveSendIntervalMs' in DEFAULT_SETTINGS, false);
  assert.equal('heliusPriorityFeeMaxMicroLamports' in DEFAULT_SETTINGS, false);
});

test('legacy settings preserve Fleet Reservations preferences and default Bonus Strategy to direct RPC', () => {
  const legacy = { ...DEFAULT_SETTINGS } as Record<string, unknown>;
  delete legacy.useHeliusSender;
  delete legacy.transactionPriorityFeeMicroLamports;
  delete legacy.heliusSenderTipSol;
  delete legacy.bonusSender;
  delete legacy.adaptiveSenderMax;
  delete legacy.senderMaxTipSol;
  assert.equal(validateSettings({ ...legacy, heliusSenderTipSol: 0.0002 }).heliusSenderTipSol, 0.000005);
  assert.equal(validateSettings({ ...legacy, heliusSenderTipSol: 0.0004 }).heliusSenderTipSol, 0.0004);
  const high = validateSettings({ ...legacy, heliusSenderTipSol: 0.002 });
  assert.equal(high.senderMaxTipSol, 0.002);
  assert.equal(high.heliusSenderTipSol, 0.000005);
  assert.equal('adaptiveSenderMax' in high, false);
  const fixed = validateSettings({ ...DEFAULT_SETTINGS, adaptiveSenderMax: false, heliusSenderTipSol: 0.002 });
  assert.equal(fixed.senderMaxTipSol, 0.002);
  assert.equal(fixed.heliusSenderTipSol, 0.000005);
  assert.deepEqual(validateSettings(fixed), fixed);
  assert.deepEqual(validateSettings(high), high);
  assert.throws(() => validateSettings({ ...high, senderMaxTipSol: 0.0009 }), /Sender Max tip/);
  assert.throws(() => validateSettings({ ...high, heliusSenderTipSol: 0.001 }), /Sender SWQOS tip/);
  const migrated = validateSettings(legacy);
  assert.equal(migrated.useHeliusSender, true);
  assert.equal(migrated.transactionPriorityFeeMicroLamports, 1_000);
  assert.equal(migrated.heliusSenderTipSol, 0.000005);
  assert.deepEqual(migrated.bonusSender, DEFAULT_SETTINGS.bonusSender);
  assert.equal(validateSettings({ ...legacy, useHeliusSender: false }).useHeliusSender, false);
  assert.equal(validateSettings({ ...legacy, heliusSenderTipSol: 0.0001 }).useHeliusSender, false);
});

test('Bonus Strategy preserves the priority fee and discards legacy Sender options', () => {
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, transactionPriorityFeeMicroLamports: 1.5 }), /Transaction priority fee/);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, useHeliusSender: true, heliusSenderTipSol: 0.000004 }), /at least 0.000005 SOL/);
  assert.equal(validateSettings({ ...DEFAULT_SETTINGS, useHeliusSender: false, heliusSenderTipSol: 0.0001 }).heliusSenderTipSol, 0.0001);
  const bonusSender = { useHeliusSender: false, transactionPriorityFeeMicroLamports: 2500, heliusSenderTipSol: 0.0001 };
  const settings = validateSettings({ ...DEFAULT_SETTINGS, bonusSender });
  assert.equal(settings.useHeliusSender, true);
  assert.equal(settings.transactionPriorityFeeMicroLamports, 1_000);
  assert.deepEqual(settings.bonusSender, { transactionPriorityFeeMicroLamports: 2500 });
  assert.deepEqual(validateSettings({ ...settings, bonusSender: { ...bonusSender, useHeliusSender: true } }).bonusSender, settings.bonusSender);
  assert.throws(() => validateSettings({ ...settings, bonusSender: { ...bonusSender, transactionPriorityFeeMicroLamports: 0 } }), /priority fee for Bonus Strategy/);
});

test('Settings UI keeps only a priority fee for Bonus Strategy', async () => {
  const [html, renderer] = await Promise.all([
    readFile(new URL('../../ui/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../../ui/app.js', import.meta.url), 'utf8'),
  ]);
  const fleet = html.indexOf('<h3>Fleet Reservations</h3>');
  const bonus = html.indexOf('<h3>Bonus Strategy</h3>', fleet);
  assert.ok(fleet >= 0 && bonus > fleet);
  assert.ok(html.slice(fleet, bonus).includes("Enable automatic LCFS bidding"));
  assert.ok(html.slice(fleet, bonus).includes("Sender SWQOS tip (SOL)"));
  for (const name of ['use-helius-sender', 'transaction-priority-fee', 'helius-sender-tip']) {
    assert.match(html.slice(fleet, bonus), new RegExp(`id="settings-${name}"`));
  }
  assert.match(html.slice(bonus), /id="settings-bonus-transaction-priority-fee"/);
  assert.doesNotMatch(html + renderer, /settings-bonus-(use-helius-sender|helius-sender-tip)/);
  assert.match(renderer, /useHeliusSender/);
  assert.match(renderer, /heliusSenderTipSol/);
  assert.doesNotMatch(html, /settings-aggressive-send-interval|settings-helius-priority-fee-max/);

  const controls = new Map<string, {
    checked: boolean; value: string; disabled: boolean; label: { hidden: boolean }; closest: () => { hidden: boolean }; onchange?: () => void;
  }>();
  const control = (id: string) => {
    if (!controls.has(id)) {
      const label = { hidden: false };
      controls.set(id, { checked: false, value: '', disabled: false, label, closest: () => label });
    }
    return controls.get(id)!;
  };
  const source = renderer.slice(renderer.indexOf('function renderSenderSettings('), renderer.indexOf('async function bootUnlocked('));
  let rejection!: () => void;
  const window = { fleetRentalBot: {
    onSenderUnauthorized(callback: () => void) { rejection = callback; },
    checkSender: async () => 'authorized',
  } };
  const settingsUi = runInNewContext(`${source}\n({ renderSenderSettings, readSenderSettings, checkSenderAccess });`, { $: control, window });
  await settingsUi.checkSenderAccess();
  const status = control('sender-access') as unknown as { className:string; textContent:string };
  assert.equal(status.className,'funding-ready');
  rejection();
  assert.equal(status.className,'check-error');
  assert.match(status.textContent,/rejected/);
  settingsUi.renderSenderSettings(DEFAULT_SETTINGS);
  assert.doesNotMatch(html + renderer, /settings-adaptive-sender-max|snipper-max/);
  const fleetToggle = control('settings-use-helius-sender');
  const maxTip = control('settings-sender-max-tip');
  fleetToggle.checked = false;
  fleetToggle.onchange!();
  assert.ok(control('settings-helius-sender-tip').disabled);
  assert.ok(!maxTip.disabled && !maxTip.label.hidden);
  maxTip.value = '0.002';
  assert.equal(settingsUi.readSenderSettings(DEFAULT_SETTINGS).senderMaxTipSol, 0.002);
  assert.equal(settingsUi.readSenderSettings(DEFAULT_SETTINGS).useHeliusSender, false);
  fleetToggle.checked = true;
  fleetToggle.onchange!();
  const fee = control('settings-bonus-transaction-priority-fee');
  fee.value = '2500';
  assert.equal(settingsUi.readSenderSettings(DEFAULT_SETTINGS).bonusSender.transactionPriorityFeeMicroLamports, 2500);
  assert.equal(control('settings-helius-sender-tip').disabled, false);
});

test('FCFS always uses direct RPC even with legacy Sender Max enabled', async () => {
  const wallet = address('FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7');
  const rpcUrl = 'https://rpc.example.test';
  const legacy = { ...DEFAULT_SETTINGS, rpcUrl,
    bonusSender: { useHeliusSender: true, heliusSenderTipSol: 0.001, transactionPriorityFeeMicroLamports: 2500 } };
  const settings = bonusRpcSettings(legacy);
  assert.equal(settings.useHeliusSender, false);
  assert.equal(settings.heliusSenderTipSol, 0);
  assert.equal(legacy.useHeliusSender, true);
  const helius = { ...legacy, heliusApiKey: 'example' };
  const directFees = lcfsFeeInstructions(settings, wallet);
  assert.equal(directFees.length, 1);
  assert.equal(Buffer.from(directFees[0].data!).readBigUInt64LE(1), 2500n);
  assert.equal(lcfsFeeInstructions(helius, wallet).length, 2);

  const signature = '1'.repeat(64);
  const calls: { url: string; payload: { method: string; params: [string, { skipPreflight?: boolean }] } }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const payload = JSON.parse(String(init?.body));
    calls.push({ url: String(input), payload });
    return Response.json({ jsonrpc: '2.0', id: payload.id, result: signature });
  };
  try {
    assert.equal(await submitPreparedTransaction('AA==', settings), signature);
    assert.equal(await submitPreparedTransaction('AA==', helius), signature);
    assert.deepEqual(calls.map(call => call.url), [rpcUrl, 'https://beta.helius-rpc.com/fast?api-key=example&swqos_only=true']);
    assert.deepEqual(calls.map(call => call.payload.method), ['sendTransaction', 'sendTransaction']);
    assert.notEqual(calls[0].payload.params[1].skipPreflight, true);
    assert.equal(calls[1].payload.params[1].skipPreflight, true);
  } finally { globalThis.fetch = originalFetch; }
});

test('Sender reuses only Helius RPC keys and reports gateway failures without exposing credentials', async () => {
  const settings = { ...DEFAULT_SETTINGS, rpcUrl: 'https://mainnet.helius-rpc.com/?api-key=private-key', adaptiveSenderMax: false, heliusSenderTipSol: 0.001 };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input) => {
    calls++;
    assert.equal(String(input), 'https://beta.helius-rpc.com/fast?api-key=private-key');
    return new Response('Regional Sender unavailable private-key', { status: 410 });
  };
  try {
    await assert.rejects(submitPreparedTransaction('AA==', settings), /HTTP 410 · Regional Sender unavailable \[redacted\]$/);
    await assert.rejects(submitPreparedTransaction('AA==', {
      ...settings, rpcUrl: 'https://mainnet.helius-rpc.com.example.org/?api-key=private-key',
    }), /Helius project API key/);
    assert.equal(calls, 1);
    assert.equal(validateSettings({ ...settings, heliusApiKey: 'override' }).heliusApiKey, undefined);
  } finally { globalThis.fetch = originalFetch; }
});

test('Sender probe uses Helius RPC key first and only performs a health read', async t => {
  const settings = { ...DEFAULT_SETTINGS, rpcUrl:'https://mainnet.helius-rpc.com/?api-key=url-key', heliusApiKey:'stored' };
  const keys: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    keys.push(new URL(input).searchParams.get('api-key')!);
    assert.equal(JSON.parse(String(init.body)).method, 'getHealth');
    if (keys.length === 2) return new Response('Unauthorized', {status:401});
    if (keys.length === 3) throw new Error('offline');
    return Response.json({ result: 'ok' });
  });
  assert.equal(await checkSenderAccess(settings), 'authorized');
  assert.equal(await checkSenderAccess({...settings,rpcUrl:'https://other.invalid/?api-key=third-party'}), 'unauthorized');
  assert.equal(await checkSenderAccess(settings), 'unavailable');
  assert.equal(await checkSenderAccess(DEFAULT_SETTINGS), 'missing');
  assert.deepEqual(keys,['url-key','stored','url-key']);
});

test('Sender 401 immediately retries the identical signed transaction via RPC once within the same deadline', async t => {
  const settings = { ...DEFAULT_SETTINGS, rpcUrl:'https://mainnet.helius-rpc.com/?api-key=active', heliusApiKey:'old' };
  const calls: string[] = [];
  const signal = AbortSignal.timeout(5000);
  let body: unknown;
  let warnings = 0;
  onSenderUnauthorized(() => warnings++);
  t.after(() => onSenderUnauthorized());
  t.mock.method(globalThis, 'fetch', async (input: URL|string, init: RequestInit) => {
    calls.push(String(input));
    assert.equal(init.signal, signal);
    if (calls.length === 1) {
      body = init.body;
      return new Response('Unauthorized', {status:401});
    }
    assert.equal(init.body,body);
    assert.equal(JSON.parse(String(body)).params[0],'AA==');
    return Response.json({result:'1'.repeat(64)});
  });
  assert.equal(await submitPreparedToHelius('AA==',settings,signal),'1'.repeat(64));
  assert.deepEqual(calls,['https://beta.helius-rpc.com/fast?api-key=active&swqos_only=true',settings.rpcUrl]);
  assert.equal(warnings,1);
});

test('Sender fallback respects expiry and never loops or exposes RPC failures', async t => {
  const settings = {...DEFAULT_SETTINGS,heliusApiKey:'example'};
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) controller.abort();
    return new Response('secret',{status:401});
  });
  await assert.rejects(submitPreparedToHelius('AA==',settings,controller.signal),{name:'AbortError'});
  assert.equal(calls,1);
  await assert.rejects(submitPreparedToHelius('AA==',settings),/HTTP 401 · Direct RPC fallback did not return a signature$/);
  assert.equal(calls,3);
});
