// Persistent settings, stored as JSON in the user's app data folder.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const DEFAULTS = {
  hosting: true,            // allow this PC to be controlled
  port: 8765,
  quality: 'balanced',      // sharp | balanced | low
  displayId: null,          // null = primary display
  audio: false,             // stream system audio
  trustTailnet: true,       // your own Tailscale devices connect without a password
  lanAccess: false,         // also listen on the local network, not only Tailscale
  password: null,           // generated on first run
  peerPasswords: {},        // passwords remembered for other hosts, by IP
  autostartAsked: false,
};

let file;
let data;

function load() {
  file = path.join(app.getPath('userData'), 'settings.json');
  try {
    data = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    data = { ...DEFAULTS };
  }
  if (!data.password) {
    data.password = crypto.randomBytes(6).toString('base64url');
    save();
  }
  return data;
}

function save() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function get() { return data; }

function set(key, value) {
  if (!(key in DEFAULTS)) throw new Error(`unknown setting ${key}`);
  data[key] = value;
  save();
  return data;
}

module.exports = { load, get, set, save };
