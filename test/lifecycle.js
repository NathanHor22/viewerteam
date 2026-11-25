// Idle windows are freed and come back: electron test/lifecycle.js
// Isolated: throwaway settings, 127.0.0.1 only, no real input, never contacts other PCs.
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os');
const WebSocket = require('ws');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-lc-'));
app.setPath('userData', ud);
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ port: 18767, password: 'lifecycle-pw', autostartAsked: true, trustTailnet: false }));
Object.assign(process.env, { LOCALDESK_BIND: '127.0.0.1', LOCALDESK_DRY_INPUT: '1', LOCALDESK_IDLE_MS: '1500' });
process.argv.push('--hidden');
require('../src/tailscale').status = async () => ({ ok: true, installed: false, running: false, self: null, peers: [] });
require('../src/main.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (s) => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL().includes(s));
const mb = () => Math.round(app.getAppMetrics().reduce((n, m) => n + m.memory.privateBytes, 0) / 1024);
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(ok ? 'PASS ' : 'FAIL ', name, extra); };
const join = () => new Promise((res) => {
  const t = Date.now(), ws = new WebSocket('ws://127.0.0.1:18767/ws');
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', v: 2, password: 'lifecycle-pw' })));
  ws.on('message', (d) => { if (JSON.parse(d).t === 'offer') res({ ws, ms: Date.now() - t }); });
  ws.on('error', () => res({}));
  setTimeout(() => res({}), 8000);
});
app.whenReady().then(async () => {
  try {
    await wait(5000);
    check('starts in tray with no windows', BrowserWindow.getAllWindows().length === 0, mb() + ' MB');
    for (let i = 0; i < 3; i++) {
      const j = await join();
      check('viewer gets a stream', !!j.ws, j.ms + ' ms');
      check('capture process running', has('capture.html'), mb() + ' MB');
      if (j.ws) j.ws.close(1000);
      await wait(500);
      if (i === 0) { const k = await join(); check('quick return reuses it', !!k.ws, k.ms + ' ms'); if (k.ws) k.ws.close(1000); }
      await wait(3000);
      check('capture process freed', !has('capture.html'), mb() + ' MB');
    }
    for (let i = 0; i < 2; i++) {
      app.emit('second-instance'); await wait(1500);
      const w = BrowserWindow.getAllWindows()[0];
      check('dashboard opens and works', !!w && !!(await w.webContents.executeJavaScript('S && S.version')), mb() + ' MB');
      w.close(); await wait(2500);
      check('dashboard freed', BrowserWindow.getAllWindows().length === 0, mb() + ' MB');
    }
  } catch (e) { failed++; console.log('FAIL ', e.stack); }
  console.log(failed ? 'RESULT ' + failed + ' failed' : 'RESULT all passed');
  app.exit(failed ? 1 : 0);
});
