// LocalDesk main process: tray, dashboard, hosting and viewer windows.
const {
  app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, desktopCapturer,
  session, screen, clipboard, Notification, shell,
} = require('electron');
const path = require('path');
const http = require('http');
const os = require('os');
const settings = require('./settings');
const tailscale = require('./tailscale');
const setup = require('./setup');
const { HostServer } = require('./host/server');

// Real interface IPs in WebRTC candidates, so peers can reach each other over Tailscale.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const ASSETS = path.join(__dirname, '..', 'build');
const startHidden = process.argv.includes('--hidden');
let mainWin = null, captureWin = null, tray = null, host = null;
let quitting = false;
const viewerWins = new Map(); // ip -> BrowserWindow
const state = {
  hostStatus: 'starting',   // starting | off | waiting | listening | error
  hostError: null,
  stats: [],
  peers: [],                 // tailscale peers + whether LocalDesk answers
  tailscale: null,
  setup: null,
};

// ---------------------------------------------------------------- windows

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 980, height: 700, minWidth: 760, minHeight: 520,
    show: !startHidden, backgroundColor: '#0a0a0b', title: 'LocalDesk',
    icon: path.join(ASSETS, 'icon.png'),
    titleBarStyle: process.platform === 'win32' ? 'hidden' : 'default',
    titleBarOverlay: process.platform === 'win32' ? { color: '#0a0a0b', symbolColor: '#8b8b92', height: 36 } : undefined,
    webPreferences: { preload: path.join(__dirname, 'ui', 'preload.js'), contextIsolation: true, sandbox: true },
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.loadFile(path.join(__dirname, 'ui', 'index.html'));
  mainWin.on('close', (e) => { if (!quitting) { e.preventDefault(); mainWin.hide(); } });
  mainWin.on('show', () => refreshAll());
}

function showMain() {
  if (!mainWin) createMainWindow();
  mainWin.show();
  mainWin.focus();
}

function selectedDisplay() {
  const id = settings.get().displayId;
  return screen.getAllDisplays().find((d) => String(d.id) === String(id)) || screen.getPrimaryDisplay();
}

function createCaptureWindow() {
  const ses = session.fromPartition('localdesk-capture');
  // Only this hidden window may capture, and it always gets the chosen screen.
  ses.setDisplayMediaRequestHandler(async (_req, callback) => {
    const display = selectedDisplay();
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    host.input.setDisplay(display);
    const audio = settings.get().audio && process.platform === 'win32' ? 'loopback' : undefined;
    callback(audio ? { video: source, audio } : { video: source });
  });
  captureWin = new BrowserWindow({
    show: false, width: 320, height: 200,
    webPreferences: {
      session: ses, preload: path.join(__dirname, 'host', 'capture-preload.js'),
      contextIsolation: true, sandbox: true, backgroundThrottling: false,
    },
  });
  captureWin.loadFile(path.join(__dirname, 'host', 'capture.html'));
  captureWin.webContents.on('render-process-gone', () => {
    captureWin = null;
    host && host.disconnectAll();
    setTimeout(createCaptureWindow, 1000);
  });
}

