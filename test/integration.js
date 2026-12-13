// Security + recovery checks: electron test/integration.js
// Isolated: throwaway settings, 127.0.0.1 only, no real mouse or keyboard input.
const { app, BrowserWindow, clipboard } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), tcp = require('net');
const WebSocket = require('ws');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-it-'));
const PORT = 18766, NETLOG = path.join(ud, 'net.json');
app.setPath('userData', ud);
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ port: PORT, quality: 'smooth', password: 'integration-pw', peerPasswords: { '127.0.0.1': 'integration-pw' }, autostartAsked: true, trustTailnet: false }));
process.env.LOCALDESK_BIND = '127.0.0.1'; process.env.LOCALDESK_DRY_INPUT = '1'; process.env.LOCALDESK_KEEP_WARM = '1';
process.argv.push('--hidden');
app.commandLine.appendSwitch('allow-loopback-in-peer-connection');
app.commandLine.appendSwitch('log-net-log', NETLOG);
app.commandLine.appendSwitch('use-fake-device-for-media-stream'); // fake camera + microphone, never the real ones
clipboard.readText = () => 'test-clip'; clipboard.writeText = () => {}; // never touch the real clipboard

const tailscale = require('../src/tailscale');
tailscale.status = async () => ({ ok: true, installed: false, running: false, self: null, peers: [] }); // never contacts other PCs
const { HostServer } = require('../src/host/server');
let host;
const start = HostServer.prototype.start;
HostServer.prototype.start = function (...a) { host = this; return start.apply(this, a); };
const seenSignals = [];
const sendTo = HostServer.prototype.sendTo;
require('../src/main.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); };
const get = (opt) => new Promise((res) => { const r = http.request({ host: '127.0.0.1', port: PORT, ...opt }, (x) => { let b = ''; x.on('data', (d) => { b += d; }); x.on('end', () => res({ status: x.statusCode, headers: x.headers, body: b })); }); r.on('error', () => res({ status: 0 })); r.end(); });
const raw = (text) => new Promise((res) => { const s = tcp.connect(PORT, '127.0.0.1', () => s.write(text)); s.on('data', () => {}); s.on('error', () => {}); s.on('close', res); setTimeout(() => { s.destroy(); res(); }, 400); });
const dial = (opt = {}, first) => new Promise((res) => {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, opt);
  ws.msgs = [];
  ws.on('open', () => { if (first) ws.send(JSON.stringify(first)); });
  ws.on('message', (d) => { const m = JSON.parse(d); ws.msgs.push(m); if (m.t === 'welcome') res({ ok: true, ws }); });
  ws.on('unexpected-response', (_q, r) => res({ status: r.statusCode }));
  ws.on('error', () => res({ status: -1 }));
  ws.on('close', (code) => res({ code }));
});
const win = (s) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes(s));
const frames = () => win('/viewer/viewer.html').webContents.executeJavaScript(`document.getElementById('v').getVideoPlaybackQuality().totalVideoFrames`);
// Time until the picture moves again AND the host accepts input from a live socket.
async function recovers(limit) {
  const t = Date.now();
  while (Date.now() - t < limit) {
    await wait(100);
    try {
      const w = win('/viewer/viewer.html').webContents;
      const ok = await w.executeJavaScript(`document.getElementById('dot').classList.contains('on') && document.getElementById('status').classList.contains('hidden')`);
      const a = await frames(); await wait(150);
      if (ok && await frames() > a && [...host.viewers.values()].some((v) => v.ws.readyState === 1 && !v.grace)) return Date.now() - t;
    } catch { /* reloading */ }
  }
  return 0;
}

