// Dev-only: connects a viewer to this machine over loopback and reports
// whether video and input flow. Run: LOCALDESK_SELFTEST=1 LOCALDESK_BIND=127.0.0.1 electron .
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

module.exports = async ({ host, openViewer, viewerWins, mainWin, state, settings }) => {
  const out = path.join(__dirname, 'out');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  settings.set('peerPasswords', { '127.0.0.1': settings.get().password });
  await wait(1500);
  openViewer('127.0.0.1', 'loopback');
  await wait(9000);
  const win = viewerWins.get('127.0.0.1');
  const before = host.input.events;
  const viewer = await win.webContents.executeJavaScript(`(async () => {
    const v = document.getElementById('v');
    const r = v.getBoundingClientRect();
    for (let i = 0; i < 5; i++) v.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + 50 + i * 20, clientY: r.top + 60, bubbles: true }));
    v.dispatchEvent(new MouseEvent('mousedown', { clientX: r.left + 100, clientY: r.top + 60, button: 0, bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: r.left + 100, clientY: r.top + 60, button: 0, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', key: 'a', bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyA', key: 'a', bubbles: true }));
    await new Promise((r) => setTimeout(r, 600));
    return { videoWidth: v.videoWidth, videoHeight: v.videoHeight, stats: document.getElementById('stats').textContent,
      status: document.getElementById('status').classList.contains('hidden') ? 'connected' : document.getElementById('statusText').textContent };
  })()`);
  await wait(2500);
  const result = { viewer, inputEvents: host.input.events - before, viewers: host.list(), hostStats: state.stats, hostStatus: state.hostStatus };
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(out, 'viewer.png'), (await win.webContents.capturePage()).toPNG());
  mainWin.show();
  await wait(1200);
  fs.writeFileSync(path.join(out, 'dashboard.png'), (await mainWin.webContents.capturePage()).toPNG());
  console.log('SELFTEST', JSON.stringify(result));
  app.exit(0);
};
