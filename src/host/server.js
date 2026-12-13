// HTTP + WebSocket server. Serves the viewer page, authenticates viewers,
// relays WebRTC signaling to the capture window and applies their input.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');
const { clipboard } = require('electron');
const tailscale = require('../tailscale');
const { pinSignal, cleanIp } = require('../ice');
const { InputController } = require('./input');
const admin = require('./admin');

const VIEWER_DIR = path.join(__dirname, '..', 'viewer');
const FILES = {
  '/': ['viewer.html', 'text/html; charset=utf-8'],
  '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'],
  '/viewer.css': ['viewer.css', 'text/css; charset=utf-8'],
};
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob: mediastream:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-store',
};
const APP_ORIGIN = 'localdesk://app';
const GRACE_MS = 45000;       // a dropped viewer may resume its session this long
const PING_MS = 4000, DEAD_MS = 18000;
const MAX_VIEWERS = 8, MAX_PENDING = 16, MAX_CLIP = 500000;
const FAILS_ALLOWED = 5, LOCK_MS = 60000;

function safeEqual(a, b) {
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

// Loopback, private and Tailscale ranges. Anything else is refused outright.
function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128);
  }
  return ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip);
}

class HostServer extends EventEmitter {
  constructor({ settings, version }) {
    super();
    this.settings = settings;
    this.version = version;
    this.input = new InputController();
    this.viewers = new Map(); // id -> { ws, ip, local, name, since, how, token, seq, grace }
    this.fails = new Map();   // ip -> { n, until }
    this.pending = 0;
    this.server = null;
    this.bound = null;
    this.nextId = 1;
  }

  get listening() { return !!this.bound; }