async function sourcesTest() {
  const ui = win('/ui/index.html').webContents, vw = () => win('/viewer/viewer.html').webContents;
  const tracks = () => vw().executeJavaScript("(()=>{const s=document.getElementById('v').srcObject;return s?{a:s.getAudioTracks().length,v:s.getVideoTracks().length,w:document.getElementById('v').videoWidth}:null})()");
  const inner = await vw().executeJavaScript("(()=>{const r=document.getElementById('v').getBoundingClientRect(),b=document.getElementById('bar').getBoundingClientRect();return {vb:r.bottom,bt:b.top,task:!!document.getElementById('btnTask'),win:!!document.getElementById('btnWin')}})()");
  check('bar sits below the picture, only the Windows key on it', inner.vb <= inner.bt + 0.5 && !inner.task && inner.win, JSON.stringify(inner));
  let st = null;
  for (let i = 0; i < 20 && !(st && st.settings && (st.sounds || []).length > 2); i++) { await wait(500); st = await ui.executeJavaScript('ld.state()'); }
  const cam = (st.sources || []).find((x) => x.id.startsWith('camera:')), mic = (st.sounds || []).find((x) => x.id.startsWith('mic:'));
  check('cameras and sound inputs are listed', !!cam && !!mic, `${cam && cam.label} | ${mic && mic.label}`);
  if (!cam || !mic) return;
  await ui.executeJavaScript(`ld.set('source', ${JSON.stringify(cam.id)})`);
  await ui.executeJavaScript(`ld.set('sound', ${JSON.stringify(mic.id)})`);
  await wait(2500);
  let t, ms = 0;
  for (let i = 0; i < 30 && !(ms && t && t.a === 1 && t.w > 0 && host.input.off); i++) { ms = await recovers(3000); t = await tracks(); }
  check('camera + sound input streams', !!ms && t && t.a === 1 && t.v === 1 && host.input.off, JSON.stringify(t));
  const dw = new BrowserWindow({ width: 500, height: 300, title: 'Demo board', show: true, webPreferences: { backgroundThrottling: false } });
  await dw.loadURL('data:text/html,<title>Demo board</title><body style="background:#0a6">demo');
  await wait(800);
  await ui.executeJavaScript('ld.sources()');
  st = await ui.executeJavaScript('ld.state()');
  const w = (st.sources || []).find((x) => /Demo board/.test(x.label));
  check('open windows are listed', !!w, w && w.label);
  if (w) {
    await ui.executeJavaScript(`ld.set('source', ${JSON.stringify(w.id)})`);
    await ui.executeJavaScript("ld.set('sound', 'off')");
    await wait(2500);
    for (let i = 0; i < 40 && host.input.window !== Number(w.id.split(':')[1]); i++) await wait(250);
    await wait(1000);
    let r = 0, t2;
    for (let i = 0; i < 30 && !(r && t2 && t2.a === 0 && t2.w > 0 && t2.w < 1000); i++) { r = await recovers(3000); t2 = await tracks(); }
    check('one window, no sound', !!r && t2 && t2.a === 0 && t2.w > 0 && t2.w < 1000, JSON.stringify(t2));
    check('input aimed at that window', host.input.window === Number(w.id.split(':')[1]));
  }
  dw.destroy();
  await ui.executeJavaScript("ld.set('source', '')"); await ui.executeJavaScript("ld.set('sound', 'system')");
  await wait(2500); await recovers(20000);
}

