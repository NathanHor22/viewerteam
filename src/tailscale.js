// Reads Tailscale state through its CLI: this machine's IP, your other devices
// and whether a connecting IP belongs to your own account.
const { execFile } = require('child_process');
const fs = require('fs');

function binary() {
  if (process.platform === 'win32') {
    const p = 'C:\\Program Files\\Tailscale\\tailscale.exe';
    if (fs.existsSync(p)) return p;
  }
  return 'tailscale';
}

let cache = { at: 0, value: null };
let good = { at: 0, value: null }; // last answer from a running Tailscale
let inflight = null;

function run(args, timeout = 12000) {
  return new Promise((resolve) => {
    execFile(binary(), args, { timeout, windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout) => {
      resolve(err ? { err, stdout: '' } : { err: null, stdout });
    });
  });
}

async function status(force = false) {
  if (!force && cache.value && Date.now() - cache.at < 5000) return cache.value;
  if (!inflight) inflight = read().finally(() => { inflight = null; });
  return inflight;
}

async function read() {
  const { err, stdout } = await run(['status', '--json']);
  let value;
  if (err && err.code === 'ENOENT') {
    value = { ok: true, installed: false, running: false, self: null, peers: [] };
  } else {
    try {
      const s = JSON.parse(stdout);
      const users = s.User || {};
      const me = s.Self || {};
      const myUser = me.UserID;
      const shortName = (n) => (n.DNSName || n.HostName || '').split('.')[0] || n.HostName;
      value = {
        ok: true,
        installed: true,
        running: s.BackendState === 'Running',
        backendState: s.BackendState,
        self: me.TailscaleIPs ? {
          name: shortName(me),
          host: me.HostName,
          dns: String(me.DNSName || '').replace(/\.$/, ''),
          ips: me.TailscaleIPs,
          ip: (me.TailscaleIPs || []).find((ip) => ip.includes('.')),
          login: users[myUser]?.LoginName,
        } : null,
        peers: Object.values(s.Peer || {})
          .filter((p) => p.UserID === myUser)              // only your own devices
          .map((p) => ({
            name: shortName(p),
            host: p.HostName,
            os: p.OS,
            online: !!p.Online,
            ip: (p.TailscaleIPs || []).find((ip) => ip.includes('.')),
          }))
          .filter((p) => p.ip)
          .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name)),
        myIps: new Set(Object.values(s.Peer || {})
          .filter((p) => p.UserID === myUser)
          .flatMap((p) => p.TailscaleIPs || [])),
      };
    } catch {
      value = { ok: false, installed: true, running: false, self: null, peers: [] }; // CLI failed or timed out
    }
  }
  cache = { at: Date.now(), value };
  if (value.ok && value.running) good = cache;
  return value;
}

// true / false, or null when Tailscale couldn't be asked. The connection must also
// have arrived on our own Tailscale address, so a LAN device can't fake a 100.x IP.
async function isMine(ip, local) {
  const test = (v) => !!(v && v.running && v.myIps && v.myIps.has(ip) && v.self && v.self.ips.includes(local));
  let s = await status();
  if (s.ok && test(s)) return true;
  s = await status(true);
  if (s.ok) return test(s);
  return Date.now() - good.at < 60000 && test(good.value) ? true : null;
}

// Names this PC may legitimately be addressed by.
function selfNames() {
  const me = good.value && good.value.self;
  return me ? [me.name, me.dns, me.ip].filter(Boolean).map((n) => n.toLowerCase()) : [];
}

module.exports = { status, isMine, selfNames, binary };