  async start(addr) {
    if (this.bound && this.bound.addr === addr && this.bound.port === this.settings().port) return;
    await this.stop(1012, 'host restarting');
    const port = this.settings().port;
    const server = http.createServer((req, res) => {
      try { this.onHttp(req, res); } catch { try { res.writeHead(400); res.end(); } catch { /* gone */ } }
    });
    server.maxConnections = 64;
    server.headersTimeout = 10000;
    server.requestTimeout = 15000;
    const wss = new WebSocketServer({
      server, path: '/ws', maxPayload: 4 << 20, perMessageDeflate: false,
      verifyClient: ({ req }, done) => {
        if (this.pending >= MAX_PENDING) return done(false, 503);
        return done(this.requestOk(req), 403);
      },
    });
    wss.on('connection', (ws, req) => this.onSocket(ws, req));
    wss.on('error', () => {});
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, addr, () => { server.removeListener('error', reject); resolve(); });
    });
    // The bound address can vanish later (Tailscale restart). Rebind, don't crash.
    server.on('error', () => { if (this.server === server) this.stop(1012, 'listener error').catch(() => {}); });
    server.on('clientError', (_e, s) => s.destroy());
    this.server = server;
    this.wss = wss;
    this.bound = { addr, port };
    this.beat = Date.now();
    this.heart = setInterval(() => this.heartbeat(), PING_MS);
    this.emit('change');
  }

  async stop(code = 4002, reason = 'disconnected by host') {
    clearInterval(this.heart);
    this.disconnectAll(code, reason);
    const { server, wss } = this;
    this.server = null;
    this.wss = null;
    this.bound = null;
    if (server) {
      await new Promise((r) => {
        wss.close();
        server.close(() => r());
        setTimeout(() => { for (const c of wss.clients) c.terminate(); server.closeAllConnections(); r(); }, 400);
      });
    }
    this.emit('change');
  }

  // Blocks other websites (Origin) and DNS rebinding (Host) from reaching us.
  requestOk(req) {
    const ip = cleanIp(req.socket.remoteAddress), local = cleanIp(req.socket.localAddress);
    if (!isPrivate(ip)) return false;
    const host = String(req.headers.host || '').toLowerCase();
    const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const names = [local, ...tailscale.selfNames()];
    if (this.settings().lanAccess) names.push(os.hostname().toLowerCase());
    if (!names.includes(name)) return false;
    const origin = req.headers.origin;
    return origin === undefined || origin === APP_ORIGIN || origin.toLowerCase() === `http://${host}`;
  }

  onHttp(req, res) {
    if (!this.requestOk(req)) { res.writeHead(403, HEADERS); res.end(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, HEADERS); res.end(); return; }
    const pathname = String(req.url).split(/[?#]/)[0];
    if (pathname === '/api/info') {
      // Deliberately no hostname, version or CORS header.
      res.writeHead(200, { ...HEADERS, 'content-type': 'application/json' });
      res.end('{"app":"localdesk"}');
      return;
    }
    const f = Object.hasOwn(FILES, pathname) ? FILES[pathname] : null;
    if (!f) { res.writeHead(404, HEADERS); res.end(); return; }
    res.writeHead(200, { ...HEADERS, 'content-type': f[1] });
    fs.createReadStream(path.join(VIEWER_DIR, f[0])).on('error', () => res.destroy()).pipe(res);
  }

  // -> { how } | { code, reason }
  async authorize(ip, local, password) {
    const s = this.settings();
    if (s.trustTailnet) {
      const r = await tailscale.isMine(ip, local);
      if (r === true) return { how: 'tailnet' };
      // Tailscale didn't answer: let the viewer retry, don't claim a bad password.
      if (r === null && !password) return { code: 1013, reason: 'try again' };
    }
    const f = this.fails.get(ip);
    if (f && f.until > Date.now()) return { code: 4003, reason: 'too many attempts' };
    if (password && safeEqual(password, s.password)) { this.fails.delete(ip); return { how: 'password' }; }
    if (password) {
      if (this.fails.size > 1000) this.fails.clear();
      const n = (f ? f.n : 0) + 1;
      this.fails.set(ip, { n, until: n >= FAILS_ALLOWED ? Date.now() + LOCK_MS * Math.min(30, 2 ** (n - FAILS_ALLOWED)) : 0 });
    }
    return { code: 4001, reason: 'bad password' };
  }

  onSocket(ws, req) {
    const ip = cleanIp(req.socket.remoteAddress), local = cleanIp(req.socket.localAddress);
    req.socket.setNoDelay(true);
    let id = null, greeted = false, waiting = true;
    this.pending++;
    const settled = () => { if (waiting) { waiting = false; this.pending--; } };
    const hello = setTimeout(() => ws.close(4000, 'no hello'), 8000);
    ws.seen = Date.now();
    ws.on('pong', () => { ws.seen = Date.now(); });
    ws.on('error', () => {});

    ws.on('message', async (raw) => {
      ws.seen = Date.now();
      try {
        if (id === null && raw.length > 4096) { ws.close(1009, 'too big'); return; }
        const m = JSON.parse(raw);
        if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
        if (id !== null) { this.onMessage(id, ws, m); return; }
        if (m.t !== 'hello' || greeted) return;
        greeted = true;
        clearTimeout(hello);
        // A live session's secret token already proves who this is, so a slow
        // Tailscale answer can't hold up a reconnect.
        const back = this.resumable(ip, local, m);
        const auth = back ? { how: back.how } : await this.authorize(ip, local, typeof m.password === 'string' ? m.password : '');
        if (!auth.how) { setTimeout(() => ws.close(auth.code, auth.reason), 800); return; }
        if (ws.readyState !== 1) return;
        id = this.admit(ws, ip, local, auth.how, m);
        settled();
        if (id === null) ws.close(1013, 'too many viewers');
      } catch { /* malformed message: ignore it, keep the session */ }
    });

    ws.on('close', (code) => {
      clearTimeout(hello);
      settled();
      const v = id !== null && this.viewers.get(id);
      if (!v || v.ws !== ws) return; // already replaced by a resumed socket
      this.input.releaseAll(id);
      if (!v.v2 || [1000, 1001, 4002, 1012].includes(code)) { this.drop(id); return; }
      this.emit('drop', id, code);
      v.grace = setTimeout(() => this.drop(id), GRACE_MS);
      this.emit('change');
    });
  }

  resumable(ip, local, m) {
    if (typeof m.resume !== 'string' || !m.resume) return null;
    return [...this.viewers.values()].find((v) => v.ip === ip && v.local === local && safeEqual(m.resume, v.token)) || null;
  }

  admit(ws, ip, local, how, m) {
    const clip = this.settings().clipboardSync;
    if (typeof m.resume === 'string' && m.resume) {
      for (const [id, v] of this.viewers) {
        if (v.ip !== ip || v.local !== local || !safeEqual(m.resume, v.token)) continue;
        clearTimeout(v.grace);
        const old = v.ws;
        Object.assign(v, { ws, how, seq: -1, grace: null });
        this.input.releaseAll(id);
        old.terminate();
        ws.send(JSON.stringify({ t: 'welcome', id, v: 2, name: os.hostname(), token: v.token, resumed: true, clip }));
        this.emit('resume', id);
        this.emit('change');
        return id;
      }
    }
    if (this.viewers.size >= MAX_VIEWERS) return null;
    const id = this.nextId++;
    const name = String(m.name || ip).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64);
    const token = crypto.randomBytes(24).toString('base64url');
    const v2 = m.v === 2;
    const hz = Number.isFinite(m.hz) ? Math.min(240, Math.max(30, Math.round(m.hz))) : 240;
    const quality = typeof m.quality === 'string' ? m.quality : this.settings().quality;
    this.viewers.set(id, { ws, ip, local, name, quality, hz, since: Date.now(), how, token, seq: -1, v2, grace: null });
    ws.send(JSON.stringify({ t: 'welcome', id, v: 2, name: os.hostname(), token, clip }));
    this.emit('join', { id, ip, name, v2, quality, hz });
    this.emit('change');
    return id;
  }

  onMessage(id, ws, m) {
    const v = this.viewers.get(id);
    if (!v || v.ws !== ws) return;
    switch (m.t) {
      case 'ping':
        ws.send('{"t":"pong"}');
        break;
      case 'answer':
      case 'ice': {
        const safe = pinSignal(m, v.ip);
        if (safe) this.emit('signal', { id, msg: safe });
        break;
      }
      case 'quality':
        if (typeof m.quality === 'string') v.quality = m.quality;
        this.emit('signal', { id, msg: m });
        break;
      case 'renegotiate':
      case 'fb':
        this.emit('signal', { id, msg: m });
        break;
      case 'sources-get':
        this.emit('sources-get', id);
        break;
      case 'source-set':
        this.emit('source-set', id, m);
        break;
      case 'clip-set':
        if (this.settings().clipboardSync && typeof m.text === 'string' && m.text.length <= MAX_CLIP) clipboard.writeText(m.text);
        break;
      case 'clip-get':
        if (this.settings().clipboardSync) {
          const text = clipboard.readText();
          ws.send(JSON.stringify({ t: 'clip', text: text.length <= MAX_CLIP ? text : '', silent: !!m.silent }));
        }
        break;
      default:
        this.applyInput(id, m);
    }
  }

  // Pointer moves may take the fast, unordered channel; never let a late one
  // overwrite a newer position.
  applyInput(id, m) {
    const v = this.viewers.get(id);
    // Input may also arrive over the media connection while the socket reconnects.
    if (!v || !m) return;
    if (Number.isSafeInteger(m.s)) {
      if (m.s <= v.seq && m.t === 'move') return;
      v.seq = Math.max(v.seq, m.s);
    }
    this.input.handle(id, m);
    if (m.t !== 'move' && m.t !== 'wheel') this.checkBlocked(id);
  }

  // Tell the viewer once in a while when Windows is ignoring its clicks and keys.
  checkBlocked(id) {
    const v = this.viewers.get(id), now = Date.now();
    if (!v || now - (v.blockedAt || 0) < 10000 || !admin.blocked()) return;
    v.blockedAt = now;
    this.sendTo(id, { t: 'notice', admin: true, text: 'This window runs as administrator, so Windows ignores remote clicks and keys in it. On that PC, turn on “Control admin windows” in viewerteam Setup.' });
  }

  heartbeat() {
    const now = Date.now();
    // If this PC itself froze or slept, answers may be waiting unread: ask again first.
    const stalled = now - this.beat > PING_MS * 2;
    this.beat = now;
    for (const v of this.viewers.values()) {
      if (stalled) v.ws.seen = now;
      if (v.grace || v.ws.readyState !== 1) continue;
      if (now - v.ws.seen > DEAD_MS) v.ws.terminate();
      else v.ws.ping();
    }
  }

  // From the capture window to a viewer (offer, ice).
  sendTo(id, msg) {
    const v = this.viewers.get(id);
    if (!v || v.ws.readyState !== 1 || !msg) return;
    const safe = pinSignal(msg, v.local);
    if (safe) v.ws.send(JSON.stringify(safe));
  }

  drop(id) {
    const v = this.viewers.get(id);
    if (!v) return;
    clearTimeout(v.grace);
    this.input.releaseAll(id);
    this.viewers.delete(id);
    this.emit('leave', { id });
    this.emit('change');
  }

  disconnect(id, code = 4002, reason = 'disconnected by host') {
    const v = this.viewers.get(id);
    if (!v) return;
    this.drop(id); // control ends now, not when the socket finishes closing
    v.ws.close(code, reason);
    setTimeout(() => v.ws.terminate(), 2000);
  }

  disconnectAll(code, reason) { for (const id of [...this.viewers.keys()]) this.disconnect(id, code, reason); }
  disconnectBy(how) { for (const [id, v] of [...this.viewers]) if (v.how === how) this.disconnect(id); }

  list() {
    return [...this.viewers.entries()].map(([id, v]) => ({ id, ip: v.ip, name: v.name, quality: v.quality, hz: v.hz, since: v.since, how: v.how, v2: v.v2, reconnecting: !!v.grace }));
  }
}

module.exports = { HostServer, isPrivate };