app.whenReady().then(async () => {
  try {
    for (let i = 0; i < 100 && !(host && host.listening); i++) await wait(100);
    await wait(1500);
    const orig = host.sendTo;
    host.sendTo = function (id, msg) { const v = this.viewers.get(id); if (v && !v.tapped) { v.tapped = true; const s = v.ws.send.bind(v.ws); v.ws.send = (d, ...r) => { seenSignals.push(String(d)); return s(d, ...r); }; } return orig.call(this, id, msg); };

    console.log('--- security');
    check('other website cannot open the socket', (await dial({ origin: 'http://evil.example' })).status === 403);
    check('opaque origin refused', (await dial({ origin: 'null' })).status === 403);
    check('DNS rebinding refused (socket)', (await dial({ headers: { host: `evil.example:${PORT}` }, origin: `http://evil.example:${PORT}` })).status === 403);
    check('DNS rebinding refused (page)', (await get({ path: '/', headers: { host: 'evil.example' } })).status === 403);
    check('website cannot fingerprint /api/info', (await get({ path: '/api/info', headers: { origin: 'http://evil.example' } })).status === 403);
    const info = await get({ path: '/api/info' });
    check('/api/info leaks no name, no CORS', info.body === '{"app":"localdesk"}' && !info.headers['access-control-allow-origin'] && !info.body.includes(os.hostname()));
    check('page has CSP + no framing', /frame-ancestors 'none'/.test((await get({ path: '/' })).headers['content-security-policy'] || ''));
    check('path traversal refused', (await get({ path: '/../main.js' })).status === 404);
    for (const p of ['//', '/%', 'http://[', '/constructor']) await raw(`GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n\r\n`);
    check('malformed URLs do not crash host', (await get({ path: '/api/info' })).status === 200);
    const noPw = await dial({}, { t: 'hello', v: 2 });
    check('no password refused', noPw.code === 4001);
    const good = await dial({}, { t: 'hello', v: 2, password: 'integration-pw' });
    check('right password accepted', !!good.ok);
    for (const j of ['null', '[]', '{', '"x"', '{"t":"combo"}', '{"t":"combo","codes":["toString"]}', '{"t":"kd","code":"constructor"}', '{"t":"move","x":null,"y":{}}', '{"t":"wheel","dx":"a","dy":1e999}', '{"t":"down","b":"__proto__"}', '{"t":"type","text":{"a":1}}', '{"t":"ice","c":5}', '{"t":"answer","sdp":7}']) good.ws.send(j);
    await wait(300);
    check('garbage messages keep the session alive', good.ws.readyState === 1);
    const multi = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await new Promise((r) => multi.on('open', r));
    const before = host.viewers.size;
    for (let i = 0; i < 5; i++) multi.send(JSON.stringify({ t: 'hello', v: 2, password: 'integration-pw' }));
    await wait(500);
    check('repeated hello makes one session', host.viewers.size === before + 1);
    multi.close(1000); good.ws.close(1000);
    for (let i = 0; i < 5; i++) await dial({}, { t: 'hello', v: 2, password: `guess${i}` });
    check('password guessing locks out', (await dial({}, { t: 'hello', v: 2, password: 'integration-pw' })).code === 4003);
    host.fails.clear();
    const disk = fs.readFileSync(path.join(ud, 'settings.json'), 'utf8');
    check('passwords encrypted on disk', !disk.includes('integration-pw') && disk.includes('secrets'));
    await wait(1500);
    check('no sessions left over', host.viewers.size === 0, `(${host.viewers.size})`);

    console.log('--- stream (synthetic 1080p 240 fps source)');
    const cap = win('capture.html').webContents;
    const fake = `captureFps;window.__gdm=navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia=async()=>{captureFps=240;const g=new MediaStreamTrackGenerator({kind:'video'}),w=g.writable.getWriter(),c=new OffscreenCanvas(1920,1080),x=c.getContext('2d');let n=0,t0=performance.now();
      const ch=new MessageChannel();window.__made=0;ch.port1.onmessage=()=>{if(g.readyState!=='live')return;const due=Math.floor((performance.now()-t0)*240/1000);if(n<due){n=due;window.__made++;x.fillStyle='#234';x.fillRect(0,0,1920,1080);for(let i=0;i<40;i++){x.fillStyle='hsl('+(n*3+i*9)%360+',80%,50%)';x.fillRect((n*8+i*97)%1900,i*26,160,22)}
      const f=new VideoFrame(c,{timestamp:(t0+n*1000/240)*1000});w.write(f).catch(()=>{})}setTimeout(()=>ch.port2.postMessage(0),0)};ch.port2.postMessage(0);return new MediaStream([g])};1`;
    await cap.executeJavaScript(fake);
    await win('/ui/index.html').webContents.executeJavaScript(`ld.connect('127.0.0.1','it')`);
    await wait(1500);
    await win('/viewer/viewer.html').webContents.executeJavaScript(`localStorage.setItem('ld-quality','smooth')`);
    check('connects', !!(await recovers(15000)));
    // this machine's screen is 75 Hz; lift the cap to exercise 240
    await win('capture.html').webContents.executeJavaScript('for (const p of peers.values()) { p.hz = 240; applyQuality(p); } 1');
    // a person is moving the mouse, as the hang detector expects
    const mover = setInterval(() => { const w = win('capture.html'); if (w) w.webContents.executeJavaScript('for(const p of peers.values())p.moves+=20;1').catch(() => {}); }, 500);
    const rows = [];
    for (let i = 0; i < 12; i++) { await wait(2000); rows.push(await win('/ui/index.html').webContents.executeJavaScript('ld.state().then(s=>s.host.stats[0])')); }
    const fps = rows.slice(3).map((r) => r && r.fps).filter(Boolean);
    const rx = await win('/viewer/viewer.html').webContents.executeJavaScript(`document.getElementById('stats').textContent`);
    console.log('INFO  encoded fps samples', fps.join(','), '| viewer:', rx, '|', JSON.stringify(rows.at(-1)), '| made/s', Math.round(await win('capture.html').webContents.executeJavaScript('window.__made||0') / 27));
    const cands = seenSignals.join('\n').match(/candidate:[^"\\]*/g) || [];
    check('only the session address is advertised', cands.length > 0 && cands.every((c) => c.split(' ')[4] === '127.0.0.1'), `(${cands.length} candidates)`);

    console.log('--- sources and sound');
    await sourcesTest();
    console.log('--- recovery');
    check('picture is live after heavy load', !!(await recovers(45000)));
    await wait(500);
    const only = () => [...host.viewers.values()][0];
    const id0 = only() && [...host.viewers.keys()][0];
    let f0 = await frames();
    only().ws.terminate(); await wait(250);
    check('picture keeps moving while control link is down', await frames() > f0);
    let ms = await recovers(10000);
    check('control link cut', !!ms, `back in ${ms} ms`);
    check('same session resumed', [...host.viewers.keys()][0] === id0 && host.viewers.size === 1);
    let worst = 0, all = true;
    for (let i = 0; i < 10; i++) { only().ws.terminate(); await wait(100); const r = await recovers(10000); all = all && !!r; worst = Math.max(worst, r); }
    check('10 cuts in a row', all && host.viewers.size === 1, `worst ${worst} ms`);
    { // keys still reach the PC while the control socket is frozen
      only().ws._socket.pause();
      const e0 = host.input.events;
      await win('/viewer/viewer.html').webContents.executeJavaScript("for (const t of ['keydown','keyup']) window.dispatchEvent(new KeyboardEvent(t, { code: 'KeyA', bubbles: true })); 1");
      await wait(400);
      check('keys arrive while the control link is frozen', host.input.events >= e0 + 2, `(${host.input.events - e0} events)`);
      only().ws._socket.resume();
    }
    { // Refresh starts a brand-new session
      const before = [...host.viewers.keys()][0];
      await win('/viewer/viewer.html').webContents.executeJavaScript("document.getElementById('btnRefresh').click(); 1");
      await wait(1500);
      const ms = await recovers(20000);
      check('refresh starts over', !!ms && host.viewers.size === 1 && [...host.viewers.keys()][0] !== before, `back in ${ms} ms`);
    }
    only().ws._socket.pause(); // frozen: no data, no close, as when Wi-Fi silently dies
    await wait(3000);
    ms = await recovers(40000);
    for (let i = 0; i < 200 && ![...host.viewers.values()].every((v) => !v.grace && !v.ws._socket.isPaused()); i++) await wait(150);
    check('frozen link detected and resumed', [...host.viewers.values()].every((v) => !v.grace && !v.ws._socket.isPaused()) && !!(await recovers(10000)));
    // encoder jam: frames keep coming, nothing gets encoded (frozen counter + replaced track)
    await win('capture.html').webContents.executeJavaScript(`window.__built=0;window.__b=build;build=(p)=>{window.__built++;return window.__b(p)};for(const p of peers.values()){const pc=p.pc,g=pc.getStats.bind(pc);let n;pc.getStats=async()=>{const s=await g(),m=new Map();s.forEach((v,k)=>{if(v.type==='outbound-rtp'&&v.kind==='video'){n??=v.framesEncoded;v={...v,framesEncoded:n}}m.set(k,v)});return m}}1`);
    const jam = Date.now(); let jams = 0;
    while (!jams && Date.now() - jam < 15000) { await wait(200); jams = await win('capture.html').webContents.executeJavaScript('__built'); }
    check('jammed encoder is restarted', jams > 0, `after ${Date.now() - jam} ms`);
    check('picture returns after a jam', !!(await recovers(15000)));
    await win('capture.html').webContents.executeJavaScript('for(const p of peers.values()){p.noHw=true;__b(p)}1'); await wait(500);
    check('software fallback works', !!(await recovers(15000)), await win('/viewer/viewer.html').webContents.executeJavaScript("document.getElementById('stats').textContent"));
    await win('capture.html').webContents.executeJavaScript('for(const p of peers.values()){p.noHw=false;__b(p)}1'); await wait(500); await recovers(15000);
    await win('capture.html').webContents.executeJavaScript(`for(const p of peers.values()) p.pc.close();1`); await wait(300);
    ms = await recovers(45000); check('media link killed', !!ms, `back in ${ms} ms`);
    win('capture.html').webContents.forcefullyCrashRenderer(); await wait(600);
    ms = await recovers(30000); check('capture process crash', !!ms, `back in ${ms} ms (real screen)`);
    await win('capture.html').webContents.executeJavaScript(`stream.getVideoTracks()[0].stop(); restartSource(); 1`); await wait(300);
    ms = await recovers(15000); check('screen source lost', !!ms, `back in ${ms} ms`);
    win('/viewer/viewer.html').webContents.forcefullyCrashRenderer(); await wait(600);
    ms = await recovers(20000); check('viewer window crash', !!ms, `back in ${ms} ms`);
    await host.stop(1012, 'test'); await wait(500);
    ms = await recovers(30000); check('host service restart', !!ms, `back in ${ms} ms`);

    const boosted = require('../src/host/boost').apply();
    check('Windows power throttling is off', boosted >= 3, `(${boosted} processes)`);
    check('host priority raised', os.getPriority() < 0);
    { // the app itself freezes 20 s: nobody may be thrown out for it
      const keep = only().ws; keep.seen = Date.now() - 60000; host.beat = Date.now() - 60000; host.heartbeat();
      check('a frozen PC does not drop its viewer', keep.readyState === 1);
    }
    const realStatus = tailscale.status;
    process.env.LOCALDESK_BIND = '';
    tailscale.status = async () => ({ ok: false, installed: true, running: false, self: null, peers: [] });
    const id1 = [...host.viewers.keys()][0];
    await wait(16000);
    check('Tailscale not answering for 15 s drops nobody', host.listening && host.viewers.has(id1) && only().ws.readyState === 1);
    process.env.LOCALDESK_BIND = '127.0.0.1'; tailscale.status = realStatus;

    const st = only(); host.input.handle([...host.viewers.keys()][0], { t: 'kd', code: 'ShiftLeft' });
    check('held key tracked', host.input.held.size > 0);
    st.ws.terminate(); await wait(60);
    check('held keys released on drop', host.input.held.size === 0);
    await recovers(10000);
    host.disconnectAll(); await wait(1500);
    check('kick is final', host.viewers.size === 0);
  } catch (e) { failed++; console.log('FAIL ', e.stack); }
  console.log(failed ? `RESULT ${failed} failed` : 'RESULT all passed');
  console.log('NETLOG', NETLOG);
  for (const w of BrowserWindow.getAllWindows()) if (/viewer/.test(w.webContents.getURL())) w.destroy();
  await require('electron').netLog.stopLogging().catch(() => {});
  await wait(500);
  app.exit(failed ? 1 : 0);
});
