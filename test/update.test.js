// Update checks: node --test test/update.test.js. Uses a throwaway key and local servers only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const core = require('../src/update-core');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const LOCAL = [/^127\.0\.0\.1$/];
const sign = (text, key = privateKey) => crypto.sign(null, Buffer.from(text), key).toString('base64');
const manifest = (o = {}) => JSON.stringify({ app: 'viewerteam', version: '9.9.9', file: 'viewerteam-9.9.9-update.zip', size: 4, sha256: crypto.createHash('sha256').update('data').digest('hex'), ...o });

function serve(routes) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const r = routes[req.url];
      if (!r) { res.writeHead(404); res.end(); return; }
      if (r.redirect) { res.writeHead(302, { location: r.redirect }); res.end(); return; }
      res.writeHead(200); res.end(typeof r === 'function' ? r() : r);
    }).listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test('version order', () => {
  assert.ok(core.newer('0.4.1', '0.4.0'));
  assert.ok(core.newer('0.10.0', '0.9.9'));
  assert.ok(core.newer('1.0.0', 'v0.99.99'));
  assert.ok(!core.newer('0.4.0', '0.4.0'));
  assert.ok(!core.newer('0.3.9', '0.4.0'));
});

test('only a correctly signed, newer manifest is accepted', () => {
  const m = manifest();
  assert.equal(core.verify(m, sign(m), '0.4.0', PUB).version, '9.9.9');
  assert.throws(() => core.verify(m, sign(m), '9.9.9', PUB), /not newer/);
  assert.throws(() => core.verify(manifest({ size: 5 }), sign(m), '0.4.0', PUB), /bad signature/); // edited after signing
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  assert.throws(() => core.verify(m, sign(m, other), '0.4.0', PUB), /bad signature/); // someone else's key
  assert.throws(() => core.verify(m, 'garbage', '0.4.0', PUB), /bad signature/);
  const bad = manifest({ file: '../../evil.exe' });
  assert.throws(() => core.verify(bad, sign(bad), '0.4.0', PUB), /bad manifest/);
  assert.throws(() => core.verify(m, sign(m), '0.4.0'), /bad signature/); // the real release key didn't sign it
});

test('hosts outside the allow list are refused', async () => {
  await assert.rejects(core.get('https://evil.example/x'), /not allowed/);
  await assert.rejects(core.get('http://api.github.com/x'), /not allowed/); // plain http
  const { srv, base } = await serve({ '/hop': { redirect: 'https://evil.example/x' } });
  await assert.rejects(core.get(`${base}/hop`, { allow: LOCAL }), /not allowed/); // redirect elsewhere
  srv.close();
});

test('finds a signed update in a release and downloads it intact', async () => {
  const m = manifest();
  let base;
  const routes = {
    '/rel': () => JSON.stringify({ body: 'notes', assets: [
      { name: 'viewerteam-9.9.9-update.json', browser_download_url: `${base}/m` },
      { name: 'viewerteam-9.9.9-update.sig', browser_download_url: `${base}/s` },
      { name: 'viewerteam-9.9.9-update.zip', browser_download_url: `${base}/hop` },
    ] }),
    '/m': m, '/s': sign(m), '/hop': { redirect: '/z' }, '/z': 'data', '/bad': 'datX',
  };
  const s = await serve(routes); base = s.base;
  const found = await core.find({ current: '0.4.0', feed: `${base}/rel`, allow: LOCAL, key: PUB });
  assert.equal(found.manifest.version, '9.9.9');
  assert.equal(await core.find({ current: '9.9.9', feed: `${base}/rel`, allow: LOCAL, key: PUB }), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-up-'));
  const file = path.join(dir, 'u.zip');
  await core.download(found.url, file, { ...found.manifest, allow: LOCAL });
  assert.equal(fs.readFileSync(file, 'utf8'), 'data');
  await assert.rejects(core.download(`${base}/bad`, path.join(dir, 'b.zip'), { ...found.manifest, allow: LOCAL }), /damaged/);
  assert.ok(!fs.existsSync(path.join(dir, 'b.zip')) && !fs.existsSync(path.join(dir, 'b.zip.part')));
  s.srv.close();
});

// The swap script, with a fake app: a .cmd that writes the "started" marker
// (the good version) or doesn't (a broken version).
function swap(newWorks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-swap-'));
  const app = path.join(root, 'app'), stage = path.join(root, 'stage'), marker = path.join(root, 'started.ok');
  fs.mkdirSync(app); fs.mkdirSync(stage);
  fs.writeFileSync(path.join(app, 'version.txt'), 'old');
  fs.writeFileSync(path.join(app, 'run.cmd'), '@echo off\r\nexit 0\r\n');
  fs.writeFileSync(path.join(stage, 'version.txt'), 'new');
  // cmd splits --update-marker="path" at '=', so the path is %3
  fs.writeFileSync(path.join(stage, 'run.cmd'), newWorks ? '@echo off\r\nif not "%~3"=="" echo ok> "%~3"\r\n' : '@echo off\r\nexit 0\r\n');
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'src', 'update-swap.ps1'),
    '-AppDir', app, '-Stage', stage, '-Exe', 'run.cmd', '-Marker', marker, '-AppPid', '999999', '-Log', path.join(root, 'log.txt'), '-WaitSeconds', '4'], { encoding: 'utf8', timeout: 60000 });
  return { code: r.status, version: fs.readFileSync(path.join(app, 'version.txt'), 'utf8'), log: fs.readFileSync(path.join(root, 'log.txt'), 'utf8'), backup: fs.existsSync(path.join(`${app}.previous`, 'version.txt')) };
}

test('swap installs a version that starts', { skip: process.platform !== 'win32' }, () => {
  const r = swap(true);
  assert.equal(r.code, 0, r.log);
  assert.equal(r.version, 'new');
  assert.ok(r.backup);
});

test('swap puts the old version back when the new one does not start', { skip: process.platform !== 'win32' }, () => {
  const r = swap(false);
  assert.equal(r.code, 2, r.log);
  assert.equal(r.version, 'old');
  assert.match(r.log, /rolled back/);
});
