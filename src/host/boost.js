// While someone is connected, stop Windows from slowing this app down because it
// has no visible window, and let input and networking go ahead of heavy programs.
const { app } = require('electron');
const os = require('os');

let api = null;
function load() {
  if (api !== null || process.platform !== 'win32') return api;
  try {
    const koffi = require('koffi');
    const k = koffi.load('kernel32.dll');
    const STATE = koffi.struct('LD_POWER_THROTTLING', { Version: 'uint32_t', ControlMask: 'uint32_t', StateMask: 'uint32_t' });
    api = {
      open: k.func('OpenProcess', 'void *', ['uint32_t', 'int32_t', 'uint32_t']),
      close: k.func('CloseHandle', 'int32_t', ['void *']),
      set: k.func('SetProcessInformation', 'int32_t', ['void *', 'int32_t', koffi.pointer(STATE), 'uint32_t']),
    };
  } catch { api = false; }
  return api;
}

function unthrottle(pid, on) {
  const a = load();
  if (!a) return false;
  const h = a.open(0x0200, 0, pid); // PROCESS_SET_INFORMATION
  if (!h) return false;
  // 4 = ProcessPowerThrottling, mask 5 = execution speed + timer resolution.
  // Older Windows knows only execution speed.
  const ok = [5, 1].some((m) => a.set(h, 4, { Version: 1, ControlMask: on ? m : 0, StateMask: 0 }, 12));
  a.close(h);
  return ok;
}

let active = false, timer = null;
function apply() {
  let done = 0;
  for (const m of app.getAppMetrics()) {
    try { if (unthrottle(m.pid, active)) done++; } catch { /* process just ended */ }
    if (m.type === 'Browser' || m.type === 'GPU' || /network/i.test(m.serviceName || m.name || '')) {
      try { os.setPriority(m.pid, active ? os.constants.priority.PRIORITY_ABOVE_NORMAL : os.constants.priority.PRIORITY_NORMAL); } catch { /* not allowed */ }
    }
  }
  return done;
}

module.exports = function boost(on) {
  if (on === active) return;
  active = on;
  clearInterval(timer);
  apply();
  if (on) timer = setInterval(apply, 5000); // processes start and restart
};
module.exports.apply = apply;
