// viewerteam main process: tray, dashboard, hosting and viewer windows.
const {
  app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, desktopCapturer,
  session, screen, clipboard, Notification, shell, powerMonitor, powerSaveBlocker,
} = require('electron');
const path = require('path');
const net = require('net');
const http = require('http');
const os = require('os');
const settings = require('./settings');
const tailscale = require('./tailscale');
const setup = require('./setup');
const { HostServer } = require('./host/server');
const { ViewerClient } = require('./viewer-client');
const boost = require('./host/boost');
const log = require('./log');
const updater = require('./update');

// Real interface IPs in WebRTC candidates, so peers can reach each other over
// Tailscale. src/ice.js strips every address except the session's own.
app.commandLine.appendSwitch('disable-features', 'UseEcoQoSForBackgroundProcess,WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion,MediaRouter,OptimizationHints,AutofillServerCommunication');
// The app's pages are all local: no DNS lookups, proxy discovery or background traffic.
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
for (const s of ['no-proxy-server', 'disable-background-networking', 'disable-component-update', 'disable-domain-reliability', 'no-pings', 'disable-background-timer-throttling', 'disable-renderer-backgrounding']) app.commandLine.appendSwitch(s);

// A tray service must outlive a stray error.
process.on('uncaughtException', (e) => console.error('uncaught', e));
process.on('unhandledRejection', (e) => console.error('unhandled', e));

app.on('session-created', lockSession);
function lockSession(ses) {
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(file|data|blob|devtools|chrome-devtools):/.test(d.url) }));
  ses.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'fullscreen' || (!!captureWin && !captureWin.isDestroyed() && wc === captureWin.webContents && (perm === 'display-capture' || perm === 'media'))));
  ses.setSpellCheckerEnabled(false); // it would download dictionaries
}
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
});
const DEV = !app.isPackaged; // test hooks don't exist in the installed app
// Show frames the moment they decode: no smoothing buffer here (Force) or in
// plain browsers watching this PC (ForceSend, sent along with the video).
app.commandLine.appendSwitch('force-fieldtrials', 'WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0/');
// Windows nobody is using are closed, which ends their process and frees its memory.
const IDLE_MS = (DEV && Number(process.env.LOCALDESK_IDLE_MS)) || 30000;
const KEEP_WARM = DEV && !!process.env.LOCALDESK_KEEP_WARM;

// Formerly LocalDesk: keep its data folder so settings and passwords survive the rename.
// A separate data folder (--user-data-dir) runs a second, independent copy, as the update test does.
const dataDir = (process.argv.find((a) => a.startsWith('--user-data-dir=')) || '').slice(16).replace(/^"|"$/g, '');
if (dataDir) app.setPath('userData', path.resolve(dataDir));
else if (!DEV) app.setPath('userData', path.join(app.getPath('appData'), 'LocalDesk'));
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const ASSETS = path.join(__dirname, '..', 'build');
const startHidden = process.argv.includes('--hidden');
let mainWin = null, captureWin = null, tray = null, host = null;
let quitting = false;
const viewerWins = new Map(); // ip -> BrowserWindow
const viewerConns = new Map(); // webContents id -> { ip, client, win }
const state = {
  hostStatus: 'starting',   // starting | off | waiting | listening | error
  hostError: null,
  stats: [],
  peers: [],                 // tailscale peers + whether viewerteam answers
  tailscale: null,
  setup: null,
  devices: { cameras: [], mics: [] }, // reported by the capture window
  sources: [],
};

// Everything that can be shared: screens, open windows, cameras and capture devices.
async function listSources() {
  const out = screen.getAllDisplays().map((d, i) => ({ id: `screen:${d.id}`, label: `Screen ${i + 1}${d.id === screen.getPrimaryDisplay().id ? ' (main)' : ''}` }));
  try {
    const wins = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
    for (const w of wins) if (w.name && !/viewerteam/i.test(w.name)) out.push({ id: w.id, label: `Window: ${w.name.slice(0, 80)}` });
  } catch { /* windows can't be listed right now */ }
  for (const c of state.devices.cameras) out.push({ id: `camera:${c}`, label: `Camera/device: ${c}` });
  state.sources = out.slice(0, 60);
  return state.sources;
}
const soundList = () => [{ id: 'off', label: 'No sound' }, { id: 'system', label: 'This PC’s sound' }, ...state.devices.mics.map((m) => ({ id: `mic:${m}`, label: `Input: ${m}` }))];
function chosenSource() {
  const s = settings.get();
  return s.source || `screen:${selectedDisplay().id}`;
}

