// Pins WebRTC to the one network path the session was authenticated on, so LAN,
// VPN and public addresses are never advertised and no .local name is looked up.
const net = require('net');
const cleanIp = (ip) => String(ip || '').replace(/^::ffff:/, '').toLowerCase();

// Returns a safe candidate line, or null. mDNS names (what plain browsers send)
// are replaced by the address that browser actually connected from.
function pinCandidate(line, allowedIp) {
  if (typeof line !== 'string' || line.length > 512 || /[\r\n]/.test(line)) return null;
  const f = line.replace(/^a=/, '').split(' ');
  if (f.length < 8 || !/^candidate:/.test(f[0]) || String(f[2]).toLowerCase() !== 'udp') return null;
  const port = Number(f[5]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || f[6] !== 'typ' || f[7] !== 'host') return null;
  if (/\.local$/i.test(f[4])) f[4] = allowedIp;
  else if (!net.isIP(f[4]) || cleanIp(f[4]) !== allowedIp) return null;
  for (let i = 8; i < f.length - 1; i++) if (f[i] === 'raddr' || f[i] === 'rport') { f.splice(i, 2); i--; }
  return f.join(' ');
}

function pinSdp(sdp, allowedIp) {
  return String(sdp).split(/\r?\n/).flatMap((l) => {
    if (l.startsWith('a=candidate:')) { const c = pinCandidate(l, allowedIp); return c ? [`a=${c}`] : []; }
    if (/^a=(remote-candidates|rtcp):/.test(l)) return [];
    if (l.startsWith('c=')) return ['c=IN IP4 0.0.0.0'];
    return [l];
  }).join('\r\n');
}

// Applies the pin to a signaling message. Returns null when it must be dropped.
function pinSignal(m, allowedIp) {
  const ip = cleanIp(allowedIp);
  if (m.t === 'ice') {
    const c = m.c && pinCandidate(m.c.candidate, ip);
    return c ? { ...m, c: { candidate: c, sdpMid: m.c.sdpMid, sdpMLineIndex: m.c.sdpMLineIndex } } : null;
  }
  if (m.t === 'offer' || m.t === 'answer') {
    if (typeof m.sdp !== 'string' || m.sdp.length > 200000) return null;
    return { ...m, sdp: pinSdp(m.sdp, ip) };
  }
  return m;
}

module.exports = { pinCandidate, pinSdp, pinSignal, cleanIp };
