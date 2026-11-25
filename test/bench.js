// Isolated benchmark: electron test/bench.js <appDir> [quality]. Streams this screen to
// itself over 127.0.0.1 with throwaway settings. Sends no mouse or keyboard input.
const { app, BrowserWindow, screen } = require('electron');
const fs = require('fs'), path = require('path'), os = require('os');
const dir = path.resolve(process.argv[2]), quality = process.argv[3] || 'balanced';
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-bench-'));
app.setPath('userData', ud);
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ hosting: !process.env.BENCH_VIEWER_ONLY, port: 18765, quality, password: 'bench-password', peerPasswords: { '127.0.0.1': 'bench-password' }, autostartAsked: true, trustTailnet: false }));
require(path.join(dir, 'src', 'tailscale.js')).status = async () => ({ ok: true, installed: false, running: false, self: null, peers: [] }); // never contacts other PCs
process.env.LOCALDESK_BIND = '127.0.0.1'; process.env.LOCALDESK_DRY_INPUT = '1'; process.env.LOCALDESK_KEEP_WARM = '1';
process.argv.push('--hidden');
app.commandLine.appendSwitch('allow-loopback-in-peer-connection');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = `<body style="margin:0;background:#222"><canvas id=c width=480 height=200></canvas><script>
const x=c.getContext('2d');let n=0;(function f(){const t=(Date.now()%16777216);for(let i=0;i<24;i++){x.fillStyle=(t>>i)&1?'#fff':'#000';x.fillRect(i*20,0,20,40)}
x.fillStyle='hsl('+(n++*3%360)+',80%,50%)';x.fillRect(0,40,480,160);x.fillStyle='#fff';x.font='24px monospace';x.fillText(n,(n*4)%400,120);requestAnimationFrame(f)})()</script>`;
require(path.join(dir, 'src', 'main.js'));
app.whenReady().then(async () => {
  try {
    await wait(6000);
    console.log('MEM idle', Math.round(app.getAppMetrics().reduce((n, m) => n + m.memory.privateBytes, 0) / 1024), app.getAppMetrics().map((m) => m.type + ':' + Math.round(m.memory.privateBytes / 1024)).join(' '));
    const b = screen.getPrimaryDisplay().bounds;
    const anim = new BrowserWindow({ x: b.x, y: b.y, width: 480, height: 200, frame: false, alwaysOnTop: true, focusable: false, show: false, skipTaskbar: true, webPreferences: { backgroundThrottling: false } });
    await anim.loadURL('data:text/html,' + encodeURIComponent(PAGE)); anim.showInactive();
    const main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/ui/index.html'));
    const t0 = Date.now();
    await main.webContents.executeJavaScript(`ld.connect('127.0.0.1','bench')`);
    let v;
    for (let i = 0; i < 100; i++) {
      await wait(100);
      v = BrowserWindow.getAllWindows().find((w) => /18765|\/viewer\//.test(w.webContents.getURL()));
      if (v && await v.webContents.executeJavaScript(`document.getElementById('v')?.videoWidth||0`).catch(() => 0)) break;
    }
    const firstFrameMs = Date.now() - t0;
    await v.webContents.executeJavaScript(`localStorage.setItem('ld-quality','${quality}')`);
    await wait(6000);
    const r = await v.webContents.executeJavaScript(`new Promise((done)=>{const v=document.getElementById('v'),c=document.createElement('canvas');c.width=480;c.height=40;const x=c.getContext('2d',{willReadFrequently:true});
      const gaps=[],lat=[];let last=0;const end=performance.now()+15000,k=v.videoWidth/${b.width};
      const q=(a,p)=>a.length?+a.sort((m,n)=>m-n)[Math.min(a.length-1,Math.floor(a.length*p))].toFixed(1):null;
      const f=(now)=>{if(last)gaps.push(now-last);last=now;if(gaps.length%10===0){x.drawImage(v,0,0,480*k,40*k,0,0,480,40);const d=x.getImageData(0,20,480,1).data;let t=0;for(let i=0;i<24;i++)if(d[(i*20+10)*4]>127)t+=2**i;const l=((Date.now()%16777216)-t);if(l>=0&&l<3000)lat.push(l)}
      if(performance.now()<end)v.requestVideoFrameCallback(f);else done({fps:+(gaps.length/15).toFixed(1),gapP50:q(gaps,.5),gapP95:q(gaps,.95),gapP99:q(gaps,.99),gapMax:q(gaps,1),stallsOver100ms:gaps.filter(g=>g>100).length,latP50:q(lat,.5),latP95:q(lat,.95),latN:lat.length,size:v.videoWidth+'x'+v.videoHeight,stats:document.getElementById('stats').textContent})};v.requestVideoFrameCallback(f);setTimeout(()=>done({error:'no frames'}),20000)})`);
    // where the time goes, per frame (ms), and what each process holds (MB)
    const recv = await v.webContents.executeJavaScript(`window.__ldStats ? window.__ldStats() : null`);
    const cw = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('capture.html'));
    const sent = cw ? await cw.webContents.executeJavaScript(`(async()=>{const p=[...peers.values()][0];const s=await p.pc.getStats();let o,m;s.forEach(r=>{if(r.type==='outbound-rtp'&&r.kind==='video')o=r;if(r.type==='media-source'&&r.kind==='video')m=r});return{encMs:+(o.totalEncodeTime/o.framesEncoded*1000).toFixed(1),sendMs:+(o.totalPacketSendDelay/o.packetsSent*1000).toFixed(1),captureFps:m&&m.framesPerSecond}})()`) : null;
    const mem = () => app.getAppMetrics().map((m) => m.type + ':' + Math.round(m.memory.privateBytes / 1024)).join(' ');
    const tot = () => Math.round(app.getAppMetrics().reduce((n, m) => n + m.memory.privateBytes, 0) / 1024);
    console.log('SPLIT', JSON.stringify({ sent, recv }));
    console.log('MEM active', tot(), mem(), 'cpu%', app.getAppMetrics().reduce((n, m) => n + m.cpu.percentCPUUsage, 0).toFixed(1));
    const st = await main.webContents.executeJavaScript('ld.state().then(s=>s.host.stats)');
    console.log('BENCH', JSON.stringify({ quality, firstFrameMs, hz: screen.getPrimaryDisplay().displayFrequency, ...r, host: st[0] || null }));
  } catch (e) { console.log('BENCH-ERR', e.stack); }
  app.exit(0);
});
