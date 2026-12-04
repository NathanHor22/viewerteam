// Windows lets a program click and type only into windows running with the same
// or lower rights. These checks tell whether this app runs as administrator and
// whether the window in front does, so a viewer can be told why input is ignored.
let api = null;
function load() {
  if (api !== null || process.platform !== 'win32') return api;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll'), kernel32 = koffi.load('kernel32.dll');
    const advapi32 = koffi.load('advapi32.dll'), shell32 = koffi.load('shell32.dll');
    api = {
      isAdmin: shell32.func('IsUserAnAdmin', 'int32_t', []),
      foreground: user32.func('GetForegroundWindow', 'void *', []),
      windowPid: user32.func('GetWindowThreadProcessId', 'uint32_t', ['void *', koffi.out(koffi.pointer('uint32_t'))]),
      open: kernel32.func('OpenProcess', 'void *', ['uint32_t', 'int32_t', 'uint32_t']),
      close: kernel32.func('CloseHandle', 'int32_t', ['void *']),
      openToken: advapi32.func('OpenProcessToken', 'int32_t', ['void *', 'uint32_t', koffi.out(koffi.pointer('void *'))]),
      tokenInfo: advapi32.func('GetTokenInformation', 'int32_t', ['void *', 'int32_t', koffi.out(koffi.pointer('uint32_t')), 'uint32_t', koffi.out(koffi.pointer('uint32_t'))]),
    };
  } catch { api = false; }
  return api;
}

let elevated = null;
function isElevated() {
  if (elevated === null) { const a = load(); elevated = !!(a && a.isAdmin()); }
  return elevated;
}

// true when the window in front runs as administrator (unknown counts as no).
function foregroundElevated() {
  const a = load();
  if (!a) return false;
  try {
    const hwnd = a.foreground();
    if (!hwnd) return false;
    const pid = [0];
    a.windowPid(hwnd, pid);
    if (!pid[0]) return false;
    const h = a.open(0x1000, 0, pid[0]); // PROCESS_QUERY_LIMITED_INFORMATION
    if (!h) return false;
    try {
      const tok = [null];
      if (!a.openToken(h, 0x0008, tok) || !tok[0]) return false; // TOKEN_QUERY
      try {
        const v = [0], len = [0];
        return !!a.tokenInfo(tok[0], 20, v, 4, len) && v[0] !== 0; // TokenElevation
      } finally { a.close(tok[0]); }
    } finally { a.close(h); }
  } catch { return false; }
}

// Input into an administrator window from a normal app is silently dropped.
const blocked = () => process.platform === 'win32' && !isElevated() && foregroundElevated();

module.exports = { isElevated, foregroundElevated, blocked };
