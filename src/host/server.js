// HTTP + WebSocket server. Serves the viewer page, authenticates viewers,
// relays WebRTC signaling to the capture window and applies their input.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');
const { clipboard } = require('electron');
const tailscale = require('../tailscale');
const { InputController } = require('./input');

const VIEWER_DIR = path.join(__dirname, '..', 'viewer');
const FILES = {
  '/': ['viewer.html', 'text/html; charset=utf-8'],
  '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'],
  '/viewer.css': ['viewer.css', 'text/css; charset=utf-8'],
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const cleanIp = (ip) => String(ip || '').replace(/^::ffff:/, '');

class HostServer extends EventEmitter {
  constructor({ settings, version }) {
    super();
    this.settings = settings;
    this.version = version;
    this.input = new InputController();
    this.viewers = new Map(); // id -> { ws, ip, name, since }
    this.server = null;
    this.bound = null;
    this.nextId = 1;
  }

  get listening() { return !!this.bound; }

  async start(addr) {
    if (this.bound && this.bound.addr === addr && this.bound.port === this.settings().port) return;
    await this.stop();
    const port = this.settings().port;
    const server = http.createServer((req, res) => this.onHttp(req, res));
    const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1 << 20 });
    wss.on('connection', (ws, req) => this.onSocket(ws, req));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, addr, resolve);
    });
    this.server = server;
    this.wss = wss;
    this.bound = { addr, port };
    this.emit('change');
  }

  async stop() {
    this.disconnectAll();
    if (this.server) {
      await new Promise((r) => { this.wss.close(); this.server.close(() => r()); setTimeout(r, 500); });
    }
    this.server = null;
    this.bound = null;
    this.emit('change');
  }

  onHttp(req, res) {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/info') {
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ app: 'localdesk', version: this.version, name: os.hostname() }));
      return;
    }
    const f = FILES[url.pathname];
    if (!f) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': f[1], 'cache-control': 'no-store' });
    fs.createReadStream(path.join(VIEWER_DIR, f[0])).pipe(res);
  }

  async authorize(ip, password) {
    const s = this.settings();
    if (s.trustTailnet && await tailscale.isMine(ip)) return 'tailnet';
    if (password && safeEqual(password, s.password)) return 'password';
    return null;
  }

  onSocket(ws, req) {
    const ip = cleanIp(req.socket.remoteAddress);
    let id = null;
    const hello = setTimeout(() => ws.close(4000, 'no hello'), 10000);

    ws.on('message', async (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }

      if (id === null) {
        if (m.t !== 'hello') return;
        clearTimeout(hello);
        const how = await this.authorize(ip, m.password);
        if (!how) {
          setTimeout(() => ws.close(4001, 'bad password'), 800); // slow down guessing
          return;
        }
        id = this.nextId++;
        const name = String(m.name || ip).slice(0, 64);
        this.viewers.set(id, { ws, ip, name, since: Date.now(), how });
        ws.send(JSON.stringify({ t: 'welcome', id, name: os.hostname() }));
        this.emit('join', { id, ip, name, quality: m.quality || this.settings().quality });
        this.emit('change');
        return;
      }

      switch (m.t) {
        case 'answer':
        case 'ice':
        case 'quality':
          this.emit('signal', { id, msg: m });
          break;
        case 'clip-set':
          if (typeof m.text === 'string') clipboard.writeText(m.text.slice(0, 1 << 20));
          break;
        case 'clip-get':
          ws.send(JSON.stringify({ t: 'clip', text: clipboard.readText(), silent: !!m.silent }));
          break;
        default:
          this.input.handle(id, m);
      }
    });

    ws.on('close', () => {
      clearTimeout(hello);
      if (id === null) return;
      this.input.releaseAll(id);
      this.viewers.delete(id);
      this.emit('leave', { id });
      this.emit('change');
    });
    ws.on('error', () => {});
  }

  // From the capture window to a viewer (offer, ice).
  sendTo(id, msg) {
    const v = this.viewers.get(id);
    if (v && v.ws.readyState === 1) v.ws.send(JSON.stringify(msg));
  }

  disconnect(id) {
    const v = this.viewers.get(id);
    if (v) v.ws.close(4002, 'disconnected by host');
  }

  disconnectAll() {
    for (const id of [...this.viewers.keys()]) this.disconnect(id);
  }

  list() {
    return [...this.viewers.entries()].map(([id, v]) => ({ id, ip: v.ip, name: v.name, since: v.since, how: v.how }));
  }
}

module.exports = { HostServer };
