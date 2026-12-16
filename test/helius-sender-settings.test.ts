import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { address } from '@solana/kit';
import { lcfsFeeInstructions, submitPreparedTransaction } from '../src/lcfs.js';
import { DEFAULT_SETTINGS, validateSettings } from '../src/settings-store.js';

test('Helius Sender defaults on for Fleet Reservations and off for Bonus Strategy', () => {
  assert.equal(DEFAULT_SETTINGS.useHeliusSender, true);
  assert.equal(DEFAULT_SETTINGS.transactionPriorityFeeMicroLamports, 1_000);
  assert.equal(DEFAULT_SETTINGS.heliusSenderTipSol, 0.000005);
  assert.deepEqual(DEFAULT_SETTINGS.bonusSender, {
    useHeliusSender: false, transactionPriorityFeeMicroLamports: 1_000, heliusSenderTipSol: 0.0002,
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
  assert.equal(high.adaptiveSenderMax, true);
  assert.deepEqual(validateSettings(high), high);
  assert.throws(() => validateSettings({ ...high, senderMaxTipSol: 0.0009 }), /Sender Max tip/);
  assert.throws(() => validateSettings({ ...high, heliusSenderTipSol: 0.001 }), /standard tip/);
  const migrated = validateSettings(legacy);
  assert.equal(migrated.useHeliusSender, true);
  assert.equal(migrated.transactionPriorityFeeMicroLamports, 1_000);
  assert.equal(migrated.heliusSenderTipSol, 0.000005);
  assert.deepEqual(migrated.bonusSender, DEFAULT_SETTINGS.bonusSender);
  assert.equal(validateSettings({ ...legacy, useHeliusSender: false }).useHeliusSender, false);
  assert.equal(validateSettings({ ...legacy, heliusSenderTipSol: 0.0001 }).useHeliusSender, false);
});

test('each sender validates and retains its own priority fee and tip', () => {
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, transactionPriorityFeeMicroLamports: 1.5 }), /Transaction priority fee/);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, useHeliusSender: true, heliusSenderTipSol: 0.000004 }), /at least 0.000005 SOL/);
  assert.equal(validateSettings({ ...DEFAULT_SETTINGS, useHeliusSender: false, heliusSenderTipSol: 0.0001 }).heliusSenderTipSol, 0.0001);
  const bonusSender = { useHeliusSender: false, transactionPriorityFeeMicroLamports: 2500, heliusSenderTipSol: 0.0001 };
  const settings = validateSettings({ ...DEFAULT_SETTINGS, bonusSender });
  assert.equal(settings.useHeliusSender, true);
  assert.equal(settings.transactionPriorityFeeMicroLamports, 1_000);
  assert.deepEqual(settings.bonusSender, bonusSender);
  assert.throws(() => validateSettings({ ...settings, bonusSender: { ...bonusSender, useHeliusSender: true } }), /tip for Bonus Strategy/);
});

test('Settings UI exposes independent sender controls in the two strategy sections', async () => {
  const [html, renderer] = await Promise.all([
    readFile(new URL('../../ui/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../../ui/app.js', import.meta.url), 'utf8'),
  ]);
  const fleet = html.indexOf('<h3>Fleet Reservations</h3>');
  const bonus = html.indexOf('<h3>Bonus Strategy</h3>', fleet);
  assert.ok(fleet >= 0 && bonus > fleet);
  for (const name of ['use-helius-sender', 'transaction-priority-fee', 'helius-sender-tip']) {
    assert.match(html.slice(fleet, bonus), new RegExp(`id="settings-${name}"`));
    assert.match(html.slice(bonus), new RegExp(`id="settings-bonus-${name}"`));
  }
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
  const settingsUi = runInNewContext(`${source}\n({ renderSenderSettings, readSenderSettings });`, { $: control });
  settingsUi.renderSenderSettings(DEFAULT_SETTINGS);
  const adaptive = control('settings-adaptive-sender-max');
  const maxTip = control('settings-sender-max-tip');
  assert.ok(adaptive.checked && !maxTip.disabled);
  maxTip.value = '0.002';
  assert.equal(settingsUi.readSenderSettings('settings-', DEFAULT_SETTINGS).senderMaxTipSol, 0.002);
  adaptive.checked = false;
  adaptive.onchange!();
  assert.ok(maxTip.disabled && maxTip.label.hidden);
  assert.equal(settingsUi.readSenderSettings('settings-', DEFAULT_SETTINGS).adaptiveSenderMax, false);
  const tip = control('settings-bonus-helius-sender-tip');
  const toggle = control('settings-bonus-use-helius-sender');
  assert.ok(tip.label.hidden && tip.disabled);
  assert.equal(control('settings-helius-sender-tip').disabled, false);
  toggle.checked = true;
  toggle.onchange!();
  assert.ok(!tip.label.hidden && !tip.disabled);
  tip.value = '0.0007';
  assert.equal(settingsUi.readSenderSettings('settings-bonus-', DEFAULT_SETTINGS.bonusSender).heliusSenderTipSol, 0.0007);
  toggle.checked = false;
  toggle.onchange!();
  assert.ok(tip.label.hidden && tip.disabled);
  assert.equal(settingsUi.readSenderSettings('settings-bonus-', DEFAULT_SETTINGS.bonusSender).heliusSenderTipSol, 0.0002);
});

test('FCFS can use the configured RPC, with priority fee and no Helius tip', async () => {
  const wallet = address('FiELMQBWWxRtv78dQQcpD2McCsrRZMhgbXETrH1EyMk7');
  const rpcUrl = 'https://rpc.example.test';
  const settings = { ...DEFAULT_SETTINGS, rpcUrl, ...DEFAULT_SETTINGS.bonusSender, transactionPriorityFeeMicroLamports: 2500 };
  const helius = { ...settings, useHeliusSender: true, heliusApiKey: 'example' };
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
