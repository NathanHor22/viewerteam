// Checks GitHub for a newer signed release, asks before installing it, then hands
// over to update-swap.ps1, which swaps the files, restarts the app and goes back
// to the old version if the new one doesn't start.
const { app, Notification, dialog } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const core = require('./update-core');
const log = require('./log');

const CHECK_EVERY = 6 * 60 * 60 * 1000;
// Tests point this at a local feed. Safe: an update still needs the release signature.
const FEED = process.env.LOCALDESK_UPDATE_FEED || core.FEED;
const ALLOW = process.env.LOCALDESK_UPDATE_FEED ? [...core.HOSTS, /^(127\.0\.0\.1|localhost)$/] : core.HOSTS;
const AUTO = !!process.env.LOCALDESK_UPDATE_FEED && !!process.env.LOCALDESK_UPDATE_AUTO; // tests only

const state = { status: 'idle', version: null, notes: '', progress: 0, error: null, checkedAt: 0 };
let found = null, onChange = () => {}, viewerCount = () => 0, notified = null, timer = null;
const dir = () => path.join(app.getPath('userData'), 'updates');
const set = (o) => { Object.assign(state, o); onChange(); };

async function check({ quiet = true } = {}) {
  if (['downloading', 'installing'].includes(state.status)) return state;
  set({ status: 'checking', error: null });
  try {
    found = await core.find({ current: app.getVersion(), feed: FEED, allow: ALLOW });
    set({ status: found ? 'available' : 'current', version: found ? found.manifest.version : null, notes: found ? found.notes : '', checkedAt: Date.now() });
    if (found && notified !== found.manifest.version) {
      notified = found.manifest.version;
      log(`update ${notified} available`);
      if (Notification.isSupported()) {
        const n = new Notification({ title: 'viewerteam update', body: `Version ${notified} is available. Click to update.` });
        n.on('click', () => install());
        n.show();
      }
      if (AUTO) install({ confirmed: true });
    }
  } catch (e) {
    // Offline or GitHub unreachable: try again at the next check, quietly.
    set({ status: found ? 'available' : 'error', error: quiet ? null : e.message, checkedAt: Date.now() });
    if (!quiet) log(`update check failed: ${e.message}`);
  }
  return state;
}

function run(cmd, args) {
  return new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true, timeout: 600000, maxBuffer: 1 << 20 }, (e) => (e ? reject(e) : resolve())));
}

async function install({ confirmed = false } = {}) {
  if (!found || ['downloading', 'installing'].includes(state.status)) return { ok: false, error: 'nothing to install' };
  if (!app.isPackaged && !process.env.LOCALDESK_UPDATE_FEED) return { ok: false, error: 'updates install only in the installed app' };
  if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
  const n = viewerCount();
  if (!confirmed && n > 0) {
    const r = await dialog.showMessageBox({
      type: 'question', buttons: ['Update now', 'Later'], defaultId: 0, cancelId: 1, title: 'viewerteam update',
      message: `Update to ${found.manifest.version}?`,
      detail: `${n} ${n === 1 ? 'person is' : 'people are'} connected to this PC. viewerteam restarts to update, so they'll be disconnected for about 20 seconds and reconnect by themselves.`,
    });
    if (r.response !== 0) return { ok: false, error: 'later' };
  }
  const { manifest, url } = found;
  const base = dir();
  fs.mkdirSync(base, { recursive: true });
  const zip = path.join(base, manifest.file);
  const stage = path.join(base, `stage-${manifest.version}`);
  try {
    set({ status: 'downloading', progress: 0, error: null });
    let last = 0;
    await core.download(url, zip, { sha256: manifest.sha256, size: manifest.size, allow: ALLOW, onProgress: (p) => { if (p - last > 0.02) { last = p; set({ progress: p }); } } });
    set({ status: 'installing', progress: 1 });
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    try { await run('tar', ['-xf', zip, '-C', stage]); } catch {
      await run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${stage.replace(/'/g, "''")}' -Force`]);
    }
    const exe = path.basename(process.execPath);
    if (!fs.existsSync(path.join(stage, exe))) throw new Error('the update is missing the app');
    fs.rmSync(zip, { force: true });
    // The script must run from a real file, not from inside the app package.
    const script = path.join(os.tmpdir(), `viewerteam-update-${manifest.version}.ps1`);
    fs.writeFileSync(script, fs.readFileSync(path.join(__dirname, 'update-swap.ps1')));
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script,
      '-AppDir', path.dirname(process.execPath), '-Stage', stage, '-Exe', exe,
      '-Marker', path.join(base, 'started.ok'), '-AppPid', String(process.pid), '-Log', path.join(base, 'update.log'),
      '-ExtraArgs', ['--hidden', ...process.argv.filter((a) => a.startsWith('--user-data-dir='))].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')];
    // Started through WMI so it lives outside the app's process tree (job objects and
    // consoles die with the app); a powershell without a console quits silently.
    const line = ['powershell.exe', ...args].map((a) => `"${a.replace(/"/g, '\\"')}"`).join(' ');
    const ps = `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${line.replace(/'/g, "''")}'; ProcessStartupInformation=$si}
exit $r.ReturnValue`;
    try { await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')]); } catch (e) {
      log(`update: WMI start failed (${e.message}), starting directly`);
      spawn('powershell.exe', args, { stdio: 'ignore', windowsHide: true }).unref();
    }
    log(`installing update ${manifest.version}`);
    setTimeout(() => app.exit(0), 300);
    return { ok: true };
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    log(`update failed: ${e.message}`);
    set({ status: 'error', error: e.message });
    return { ok: false, error: e.message };
  }
}

// After an update the new version says it started fine, so the old one isn't restored.
function confirmStarted() {
  const arg = process.argv.find((a) => a.startsWith('--update-marker='));
  if (!arg) return false;
  const marker = path.resolve(arg.slice('--update-marker='.length).replace(/^"|"$/g, ''));
  if (path.dirname(marker) !== path.resolve(dir()) || path.basename(marker) !== 'started.ok') return false;
  try { fs.writeFileSync(marker, app.getVersion()); } catch { return false; }
  log(`updated to ${app.getVersion()}`);
  if (Notification.isSupported()) new Notification({ title: 'viewerteam updated', body: `Now running version ${app.getVersion()}.`, silent: true }).show();
  return true;
}

function start({ changed, viewers }) {
  onChange = changed;
  viewerCount = viewers;
  confirmStarted();
  clearInterval(timer);
  setTimeout(() => check(), AUTO ? 1000 : 20000);
  timer = setInterval(() => check(), CHECK_EVERY);
}

module.exports = { start, check, install, state };
