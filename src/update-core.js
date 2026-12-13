// Finding, downloading and checking updates. Plain Node so it can be tested on
// its own. An update is accepted only if it is newer than what's running and
// was signed with the release key, whose private half never leaves the
// developer's PC, so neither GitHub nor anyone on the network can slip one in.
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const fs = require('fs');

const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEArKVDOycbMgBbSAktFJMyvjjfTE0EoPwwAaUNzGMb1lM=
-----END PUBLIC KEY-----`;
const FEED = 'https://api.github.com/repos/NathanHor22/viewerteam/releases/latest';
// Where GitHub serves release files from.
const HOSTS = [/^api\.github\.com$/, /^github\.com$/, /^([a-z0-9-]+\.)*githubusercontent\.com$/];

const parse = (v) => String(v || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
function newer(a, b) {
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// -> manifest, or throws. Checks the signature, the app, the version and the file name.
function verify(text, sigB64, current, key = PUBLIC_KEY) {
  const sig = Buffer.from(String(sigB64 || '').trim(), 'base64');
  if (sig.length !== 64 || !crypto.verify(null, Buffer.from(String(text)), crypto.createPublicKey(key), sig)) throw new Error('bad signature');
  const m = JSON.parse(text);
  if (m.app !== 'viewerteam' || !/^\d+\.\d+\.\d+$/.test(m.version) || !/^[\w.-]+\.zip$/.test(m.file) || !/^[0-9a-f]{64}$/.test(m.sha256) || !(m.size > 0)) throw new Error('bad manifest');
  if (!newer(m.version, current)) throw new Error('not newer');
  return m;
}

// GET with redirects, only to allowed hosts.
function get(url, { allow = HOSTS, timeout = 15000, left = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { reject(new Error('bad url')); return; }
    const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
    if (!(u.protocol === 'https:' || local) || !allow.some((r) => r.test(u.hostname))) { reject(new Error(`host not allowed: ${u.hostname}`)); return; }
    const req = (u.protocol === 'https:' ? https : http).get(u, { headers: { 'user-agent': 'viewerteam-updater', accept: '*/*' }, timeout }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (left <= 0) { reject(new Error('too many redirects')); return; }
        get(new URL(res.headers.location, u).toString(), { allow, timeout, left: left - 1 }).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

async function text(url, opts, max = 1 << 20) {
  const res = await get(url, opts);
  let s = '';
  for await (const chunk of res) { s += chunk; if (s.length > max) { res.destroy(); throw new Error('too big'); } }
  return s;
}

// Latest release with a signed update in it, if newer than `current`.
async function find({ current, feed = FEED, allow = HOSTS, key = PUBLIC_KEY }) {
  const rel = JSON.parse(await text(feed, { allow }));
  const asset = (re) => (rel.assets || []).find((a) => re.test(a.name));
  const mj = asset(/-update\.json$/), ms = asset(/-update\.sig$/);
  if (!mj || !ms) return null;
  const [mt, sig] = await Promise.all([text(mj.browser_download_url, { allow }), text(ms.browser_download_url, { allow })]);
  let manifest;
  try { manifest = verify(mt, sig, current, key); } catch (e) { if (e.message === 'not newer') return null; throw e; }
  const zip = asset(new RegExp(`^${manifest.file.replace(/[.]/g, '\\.')}$`));
  if (!zip) throw new Error('update file missing from the release');
  return { manifest, url: zip.browser_download_url, notes: String(rel.body || '').slice(0, 2000) };
}

// Downloads to `file`, checking size and SHA-256. Leaves nothing behind on failure.
async function download(url, file, { sha256, size, allow = HOSTS, onProgress } = {}) {
  const res = await get(url, { allow, timeout: 30000 });
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(`${file}.part`);
  let got = 0;
  try {
    for await (const chunk of res) {
      got += chunk.length;
      if (got > size) throw new Error('bigger than expected');
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (onProgress) onProgress(got / size);
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    if (got !== size || hash.digest('hex') !== sha256) throw new Error('download is damaged or was changed');
    fs.renameSync(`${file}.part`, file);
  } catch (e) {
    out.destroy();
    res.destroy();
    try { fs.unlinkSync(`${file}.part`); } catch { /* gone */ }
    throw e;
  }
}

module.exports = { newer, verify, get, find, download, FEED, HOSTS, PUBLIC_KEY };