// ---------------------------------------------------------------- windows

let mainIdle = null;
function createMainWindow(show) {
  mainWin = new BrowserWindow({
    width: 980, height: 700, minWidth: 760, minHeight: 520,
    show, backgroundColor: '#0a0a0b', title: 'viewerteam',
    icon: path.join(ASSETS, 'icon.png'),
    titleBarStyle: process.platform === 'win32' ? 'hidden' : 'default',
    titleBarOverlay: process.platform === 'win32' ? { color: '#0a0a0b', symbolColor: '#8b8b92', height: 36 } : undefined,
    webPreferences: { preload: path.join(__dirname, 'ui', 'preload.js'), contextIsolation: true, sandbox: true, spellcheck: false },
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.loadFile(path.join(__dirname, 'ui', 'index.html'));
  const win = mainWin;
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    clearTimeout(mainIdle);
    if (!KEEP_WARM) mainIdle = setTimeout(() => { if (!win.isDestroyed() && !win.isVisible()) win.destroy(); }, IDLE_MS);
  });
  win.on('closed', () => { if (mainWin === win) mainWin = null; });
  win.on('show', () => { clearTimeout(mainIdle); refreshAll().catch((e) => console.error('refresh', e)); });
}

function showMain() {
  if (!mainWin) createMainWindow(true);
  mainWin.show();
  mainWin.focus();
}

function selectedDisplay() {
  const src = settings.get().source;
  const id = src.startsWith('screen:') ? src.slice(7) : settings.get().displayId;
  return screen.getAllDisplays().find((d) => String(d.id) === String(id)) || screen.getPrimaryDisplay();
}

let captureIdle = null;
// The capture process exists only while someone is (or may soon be) watching.
function wantCapture() {
  clearTimeout(captureIdle);
  if (host.list().length) { if (!captureWin && !quitting) createCaptureWindow(); return; }
  if (KEEP_WARM) return;
  captureIdle = setTimeout(() => {
    if (host.list().length || !captureWin) return;
    const win = captureWin;
    captureWin = null;
    state.stats = [];
    if (!win.isDestroyed()) win.destroy();
  }, IDLE_MS);
}

function createCaptureWindow() {
  const ses = session.fromPartition('localdesk-capture');
  // Device names are needed to find the chosen camera or microphone.
  ses.setPermissionCheckHandler((wc, perm) => perm === 'media' && !!captureWin && !captureWin.isDestroyed() && wc === captureWin.webContents);
  // Only this hidden window may capture, and it always gets the chosen screen.
  ses.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      const display = selectedDisplay();
      const want = settings.get().source;
      let source = null;
      if (want.startsWith('window:')) {
        source = (await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })).find((s) => s.id.split(':')[1] === want.split(':')[1]); // the trailing number changes between listings
        if (source) host.input.setWindow(Number(want.split(':')[1]));
        else toCapture('notice', 'The shared window was closed, showing the screen instead.');
      }
      if (!source) {
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
        source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
        if (source) host.input.setDisplay(display);
      }
      if (!source) { callback(null); return; }
      const audio = settings.get().sound === 'system' && process.platform === 'win32' ? 'loopback' : undefined;
      callback(audio ? { video: source, audio } : { video: source });
    } catch (e) { console.warn('no screen source', e); try { callback(null); } catch { /* already answered */ } }
  });
  captureWin = new BrowserWindow({
    show: false, width: 320, height: 200,
    webPreferences: {
      session: ses, preload: path.join(__dirname, 'host', 'capture-preload.js'),
      contextIsolation: true, sandbox: true, backgroundThrottling: false,
    },
  });
  captureWin.loadFile(path.join(__dirname, 'host', 'capture.html'));
  const win = captureWin;
  // Viewers stay connected; they're re-joined as soon as the new window is ready.
  win.webContents.on('console-message', (e) => { if (e.level === 'warning' || e.level === 'error') log(`capture: ${e.message.slice(0, 200)}`); });
  win.webContents.on('render-process-gone', (_e, d) => {
    log(`capture process gone: ${d.reason}`);
    if (captureWin === win) captureWin = null;
    state.stats = [];
    if (!win.isDestroyed()) win.destroy();
    if (!quitting) setTimeout(wantCapture, 500);
  });
}

