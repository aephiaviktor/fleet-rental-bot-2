const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { buildHelperLauncher } = require('./update-handshake.cjs');
const { spawn } = require('node:child_process');

function crashLocation(error) {
  // Avoid logging exception messages, URLs, wallet data or absolute paths.
  const frames = String(error?.stack || '').split('\n').slice(1)
    .map(line => line.match(/[\\/]([\w.-]+\.[cm]?js:\d+:\d+)\)?\s*$/)?.[1])
    .filter(Boolean).slice(0, 5);
  const type = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError' : 'Error';
  return [type, ...frames].join(' ');
}

function installRecovery(app, instance, runtime = process, launch = spawn) {
  const exe = runtime.env.PORTABLE_EXECUTABLE_FILE;
  if (!app.isPackaged || runtime.platform !== 'win32' || !exe) return;
  const marker = path.join(instance.userData, 'crash-recovery.run');
  const log = path.join(instance.userData, 'crash-recovery.log');
  const token = randomUUID();
  let stopping = false;
  let failed = false;
  function record(event) {
    try {
      fs.appendFileSync(log, new Date().toISOString() + ' v' + app.getVersion() + ' pid=' + runtime.pid + ' ' + event + '\n');
    } catch { /* Logging must never block shutdown. */ }
  }
  function stop() {
    if (failed || stopping) return;
    stopping = true;
    try {
      if (fs.readFileSync(marker, 'utf8') === token) fs.unlinkSync(marker);
    } catch { record('disarm-failed'); }
  }
  function fatal(phase, error) {
    if (stopping || failed) return;
    failed = true;
    try { record(phase + ' ' + crashLocation(error)); }
    finally { runtime.exit(1); }
  }
  try {
    fs.mkdirSync(instance.userData, { recursive: true });
    fs.writeFileSync(marker, token);
    const script = fs.readFileSync(path.join(__dirname, 'crash-watch.ps1'), 'utf8');
    const scriptPath = path.join(instance.userData, 'crash-watch.ps1');
    const launcherPath = path.join(instance.userData, 'crash-watch.vbs');
    fs.writeFileSync(scriptPath, script);
    fs.writeFileSync(launcherPath, '\uFEFF' + buildHelperLauncher(scriptPath), 'utf16le');
    const history = runtime.argv.find(arg => /^--recoveries=\d{13}(,\d{13}){0,2}$/.test(arg));
    const env = {
      ...runtime.env, FR_MAIN: String(runtime.pid), FR_WRAPPER: String(runtime.ppid),
      FR_EXE: exe, FR_INSTANCE: instance.instance, FR_TOKEN: token, FR_MARKER: marker,
      FR_LOG: log, FR_HISTORY: history?.split('=')[1] || '',
    };
    for (const key of Object.keys(env)) if (/^PORTABLE_/i.test(key)) delete env[key];
    const watcher = launch(path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe'),
      ['//B', '//Nologo', launcherPath],
      { cwd: instance.userData, detached: true, windowsHide: true, stdio: 'ignore', env });
    watcher.once('error', err => record('watcher-launch-failed ' + err.code));
    watcher.once('exit', code => { if (!stopping) record('watcher-exited-early ' + code); });
    record('watcher-launched');
    watcher.unref();
  } catch (error) {
    record('watcher-setup-failed ' + crashLocation(error));
    return;
  }
  app.once('before-quit', stop);
  runtime.on('uncaughtException', error => fatal('uncaughtException', error));
  runtime.on('unhandledRejection', error => fatal('unhandledRejection', error));
  return {
    stop,
    monitor(window) {
      window.once('session-end', stop);
      window.webContents.on('render-process-gone', (_, details) => {
        if (details.reason !== 'clean-exit') fatal('renderer ' + details.reason + ' exit=' + details.exitCode);
      });
    },
  };
}

module.exports = { installRecovery };
