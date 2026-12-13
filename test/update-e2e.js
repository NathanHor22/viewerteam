// End-to-end update test with the real built app: node test/update-e2e.js <oldAppDir> <newFeedDir> <newVersion>
// Runs a separate copy (own data folder, not hosting), serves a local release feed,
// and waits for the copy to update itself. Never touches the installed app.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const [oldDir, feedDir, version] = process.argv.slice(2);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-e2e-'));
const app = path.join(root, 'app'), data = path.join(root, 'data');
const rc = require('child_process').spawnSync('robocopy', [oldDir, app, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { stdio: 'ignore' }).status;
if (rc >= 8) throw new Error(`robocopy failed (${rc})`); // robocopy: below 8 means success
fs.mkdirSync(data, { recursive: true });
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ hosting: false, autostartAsked: true, port: 18799 }));
const exe = path.join(app, 'viewerteam.exe');
const ver = () => execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim();
const running = () => execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-Process viewerteam -ea 0 | Where-Object Path -eq '${exe}').Count`], { encoding: 'utf8' }).trim() !== '0';

const files = fs.readdirSync(feedDir).filter((f) => f.includes(`-${version}-update.`));
const srv = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${srv.address().port}`;
  if (req.url === '/latest') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ tag_name: `v${version}`, body: 'test', assets: files.map((f) => ({ name: f, browser_download_url: `${base}/f/${f}` })) }));
    return;
  }
  const f = decodeURIComponent(req.url.replace(/^\/f\//, ''));
  if (!files.includes(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200);
  fs.createReadStream(path.join(feedDir, f)).pipe(res);
});

srv.listen(0, '127.0.0.1', async () => {
  const before = ver();
  console.log('installed copy version', before);
  const env = { ...process.env, LOCALDESK_UPDATE_FEED: `http://127.0.0.1:${srv.address().port}/latest`, LOCALDESK_UPDATE_AUTO: '1' };
  spawn(exe, ['--hidden', `--user-data-dir=${data}`], { env, detached: true, stdio: 'ignore' }).unref();
  const t = Date.now();
  let after = before;
  while (Date.now() - t < 240000) {
    await new Promise((r) => setTimeout(r, 2000));
    try { after = ver(); } catch { continue; }
    if (after.startsWith(version) && fs.existsSync(path.join(data, 'updates', 'started.ok')) && running()) break;
  }
  const log = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return '(none)'; } };
  console.log('update.log:\n' + log(path.join(data, 'updates', 'update.log')));
  console.log('connection.log:\n' + log(path.join(data, 'connection.log')));
  const ok = after.startsWith(version) && running();
  console.log(ok ? `RESULT updated ${before} -> ${after} in ${Math.round((Date.now() - t) / 1000)} s and running` : `RESULT FAILED (version ${after}, running ${running()})`);
  execFileSync('powershell', ['-NoProfile', '-Command', `Get-Process viewerteam -ea 0 | Where-Object Path -eq '${exe}' | Stop-Process -Force`]);
  srv.close();
  setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* still closing */ } process.exit(ok ? 0 : 1); }, 1500);
});