function toCapture(channel, data) {
  if (captureWin && !captureWin.isDestroyed()) captureWin.webContents.send(`capture:${channel}`, data);
}

function openViewer(ip, name) {
  const existing = viewerWins.get(ip);
  if (existing && !existing.isDestroyed()) {
    // Connecting again to a session that isn't working starts it over from scratch.
    const conn = [...viewerConns.values()].find((c) => c.win === existing);
    if (conn && !conn.live) { conn.client.close(1000); existing.webContents.reload(); }
    existing.show(); existing.focus();
    return;
  }
  if (!net.isIP(ip)) return;
  const win = new BrowserWindow({
    width: 1400, height: 860, backgroundColor: '#000', title: `${name || ip} · viewerteam`,
    icon: path.join(ASSETS, 'icon.png'), autoHideMenuBar: true, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'viewer-preload.js'), contextIsolation: true, sandbox: true,
      backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required', spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.setMenuBarVisibility(false);
  const wcId = win.webContents.id;
  const client = new ViewerClient({
    ip, port: settings.get().port,
    getPassword: () => settings.get().peerPasswords[ip] || '',
    savePassword: (pw) => { const p = settings.get().peerPasswords; if (p[ip] !== pw) settings.set('peerPasswords', { ...p, [ip]: pw }); },
    emit: (ev, d) => { if (!win.isDestroyed()) win.webContents.send('viewer:socket', ev, d); },
  });
  viewerConns.set(wcId, { ip, client, win, live: false });
  win.webContents.on('render-process-gone', () => { client.close(4004); if (!win.isDestroyed()) win.webContents.reload(); });
  win.on('closed', () => { client.close(1000); viewerConns.delete(wcId); viewerWins.delete(ip); });
  viewerWins.set(ip, win);
  win.loadFile(path.join(__dirname, 'viewer', 'viewer.html'));
}

// ------------------------------------------------------------------- tray

function trayIcon(active) {
  const img = nativeImage.createFromPath(path.join(ASSETS, active ? 'tray-active.png' : 'tray.png'));
  return img.isEmpty() ? nativeImage.createEmpty() : img;
}

function updateTray() {
  if (!tray) return;
  const s = settings.get();
  const viewers = host ? host.list() : [];
  tray.setImage(trayIcon(viewers.length > 0));
  tray.setToolTip(viewers.length
    ? `viewerteam: controlled by ${viewers.map((v) => v.name).join(', ')}`
    : `viewerteam: ${state.hostStatus === 'listening' ? 'ready' : state.hostStatus}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open viewerteam', click: showMain },
    ...(updater.state.status === 'available' ? [{ label: `Update to ${updater.state.version}…`, click: () => updater.install() }] : []),
    { type: 'separator' },
    ...state.peers.filter((p) => p.localdesk).map((p) => ({ label: `Connect to ${p.name}`, click: () => openViewer(p.ip, p.name) })),
    { type: 'separator' },
    { label: 'Allow remote control', type: 'checkbox', checked: s.hosting, click: (i) => setSetting('hosting', i.checked) },
    { label: 'Disconnect everyone', enabled: viewers.length > 0, click: () => host.disconnectAll() },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ---------------------------------------------------------------- hosting

let reconcileBusy = false, misses = 0, checkedAt = 0;
const hasAddr = (ip) => Object.values(os.networkInterfaces()).flat().some((i) => i.address === ip);
async function reconcileHost(timer) {
  if (reconcileBusy) return;
  // Asking Tailscale starts a process, which is slow on a small PC. While our
  // address is still there, once in a while is enough.
  if (timer === true && host.listening && state.hostStatus === 'listening' && Date.now() - checkedAt < 30000 && (host.bound.addr === '0.0.0.0' || hasAddr(host.bound.addr))) return;
  checkedAt = Date.now();
  reconcileBusy = true;
  try {
    const s = settings.get();
    if (!s.hosting) {
      misses = 0;
      if (host.listening) await host.stop();
      state.hostStatus = 'off';
      return;
    }
    const ts = await tailscale.status();
    if (ts.ok || !state.tailscale) state.tailscale = ts;
    const addr = (DEV && process.env.LOCALDESK_BIND) || (s.lanAccess ? '0.0.0.0' : ts.self && ts.running ? ts.self.ip : null);
    if (!addr) {
      // One slow answer from Tailscale must not cut off a live session.
      if (host.listening && (!ts.ok || ++misses < 6)) { if (ts.ok) checkedAt = 0; return; }
      if (host.listening) log('host stopped: Tailscale is not running');
      if (host.listening) await host.stop(1012, 'waiting for tailscale');
      state.hostStatus = 'waiting';
      return;
    }
    misses = 0;
    try {
      await host.start(addr);
      state.hostStatus = 'listening';
      state.hostError = null;
    } catch (e) {
      state.hostStatus = 'error';
      state.hostError = e.code === 'EADDRINUSE' ? `Port ${s.port} is already in use` : e.message;
    }
  } catch (e) {
    console.error('reconcile', e);
  } finally {
    reconcileBusy = false;
    pushState();
  }
}

// Keep the PC and its screen awake while someone is connected.
let blocker = null;
function keepAwake() {
  const on = host.list().length > 0;
  if (on && blocker === null) blocker = powerSaveBlocker.start('prevent-display-sleep');
  else if (!on && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
}

let displayTimer = null;
function displayChanged() {
  clearTimeout(displayTimer);
  displayTimer = setTimeout(() => { if (!settings.get().source.startsWith('window:')) host.input.setDisplay(selectedDisplay()); toCapture('restart-source'); pushState(); }, 700);
}

function probe(ip, port) {
  return new Promise((resolve) => {
    const req = http.get({ host: ip, port, path: '/api/info', timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; if (body.length > 4096) req.destroy(); });
      res.on('end', () => { try { resolve(JSON.parse(body).app === 'localdesk'); } catch { resolve(false); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

// A busy PC may miss a check; only call it gone after three in a row.
const probeMisses = new Map();
async function answers(ip, port) {
  if (await probe(ip, port)) { probeMisses.set(ip, 0); return true; }
  const n = (probeMisses.get(ip) ?? 3) + 1;
  probeMisses.set(ip, n);
  return n < 3;
}

async function refreshPeers() {
  const ts = await tailscale.status(true);
  if (!ts.ok && state.tailscale) return; // no answer: keep the list we have
  state.tailscale = ts;
  const port = settings.get().port;
  state.peers = await Promise.all(ts.peers.map(async (p) => ({
    ...p, localdesk: p.online ? await answers(p.ip, port) : false,
  })));
  pushState();
}

async function refreshAll() {
  await listSources();
  state.setup = await setup.check();
  await reconcileHost();
  await refreshPeers();
}

// ------------------------------------------------------------------ state

function publicState() {
  const s = settings.get();
  const ts = state.tailscale;
  return {
    version: app.getVersion(),
    platform: process.platform,
    update: { ...updater.state },
    elevated: require('./host/admin').isElevated(),
    machine: os.hostname(),
    settings: { ...s, peerPasswords: undefined },
    host: {
      status: state.hostStatus,
      error: state.hostError,
      addr: host && host.bound ? host.bound.addr : null,
      url: ts && ts.self ? `http://${ts.self.name}:${s.port}` : null,
      viewers: host ? host.list() : [],
      stats: state.stats,
    },
    tailscale: ts ? { installed: ts.installed, running: ts.running, self: ts.self, state: ts.backendState } : null,
    peers: state.peers,
    setup: state.setup,
    sources: state.sources,
    sounds: soundList(),
    displays: screen.getAllDisplays().map((d, i) => ({
      id: String(d.id), label: `Display ${i + 1}${d.id === screen.getPrimaryDisplay().id ? ' (primary)' : ''}`,
      size: `${Math.round(d.size.width * d.scaleFactor)}×${Math.round(d.size.height * d.scaleFactor)}`,
    })),
  };
}

