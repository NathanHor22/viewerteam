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

function run(args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(binary(), args, { timeout, windowsHide: true }, (err, stdout) => {
      resolve(err ? { err, stdout: '' } : { err: null, stdout });
    });
  });
}

async function status(force = false) {
  if (!force && cache.value && Date.now() - cache.at < 5000) return cache.value;
  const { err, stdout } = await run(['status', '--json']);
  let value;
  if (err && err.code === 'ENOENT') {
    value = { installed: false, running: false, self: null, peers: [] };
  } else {
    try {
      const s = JSON.parse(stdout);
      const users = s.User || {};
      const me = s.Self || {};
      const myUser = me.UserID;
      const shortName = (n) => (n.DNSName || n.HostName || '').split('.')[0] || n.HostName;
      value = {
        installed: true,
        running: s.BackendState === 'Running',
        backendState: s.BackendState,
        self: me.TailscaleIPs ? {
          name: shortName(me),
          host: me.HostName,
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
      value = { installed: true, running: false, self: null, peers: [] };
    }
  }
  cache = { at: Date.now(), value };
  return value;
}

// True when the IP is one of the devices signed in to your Tailscale account.
async function isMine(ip) {
  const s = await status();
  if (s.myIps && s.myIps.has(ip)) return true;
  const fresh = await status(true);
  return !!(fresh.myIps && fresh.myIps.has(ip));
}

module.exports = { status, isMine, binary };