function openViewer(ip, name) {
  const existing = viewerWins.get(ip);
  if (existing && !existing.isDestroyed()) { existing.show(); existing.focus(); return; }
  const port = settings.get().port;
  const pw = settings.get().peerPasswords[ip] || '';
  const win = new BrowserWindow({
    width: 1400, height: 860, backgroundColor: '#000', title: `${name || ip} · LocalDesk`,
    icon: path.join(ASSETS, 'icon.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'viewer-preload.js'), contextIsolation: true, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  const origin = `http://${ip}:${port}`;
  win.loadURL(`${origin}/#pw=${encodeURIComponent(pw)}`);
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    if (code === -3) return; // aborted
    win.loadURL(`data:text/html,${encodeURIComponent(`<body style="background:#0a0a0b;color:#e8e8ea;font:14px Segoe UI,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div><b>Can't reach ${name || ip}</b><p style="color:#8b8b92">${desc}. Is LocalDesk running there with remote control on?</p></div></body>`)}`);
  });
  win.on('closed', () => viewerWins.delete(ip));
  viewerWins.set(ip, win);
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
    ? `LocalDesk: controlled by ${viewers.map((v) => v.name).join(', ')}`
    : `LocalDesk: ${state.hostStatus === 'listening' ? 'ready' : state.hostStatus}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open LocalDesk', click: showMain },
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

let reconcileBusy = false;
async function reconcileHost() {
  if (reconcileBusy) return;
  reconcileBusy = true;
  try {
    const s = settings.get();
    if (!s.hosting) {
      await host.stop();
      state.hostStatus = 'off';
      return;
    }
    const ts = await tailscale.status();
    state.tailscale = ts;
    const addr = process.env.LOCALDESK_BIND || (s.lanAccess ? '0.0.0.0' : ts.self && ts.running ? ts.self.ip : null);
    if (!addr) {
      await host.stop();
      state.hostStatus = 'waiting';
      return;
    }
    try {
      await host.start(addr);
      state.hostStatus = 'listening';
      state.hostError = null;
    } catch (e) {
      state.hostStatus = 'error';
      state.hostError = e.code === 'EADDRINUSE' ? `Port ${s.port} is already in use` : e.message;
    }
  } finally {
    reconcileBusy = false;
    pushState();
  }
}

function probe(ip, port) {
  return new Promise((resolve) => {
    const req = http.get({ host: ip, port, path: '/api/info', timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve(JSON.parse(body).app === 'localdesk'); } catch { resolve(false); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function refreshPeers() {
  const ts = await tailscale.status(true);
  state.tailscale = ts;
  const port = settings.get().port;
  state.peers = await Promise.all(ts.peers.map(async (p) => ({
    ...p, localdesk: p.online ? await probe(p.ip, port) : false,
  })));
  pushState();
}

async function refreshAll() {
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
  if ((key === 'displayId' || key === 'audio') && captureWin) {
    host.input.setDisplay(selectedDisplay());
    captureWin.webContents.send('capture:restart-source');
  }
  pushState();
}

// -------------------------------------------------------------------- IPC

function wireIpc() {
  ipcMain.handle('capture:config', () => ({ audio: settings.get().audio }));
  ipcMain.on('capture:signal', (_e, { id, msg }) => host.sendTo(id, msg));
  ipcMain.on('capture:stats', (_e, s) => { state.stats = s; pushState(); });
  ipcMain.on('capture:ready', () => {});

  ipcMain.handle('ui:state', () => publicState());
  ipcMain.handle('ui:set', (_e, key, value) => setSetting(key, value));
  ipcMain.handle('ui:connect', (_e, ip, name) => openViewer(ip, name));
  ipcMain.handle('ui:disconnect', (_e, id) => (id ? host.disconnect(id) : host.disconnectAll()));
  ipcMain.handle('ui:refresh', () => refreshAll());
  ipcMain.handle('ui:copy', (_e, text) => clipboard.writeText(String(text)));
  ipcMain.handle('ui:open', (_e, url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); });
  ipcMain.handle('ui:new-password', () => {
    const pw = require('crypto').randomBytes(6).toString('base64url');
    settings.set('password', pw);
    pushState();
    return pw;
  });
  ipcMain.handle('ui:setup', async (_e, step, opts) => {
    const r = await setup.apply(step, opts);
    state.setup = await setup.check();
    pushState();
    return r;
  });

  // Viewer windows
  ipcMain.on('viewer:name', (e) => { e.returnValue = os.hostname(); });
  ipcMain.handle('viewer:clip-read', () => clipboard.readText());
  ipcMain.on('viewer:clip-write', (_e, t) => clipboard.writeText(String(t)));
  ipcMain.on('viewer:save-password', (_e, ip, pw) => {
    const s = settings.get();
    settings.set('peerPasswords', { ...s.peerPasswords, [ip]: String(pw) });
  });
  ipcMain.on('viewer:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close());
}

// -------------------------------------------------------------------- app

app.on('second-instance', showMain);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', (e) => e.preventDefault()); // keep running in the tray

app.whenReady().then(async () => {
  settings.load();
  host = new HostServer({ settings: settings.get, version: app.getVersion() });
  host.on('change', pushState);
  host.on('join', (v) => {
    if (captureWin) captureWin.webContents.send('capture:join', { id: v.id, quality: v.quality });
    if (Notification.isSupported()) new Notification({ title: 'LocalDesk', body: `${v.name} is now controlling this PC`, silent: true }).show();
  });
  host.on('leave', (v) => { if (captureWin) captureWin.webContents.send('capture:leave', v); state.stats = state.stats.filter((s) => s.id !== v.id); });
  host.on('signal', (d) => { if (captureWin) captureWin.webContents.send('capture:signal', d); });

  wireIpc();
  tray = new Tray(trayIcon(false));
  tray.on('click', showMain);
  createCaptureWindow();
  createMainWindow();

  // First run on Windows: start with Windows by default.
  if (setup.isWin && !settings.get().autostartAsked) {
    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    settings.get().autostartAsked = true;
    settings.save();
  }

  await refreshAll();
  setInterval(reconcileHost, 5000);   // picks up Tailscale coming online after boot
  setInterval(() => { if (mainWin && mainWin.isVisible()) refreshPeers(); }, 10000);
  screen.on('display-added', pushState);
  screen.on('display-removed', pushState);

  if (process.env.LOCALDESK_SELFTEST) require('../test/selftest')({ host, openViewer, viewerWins, mainWin, state, settings });
});
