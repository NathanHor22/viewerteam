// Persistent settings, stored as JSON in the user's app data folder. Passwords
// are encrypted with the Windows account key (DPAPI) when it's available.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');

const DEFAULTS = {
  hosting: true,            // allow this PC to be controlled
  port: 8765,
  quality: 'balanced',      // smooth | balanced | sharp | low
  displayId: null,          // null = primary display
  source: '',               // what to share: '' / screen:<id> / window:<id> / camera:<name>
  sound: 'system',          // off | system | mic:<name>
  trustTailnet: true,       // your own Tailscale devices connect without a password
  lanAccess: false,         // also listen on the local network, not only Tailscale
  clipboardSync: true,      // let viewers read and write this PC's clipboard
  streamMode: false,        // hide account, names and addresses in the dashboard
  password: null,           // generated on first run
  peerPasswords: {},        // passwords remembered for other hosts, by IP
  autostartAsked: false,
};
const SECRET = ['password', 'peerPasswords'];
const VALID = {
  port: (v) => Number.isInteger(v) && v >= 1024 && v <= 65535,
  quality: (v) => ['smooth', 'balanced', 'sharp', 'low'].includes(v),
  displayId: (v) => v === null || typeof v === 'string',
  source: (v) => typeof v === 'string' && v.length <= 300,
  sound: (v) => typeof v === 'string' && v.length <= 300,
  password: (v) => typeof v === 'string' && v.length >= 8,
  peerPasswords: (v) => !!v && typeof v === 'object',
};
const valid = (k, v) => (VALID[k] ? VALID[k](v) : typeof v === typeof DEFAULTS[k]);
const newPassword = () => crypto.randomBytes(12).toString('base64url');

let file;
let data;

function load() {
  file = path.join(app.getPath('userData'), 'settings.json');
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) {
    if (e.code !== 'ENOENT') { try { fs.copyFileSync(file, `${file}.bad`); } catch { /* best effort */ } }
  }
  if (raw.secrets) {
    try { Object.assign(raw, JSON.parse(safeStorage.decryptString(Buffer.from(raw.secrets, 'base64')))); } catch { /* other account: new password */ }
  }
  data = { ...DEFAULTS };
  if (raw.audio === false && !('sound' in raw)) raw.sound = 'off'; // older versions: a sound switch
  for (const k of Object.keys(DEFAULTS)) if (k in raw && valid(k, raw[k])) data[k] = raw[k];
  if (!data.password) data.password = newPassword();
  save(); // also encrypts passwords saved by older versions
  return data;
}

function save() {
  const out = { ...data };
  if (safeStorage.isEncryptionAvailable()) {
    const secrets = {};
    for (const k of SECRET) { secrets[k] = out[k]; delete out[k]; }
    out.secrets = safeStorage.encryptString(JSON.stringify(secrets)).toString('base64');
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file); // never leaves a half-written file
  } catch (e) { console.warn('settings not saved:', e.message); }
}

function get() { return data; }

function set(key, value) {
  if (!Object.hasOwn(DEFAULTS, key)) throw new Error(`unknown setting ${key}`);
  if (!valid(key, value)) throw new Error(`bad value for ${key}`);
  data[key] = value;
  save();
  return data;
}

module.exports = { load, get, set, save, newPassword };
