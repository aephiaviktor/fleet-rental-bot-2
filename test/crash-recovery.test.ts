import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const { installRecovery } = createRequire(import.meta.url)('../../electron/crash-recovery.cjs');

function setup(t: import('node:test').TestContext) {
  const userData = mkdtempSync(join(tmpdir(), 'ONI test '));
  t.after(() => rmSync(userData, { recursive: true, force: true }));
  const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => 'test' });
  const exits: number[] = [];
  const runtime = Object.assign(new EventEmitter(), {
    platform: 'win32', pid: 100, ppid: 99, exit: (code: number) => exits.push(code),
    env: { PORTABLE_EXECUTABLE_FILE: join(userData, "bot's app.exe") },
    argv: ['app','--instance','ONI','--update-token','private','--recoveries=1798433582000'],
  });
  const marker = join(userData, 'crash-recovery.run');
  const log = () => readFileSync(join(userData, 'crash-recovery.log'), 'utf8');
  let env: Record<string,string> = {};
  const arm = () => installRecovery(app, { instance: 'ONI', userData }, runtime,
    (_: string, args: string[], options: {env: Record<string,string>}) => {
      env = options.env;
      return Object.assign(new EventEmitter(), { unref() {} });
    });
  const recovery = arm();
  return { runtime, app, exits, marker, log, recovery, env, arm };
}

test('portable recovery scopes the watcher and passes only restart history from argv', t => {
  const { env, marker, runtime } = setup(t);
  assert.equal(env.FR_INSTANCE, 'ONI');
  assert.equal(env.FR_MARKER, marker);
  assert.equal(env.FR_TOKEN, readFileSync(marker, 'utf8'));
  assert.equal(env.FR_EXE, runtime.env.PORTABLE_EXECUTABLE_FILE);
  assert.equal(env.FR_HISTORY, '1798433582000');
  assert.ok(!JSON.stringify(env).includes('private'));
});
test('normal exit and updater handoff disarm, stale watcher cannot disarm a newer run', t => {
  const a = setup(t);
  a.app.emit('before-quit');
  assert.ok(!existsSync(a.marker));
  const b = setup(t);
  const current = b.arm();
  b.recovery.stop();
  assert.ok(existsSync(b.marker));
  current.stop();
  assert.ok(!existsSync(b.marker));
});
test('fatal JavaScript exits once with a redacted stack and leaves restart armed', t => {
  const { runtime, exits, marker, log } = setup(t);
  const error = new TypeError('private');
  error.stack = 'TypeError: private\n    at bid (C:\\private\\main.cjs:12:34)';
  runtime.emit('uncaughtException', error);
  runtime.emit('unhandledRejection', error);
  assert.deepEqual(exits, [1]);
  assert.match(log(), /uncaughtException TypeError main.cjs:12:34/);
  assert.doesNotMatch(log(), /private/);
  assert.ok(existsSync(marker));
});
test('renderer recovery skips clean exits and responds to a crash', t => {
  const { recovery, exits } = setup(t);
  const window = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
  recovery.monitor(window);
  window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit' });
  assert.deepEqual(exits, []);
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  assert.deepEqual(exits, [1]);
});