let pushTimer = null;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('ui:state', publicState());
    updateTray();
  }, 30);
}

async function setSetting(key, value) {
  settings.set(key, value);
  if (key === 'hosting' || key === 'lanAccess' || key === 'port') await reconcileHost();
  if (key === 'hosting' && !value) host.disconnectAll();
  if (key === 'trustTailnet' && !value) host.disconnectBy('tailnet');
  if (key === 'displayId' || key === 'source' || key === 'sound') displayChanged();
  pushState();
}

// -------------------------------------------------------------------- IPC

function wireIpc() {
  // Every message is checked against the window it's allowed to come from.
  const is = (win, e) => !!win && !win.isDestroyed() && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
  const from = (get, reg) => (ch, fn) => ipcMain[reg](ch, (e, ...a) => { if (is(get(), e)) return fn(...a); if (reg === 'handle') throw new Error('denied'); return undefined; });
  const capOn = from(() => captureWin, 'on'), capDo = from(() => captureWin, 'handle'), ui = from(() => mainWin, 'handle');
  const viewer = (e) => { const c = viewerConns.get(e.sender.id); return c && is(c.win, e) ? c : null; };

  capDo('capture:config', () => {
    const { source, sound } = settings.get();
    const camera = source.startsWith('camera:') ? source.slice(7) : null;
    if (camera) host.input.setOff();
    return { hz: selectedDisplay().displayFrequency, camera, sound, mic: sound.startsWith('mic:') ? sound.slice(4) : null };
  });
  capOn('capture:devices', (d) => { if (d && Array.isArray(d.cameras) && Array.isArray(d.mics)) { state.devices = { cameras: d.cameras.slice(0, 30).map(String), mics: d.mics.slice(0, 30).map(String) }; listSources().then(pushState); } });
  capOn('capture:signal', ({ id, msg }) => host.sendTo(id, msg));
  capOn('capture:input', ({ id, msg }) => host.applyInput(id, msg));
  capOn('capture:stats', (s) => { state.stats = s; if (mainWin && mainWin.isVisible()) pushState(); });
  capOn('capture:reset-gpu', () => { for (const m of app.getAppMetrics()) if (m.type === 'GPU') { try { process.kill(m.pid); } catch { /* already gone */ } } });
  capOn('capture:ready', () => { for (const v of host.list()) toCapture('join', { id: v.id, quality: v.quality, v2: v.v2, hz: v.hz }); });

  ui('ui:state', () => publicState());
  ui('ui:set', (key, value) => (['password', 'peerPasswords', 'autostartAsked'].includes(key) ? undefined : setSetting(key, value)));
  ui('ui:connect', (ip, name) => openViewer(String(ip), name));
  ui('ui:disconnect', (id) => (id ? host.disconnect(id) : host.disconnectAll()));
  ui('ui:refresh', () => refreshAll());
  ui('ui:sources', () => listSources());
  ui('ui:update-check', () => updater.check({ quiet: false }));
  ui('ui:update-install', () => updater.install());
  ui('ui:copy', (text) => clipboard.writeText(String(text)));
  ui('ui:open', (url) => { if (/^https:\/\/tailscale\.com\//.test(url)) shell.openExternal(url); });
  ui('ui:new-password', () => {
    settings.set('password', settings.newPassword());
    host.disconnectBy('password'); // the old password stops working right away
    pushState();
    return settings.get().password;
  });
  ui('ui:setup', async (step, opts) => {
    const r = await setup.apply(step, opts);
    state.setup = await setup.check();
    pushState();
    return r;
  });

  // Viewer windows
  ipcMain.on('viewer:info', (e) => { e.returnValue = viewerConns.has(e.sender.id) ? { name: os.hostname(), quality: settings.get().quality, hz: screen.getDisplayMatching(viewerConns.get(e.sender.id).win.getBounds()).displayFrequency } : null; });
  ipcMain.handle('viewer:clip-read', (e) => (viewer(e) && settings.get().clipboardSync ? clipboard.readText() : ''));
  ipcMain.on('viewer:clip-write', (e, t) => { if (viewer(e) && settings.get().clipboardSync) clipboard.writeText(String(t).slice(0, 500000)); });
  ipcMain.on('viewer:open', (e) => viewer(e)?.client.open());
  ipcMain.on('viewer:send', (e, msg) => viewer(e)?.client.send(msg));
  ipcMain.on('viewer:close-socket', (e, code) => viewer(e)?.client.close(code));
  ipcMain.on('viewer:close', (e) => viewer(e)?.win.close());
  ipcMain.on('viewer:reload', (e) => { const c = viewer(e); if (c) { c.client.close(1000); c.live = false; c.win.webContents.reload(); } });
  ipcMain.on('viewer:live', (e, on) => { const c = viewer(e); if (c) c.live = !!on; });
}

// -------------------------------------------------------------------- app

app.on('child-process-gone', (_e, d) => {
  log(`${d.type} process gone: ${d.reason}`);
  if (d.type === 'GPU' && !quitting) setTimeout(() => { if (captureWin && !captureWin.isDestroyed()) captureWin.webContents.forcefullyCrashRenderer(); }, 1500);
});
app.on('second-instance', showMain);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', (e) => e.preventDefault()); // keep running in the tray

app.whenReady().then(async () => {
  settings.load();
  lockSession(session.defaultSession);
  host = new HostServer({ settings: settings.get, version: app.getVersion() });
  host.on('change', () => { keepAwake(); wantCapture(); boost(host.list().length > 0); pushState(); });
  host.on('join', (v) => {
    log(`viewer ${v.id} joined`);
    toCapture('join', { id: v.id, quality: v.quality, v2: v.v2, hz: v.hz });
    if (Notification.isSupported()) new Notification({ title: 'viewerteam', body: `${v.name} is now controlling this PC`, silent: true }).show();
  });
  host.on('drop', (id, code) => log(`viewer ${id} link lost (${code})`));
  host.on('resume', (id) => log(`viewer ${id} resumed`));
  host.on('leave', (v) => { log(`viewer ${v.id} left`); toCapture('leave', v); state.stats = state.stats.filter((s) => s.id !== v.id); });
  host.on('signal', (d) => { toCapture('signal', d); });
  // A viewer may pick what is shared and which sound goes with it.
  host.on('sources-get', async (id) => { await listSources(); host.sendTo(id, { t: 'sources', sources: state.sources, sounds: soundList(), source: chosenSource(), sound: settings.get().sound }); });
  host.on('source-set', async (id, m) => {
    await listSources();
    if (typeof m.source === 'string' && state.sources.some((x) => x.id === m.source)) await setSetting('source', m.source);
    if (typeof m.sound === 'string' && soundList().some((x) => x.id === m.sound)) await setSetting('sound', m.sound);
    for (const v of host.list()) host.sendTo(v.id, { t: 'sources', sources: state.sources, sounds: soundList(), source: chosenSource(), sound: settings.get().sound });
  });

  wireIpc();
  tray = new Tray(trayIcon(false));
  tray.on('click', showMain);
  if (KEEP_WARM) createCaptureWindow();
  if (KEEP_WARM || !startHidden) createMainWindow(!startHidden);

  // First run on Windows: start with Windows by default.
  if (!DEV && setup.isWin && !settings.get().autostartAsked && !(await setup.hasTask())) {
    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    settings.get().autostartAsked = true;
    settings.save();
  }

  await refreshAll();
  updater.start({ changed: pushState, viewers: () => host.list().length });
  setInterval(() => reconcileHost(true), 5000);   // picks up Tailscale coming online after boot
  setInterval(() => { if (mainWin && mainWin.isVisible()) refreshPeers().catch(() => {}); }, 10000);
  powerMonitor.on('resume', () => { reconcileHost(); displayChanged(); });
  powerMonitor.on('unlock-screen', displayChanged);
  powerMonitor.on('lock-screen', () => { log('screen locked'); for (const v of host.list()) host.sendTo(v.id, { t: 'notice', text: 'The other PC locked its screen. Unlock it there to regain control.' }); });
  powerMonitor.on('suspend', () => log('PC going to sleep'));
  screen.on('display-added', pushState);
  screen.on('display-removed', displayChanged);
  screen.on('display-metrics-changed', (_e, _d, what) => { if (what.some((w) => w !== 'workArea')) displayChanged(); });

  if (DEV && process.env.LOCALDESK_SELFTEST) require('../test/selftest')({ host, openViewer, viewerWins, mainWin, state, settings });
});
