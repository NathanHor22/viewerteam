// The app's connection to another PC. Lives in the main process so the viewer
// window never loads remote code, never resolves a name and never sees the password.
const net = require('net');
const WebSocket = require('ws');
const { pinSignal, cleanIp } = require('./ice');

class ViewerClient {
  constructor({ ip, port, getPassword, savePassword, emit }) {
    if (!net.isIP(ip)) throw new Error('not an IP address');
    Object.assign(this, { ip, port, getPassword, savePassword, emit, ws: null, gen: 0, password: '' });
  }

  open() {
    this.close();
    const gen = ++this.gen;
    const ws = new WebSocket(`ws://${this.ip}:${this.port}/ws`, {
      origin: 'localdesk://app', handshakeTimeout: 10000, perMessageDeflate: false,
      maxPayload: 4 << 20, followRedirects: false,
    });
    this.ws = ws;
    let done = false;
    const seen = () => { ws.seen = Date.now(); };
    const finish = (code, reason) => {
      if (done) return;
      done = true;
      clearInterval(ws.timer);
      if (gen === this.gen) this.emit('close', { code, reason });
    };
    ws.on('open', () => {
      if (gen !== this.gen) return;
      seen();
      this.local = cleanIp(ws._socket.localAddress);
      ws._socket.setNoDelay(true);
      let beat = Date.now();
      ws.timer = setInterval(() => {
        const now = Date.now();
        if (now - beat > 8000) ws.seen = now; // this PC froze, not the link
        beat = now;
        if (now - ws.seen > 18000) ws.terminate();
        else if (ws.readyState === 1) ws.ping();
      }, 4000);
      this.emit('open');
    });
    for (const ev of ['ping', 'pong']) ws.on(ev, seen);
    ws.on('message', (raw) => {
      seen();
      if (gen !== this.gen) return;
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m.t !== 'string') return;
      if (m.t === 'welcome' && this.password) this.savePassword(this.password);
      m = pinSignal(m, this.ip);
      if (m) this.emit('message', m);
    });
    ws.on('close', (code, reason) => finish(code, String(reason || '')));
    ws.on('error', (e) => setTimeout(() => finish(1006, e.message), 100));
  }

  send(m) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || !m || typeof m.t !== 'string') return;
    if (m.t === 'move' && ws.bufferedAmount > 65536) return; // stale by the time it arrives
    if (m.t === 'hello') {
      this.password = typeof m.password === 'string' && m.password ? m.password : this.getPassword();
      m = { ...m, password: this.password };
    }
    m = pinSignal(m, this.local);
    if (m) ws.send(JSON.stringify(m), () => {});
  }

  close(code) {
    const ws = this.ws;
    this.ws = null;
    this.gen++;
    if (!ws) return;
    clearInterval(ws.timer);
    try { ws.close(code || 1000); } catch { /* not open yet */ }
    setTimeout(() => ws.terminate(), 1000);
  }
}

module.exports = { ViewerClient };
