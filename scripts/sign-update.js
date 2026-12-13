// Signs a release so installed copies accept it as an update.
//   node scripts/sign-update.js --init        create the signing key (once) and print its public half
//   node scripts/sign-update.js <version>     sign dist/viewerteam-<version>-win.zip
// The private key stays in your user folder, never in the repo. Without it,
// nobody (including a copy of this repo) can make an update the app accepts.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const KEY = path.join(os.homedir(), '.viewerteam', 'update-signing.pem');
const arg = process.argv[2];

if (arg === '--init') {
  if (fs.existsSync(KEY)) { console.error(`A key already exists at ${KEY}. Not replacing it.`); process.exit(1); }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(KEY), { recursive: true });
  fs.writeFileSync(KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log(publicKey.export({ type: 'spki', format: 'pem' }).trim());
  process.exit(0);
}

const version = arg;
if (!/^\d+\.\d+\.\d+$/.test(version || '')) { console.error('usage: node scripts/sign-update.js <version> | --init'); process.exit(1); }
const dist = path.join(__dirname, '..', 'dist');
const src = path.join(dist, `viewerteam-${version}-win.zip`);
const file = `viewerteam-${version}-update.zip`; // its own name, so nothing else can upload over it
fs.copyFileSync(src, path.join(dist, file));
const data = fs.readFileSync(path.join(dist, file));
const manifest = JSON.stringify({ app: 'viewerteam', version, file, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
const sig = crypto.sign(null, Buffer.from(manifest), crypto.createPrivateKey(fs.readFileSync(KEY)));
fs.writeFileSync(path.join(dist, `viewerteam-${version}-update.json`), manifest);
fs.writeFileSync(path.join(dist, `viewerteam-${version}-update.sig`), sig.toString('base64'));
console.log(`signed ${file}: ${manifest}`);
