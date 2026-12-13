// Runs in a hidden window. Captures the screen once and streams it to each
// viewer over its own WebRTC connection, preferring hardware H.264.
const bridge = window.capture;

// 'motion' skips WebRTC's slow screen-share mode; 'detail' favours sharp text.
const PRESETS = {
  smooth:   { maxBitrate: 60_000_000, fps: 240, scale: 1,   degradation: 'maintain-framerate',  hint: 'motion' },
  balanced: { maxBitrate: 30_000_000, fps: 120, scale: 1,   degradation: 'balanced',            hint: 'motion' },
  sharp:    { maxBitrate: 30_000_000, fps: 60,  scale: 1,   degradation: 'maintain-resolution', hint: 'detail' },
  low:      { maxBitrate: 2_500_000,  fps: 30,  scale: 1.5, degradation: 'maintain-framerate',  hint: 'motion' },
};
const STEPS = [240, 165, 144, 120, 90, 75, 60, 45, 30];
const SHRINK = [1, 1.25, 1.5, 2]; // last resort: a smaller picture
const MAX_FPS = 240;

const peers = new Map(); // id -> peer
let stream = null, streamPromise = null, wantSource = 0, captureFps = 60;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const preset = (p) => (Object.hasOwn(PRESETS, p.quality) ? PRESETS[p.quality] : PRESETS.balanced);

// Match the monitor's refresh rate. Capturing faster than the screens involved can
// show looks better on paper, but backs up the viewer and causes visible stalls.
// Small CPUs spend too much on capture itself, so they stop at 60.
const WEAK = (navigator.hardwareConcurrency || 8) <= 4;
const targetFps = (hz) => Math.min(WEAK ? 60 : MAX_FPS, Math.max(30, Math.round(hz || 60)));
const wantFps = (peer) => Math.min(preset(peer).fps, captureFps, peer.hz);

async function getStream() {
  if (stream) return stream;
  if (!streamPromise) {
    const gen = wantSource;
    const p = (async () => {
      const cfg = await bridge.config();
      captureFps = targetFps(cfg.hz);
      let s;
      if (cfg.camera) {
        // A camera or USB capture device (an ESP32 that shows up as a webcam, a capture card…).
        s = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: await deviceId('videoinput', cfg.camera) }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } } });
        captureFps = Math.round(s.getVideoTracks()[0].getSettings().frameRate || 30);
      } else {
        s = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: captureFps, max: captureFps }, cursor: 'always' },
          audio: cfg.sound === 'system',
        });
      }
      if (cfg.mic) {
        try {
          // Sound from an input device, untouched: no echo cancelling, noise removal or volume levelling.
          const a = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: await deviceId('audioinput', cfg.mic) }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, sampleRate: 48000 } });
          for (const t of a.getAudioTracks()) s.addTrack(t);
        } catch (e) { for (const id of peers.keys()) bridge.signal(id, { t: 'notice', text: `Sound input “${cfg.mic}” isn’t available.` }); console.warn('mic', e); }
      }
      for (const t of s.getAudioTracks()) t.contentHint = 'music';
      if (gen !== wantSource) { s.getTracks().forEach((t) => t.stop()); throw new Error('source changed'); }
      stream = s;
      for (const t of s.getTracks()) t.addEventListener('ended', () => { if (stream === s) restartSource().catch(() => {}); });
      return s;
    })();
    streamPromise = p.finally(() => { streamPromise = null; });
  }
  return streamPromise;
}

// Keeps trying (lock screen, display being re-plugged) while anyone is waiting.
// Device ids differ between apps, so devices are chosen by name.
async function deviceId(kind, name) {
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === kind);
  const d = all.find((x) => x.label === name) || all.find((x) => x.label.startsWith(name));
  if (!d) throw new Error(`“${name}” is not connected`);
  return d.deviceId;
}

async function reportDevices() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const names = (kind) => [...new Set(all.filter((d) => d.kind === kind && d.label && d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => d.label))];
    bridge.devices({ cameras: names('videoinput'), mics: names('audioinput') });
  } catch (e) { console.warn('devices', e); }
}
navigator.mediaDevices.addEventListener('devicechange', reportDevices);
reportDevices();

async function getStreamRetry() {
  for (let n = 0; ; n++) {
    try { return await getStream(); } catch (e) {
      console.warn('capture', e);
      if (peers.size === 0) return null;
      if (n === 1) for (const id of peers.keys()) bridge.signal(id, { t: 'notice', text: /not connected/.test(e.message) ? `Waiting: ${e.message}` : 'Waiting for the remote screen…' });
      await sleep(Math.min(3000, 250 * (n + 1)));
    }
  }
}

function stopStreamIfIdle() {
  if (peers.size === 0 && stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
}

function preferCodec(transceiver, noHw) {
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps || !transceiver.setCodecPreferences) return;
  const rank = (c) => {
    if (noHw && c.mimeType === 'video/VP8') return -1; // always encoded in software
    if (c.mimeType === 'video/H264') return /packetization-mode=1/.test(c.sdpFmtpLine || '') ? 0 : 1;
    if (c.mimeType === 'video/VP9') return 2;
    if (c.mimeType === 'video/VP8') return 3;
    return 4;
  };
  try { transceiver.setCodecPreferences([...caps.codecs].sort((a, b) => rank(a) - rank(b))); } catch (e) { console.warn(e); }
}

// Start the bandwidth estimate high instead of ramping up from ~300 kbps. No
// minimum: forcing one on a bad link is what turns slowness into a drop.
function boostBitrate(sdp) {
  const opus = (sdp.match(/a=rtpmap:(\d+) opus\/48000/i) || [])[1];
  if (opus) {
    sdp = sdp.replace(new RegExp(`^(a=fmtp:${opus} [^\r\n]*)`, 'm'), (line) => {
      const set = { stereo: 1, 'sprop-stereo': 1, maxaveragebitrate: 256000, usedtx: 0, useinbandfec: 1 };
      for (const k of Object.keys(set)) line = line.replace(new RegExp(`;?${k}=[^;]*`), '');
      return line + Object.entries(set).map(([k, v]) => `;${k}=${v}`).join('');
    });
  }
  return sdp.split(/(?=^m=)/m).map((section) => (!section.startsWith('m=video') ? section
    : section.replace(/^(a=fmtp:\d+ [^\r\n]*)/gm, (line) => (/x-google-start-bitrate|apt=/.test(line) ? line : `${line};x-google-start-bitrate=6000`)))).join('');
}

async function applyQuality(peer) {
  const p = preset(peer);
  const params = peer.sender.getParameters();
  if (!params.encodings || !params.encodings.length) return;
  Object.assign(params.encodings[0], {
    maxBitrate: peer.soft ? Math.min(p.maxBitrate, 8_000_000) : p.maxBitrate,
    maxFramerate: Math.min(wantFps(peer), peer.cap), scaleResolutionDownBy: p.scale * SHRINK[peer.shrink],
    priority: 'high', networkPriority: 'high',
  });
  params.degradationPreference = p.degradation;
  try { await peer.sender.setParameters(params); } catch (e) { console.warn('setParameters', e); }
  if (peer.sender.track && peer.sender.track.contentHint !== p.hint) peer.sender.track.contentHint = p.hint;
}

// Each viewer gets its own copy of the track, so one viewer's quality mode
// doesn't change another's.
const stopTracks = (peer) => { for (const t of peer.tracks) t.stop(); peer.tracks = []; };
function takeTracks(peer, s) {
  stopTracks(peer);
  peer.tracks = s.getTracks().map((t) => t.clone());
  for (const t of peer.tracks) if (t.kind === 'video') t.contentHint = preset(peer).hint;
  return new MediaStream(peer.tracks);
}

function closePc(peer) {
  if (!peer.pc) return;
  peer.pc.onconnectionstatechange = null;
  peer.pc.onicecandidate = null;
  peer.pc.close();
  peer.pc = null;
}

async function build(peer) {
  const run = ++peer.builds;
  const s = await getStreamRetry();
  if (!s || peers.get(peer.id) !== peer) { stopStreamIfIdle(); return; }
  if (run !== peer.builds) return; // a newer rebuild took over
  clearTimeout(peer.timer);
  closePc(peer);
  const ms = takeTracks(peer, s);
  const epoch = ++peer.epoch;
  peer.builtAt = performance.now();
  peer.stuck = 0;
  const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' }); // Tailscale handles reachability
  peer.pc = pc;
  peer.last = null;
  const tv = pc.addTransceiver(ms.getVideoTracks()[0], { direction: 'sendonly', streams: [ms] });
  preferCodec(tv, peer.noHw);
  peer.sender = tv.sender;
  peer.audio = null;
  for (const a of ms.getAudioTracks()) peer.audio = pc.addTransceiver(a, { direction: 'sendonly', streams: [ms] }).sender;

  // Only the newest pointer position matters: on a busy PC a queue of old ones
  // is what makes control lag behind.
  const dc = pc.createDataChannel('moves', { ordered: false, maxRetransmits: 0 });
  let move = null, at = '';
  dc.onmessage = (e) => {
    if (typeof e.data !== 'string' || e.data.length > 200) return;
    try {
      const m = JSON.parse(e.data);
      if (!m || m.t !== 'move' || (move && m.s <= move.s)) return;
      if (at !== (at = `${m.x},${m.y}`)) peer.moves++;
      if (!move) setTimeout(() => { const last = move; move = null; bridge.input(peer.id, last); }, 4);
      move = m;
    } catch { /* ignore */ }
  };
  // Clicks and keys also travel over the media connection, so they keep working
  // while the control socket is stuck or reconnecting.
  const INPUT = new Set(['down', 'up', 'wheel', 'kd', 'ku', 'combo', 'type']);
  const ic = pc.createDataChannel('input', { ordered: true });
  ic.onmessage = (e) => {
    if (typeof e.data !== 'string' || e.data.length > 40000) return;
    try { const m = JSON.parse(e.data); if (m && INPUT.has(m.t)) bridge.input(peer.id, m); } catch { /* ignore */ }
  };
  pc.onicecandidate = (e) => { if (e.candidate) bridge.signal(peer.id, { t: 'ice', e: epoch, c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => onState(peer, pc);
  await offer(peer, pc, true);
}

async function offer(peer, pc, fresh) {
  clearTimeout(peer.timer);
  peer.timer = setTimeout(() => recover(peer, pc), Math.min(24000, 9000 + 5000 * peer.tries)); // answer or packets got lost; a slow PC gets longer each time
  await pc.setLocalDescription(await pc.createOffer({ iceRestart: !fresh }));
  if (peer.pc === pc) bridge.signal(peer.id, { t: 'offer', e: peer.epoch, fresh, sdp: pc.localDescription.sdp });
}

function onState(peer, pc) {
  if (peer.pc !== pc) return;
  const st = pc.connectionState;
  if (st === 'connected') { clearTimeout(peer.timer); peer.tries = 0; applyQuality(peer); }
  else if (st === 'disconnected') { clearTimeout(peer.timer); peer.timer = setTimeout(() => recover(peer, pc), 1500); }
  else if (st === 'failed') recover(peer, pc);
}

// First an ICE restart, which keeps the encoder running; then a full rebuild.
function recover(peer, pc) {
  clearTimeout(peer.timer);
  if (peers.get(peer.id) !== peer || peer.pc !== pc || (pc && pc.connectionState === 'connected')) return;
  if (!peer.v2) { bridge.signal(peer.id, { t: 'restart' }); return; }
  peer.tries++;
  const job = pc && peer.tries <= 1 && pc.signalingState === 'stable' ? offer(peer, pc, false) : build(peer);
  job.catch((e) => {
    console.warn('recover', e);
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => recover(peer, peer.pc), Math.min(5000, 500 * peer.tries));
  });
}

async function join({ id, quality, v2, hz }) {
  if (peers.has(id)) return;
  const peer = { id, quality, v2, hz: hz || MAX_FPS, behind: false, pc: null, sender: null, audio: null, tracks: [], epoch: 0, builds: 0, tries: 0, cap: WEAK ? 30 : MAX_FPS, shrink: 0, soft: false, need: 8, bad: 0, good: 0, stuck: 0, dead: 0, moves: 0, probing: false, noHw: false, jammedAt: -1e9, builtAt: 0, last: null, timer: null };
  peers.set(id, peer);
  try { await build(peer); } catch (e) {
    console.warn('join', e);
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => recover(peer, peer.pc), 1000);
  }
}

function leave({ id }) {
  const peer = peers.get(id);
  if (!peer) return;
  clearTimeout(peer.timer);
  peers.delete(id);
  closePc(peer);
  stopTracks(peer);
  stopStreamIfIdle();
}

async function onSignal({ id, msg }) {
  const peer = peers.get(id);
  if (!peer) return;
  if (msg.t === 'renegotiate') {
    // Both ends may notice the same drop. Starting over mid-attempt only makes a
    // slow PC slower, so let a young attempt finish.
    if (peer.pc && peer.pc.connectionState === 'connecting' && performance.now() - peer.builtAt < 6000) return;
    if (msg.fresh || !peer.pc || peer.pc.connectionState !== 'connected') await build(peer);
    return;
  }
  if (msg.t === 'fb') { if (msg.received > 20 && msg.decoded < msg.received * 0.8) peer.behind = true; return; }
  if (msg.t === 'quality') {
    if (!Object.hasOwn(PRESETS, msg.quality)) return;
    peer.quality = msg.quality;
    Object.assign(peer, { cap: MAX_FPS, shrink: 0, need: 8 });
    if (peer.sender) await applyQuality(peer);
    return;
  }
  if (!peer.pc || (msg.e !== undefined && msg.e !== peer.epoch)) return; // from before a rebuild
  if (msg.t === 'answer') {
    if (peer.pc.signalingState === 'have-local-offer') await peer.pc.setRemoteDescription({ type: 'answer', sdp: boostBitrate(msg.sdp) });
  } else if (msg.t === 'ice' && msg.c) await peer.pc.addIceCandidate(msg.c).catch(() => {});
}

// Display or audio setting changed, or capture ended: swap the source without
// dropping viewers.
async function restartSource() {
  wantSource++;
  if (stream) { const s = stream; stream = null; s.getTracks().forEach((t) => t.stop()); }
  if (peers.size === 0) return;
  const s = await getStreamRetry();
  if (!s) return;
  for (const peer of peers.values()) {
    if (!peer.pc || !peer.sender) continue;
    try {
      if (!!s.getAudioTracks()[0] !== !!peer.audio) { await build(peer); continue; }
      const ms = takeTracks(peer, s);
      await peer.sender.replaceTrack(ms.getVideoTracks()[0]);
      if (peer.audio) await peer.audio.replaceTrack(ms.getAudioTracks()[0]);
      await applyQuality(peer);
    } catch { await build(peer).catch(() => {}); }
  }
}

// Lower this viewer's frame rate when the link or encoder can't keep up, and
// raise it again slowly once it has been clean for a while.
function govern(peer, o, remote) {
  const want = wantFps(peer);
  const now = Math.min(want, peer.cap);
  const frames = peer.last ? o.framesEncoded - peer.last.frames : 0;
  const enc = frames > 0 ? (o.totalEncodeTime - peer.last.enc) / frames : 0;
  const soft = /openh264|libvpx|libaom/i.test(o.encoderImplementation || '');
  if (soft !== peer.soft) { peer.soft = soft; if (soft) peer.cap = Math.min(peer.cap, 30); applyQuality(peer); }
  // Hardware encoders pipeline several frames, so only count clear overload. A
  // software one must leave room for everything else running on the PC.
  const slow = enc > (soft ? 0.5 / now : Math.max(0.02, 4 / now)) || o.qualityLimitationReason === 'cpu';
  const lossy = remote && remote.fractionLost > 0.05;
  const behind = peer.behind; // the viewer can't decode what it receives
  peer.behind = false;
  if (slow || lossy || behind) { peer.bad++; peer.good = 0; } else { peer.good++; peer.bad = 0; }
  if (peer.bad >= 2) {
    peer.bad = 0;
    peer.need = Math.min(64, peer.need * 2); // don't keep retrying what just failed
    const next = STEPS.find((s) => s < now);
    if (next) peer.cap = next;
    else if ((slow || behind) && peer.shrink < SHRINK.length - 1) peer.shrink++;
    else return;
    applyQuality(peer);
  } else if (peer.good >= peer.need && (peer.shrink || peer.cap < want)) {
    peer.good = 0;
    if (peer.shrink) peer.shrink--;
    else if (soft && peer.cap >= 60) return;
    else peer.cap = [...STEPS].reverse().find((s) => s > peer.cap) || MAX_FPS;
    applyQuality(peer);
  }
}

// Counts frames the source really delivers, independent of any encoder.
async function probeSource(ms) {
  if (!stream) return 0;
  const track = stream.getVideoTracks()[0].clone();
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
  const timer = setTimeout(() => { track.stop(); reader.cancel().catch(() => {}); }, ms);
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      value.close();
      if (++n >= 8) break;
    }
  } catch { /* ended */ }
  clearTimeout(timer);
  track.stop();
  reader.cancel().catch(() => {});
  return n;
}

// Connected, yet the picture is frozen. Either the encoder jammed (frames arrive,
// none leave) or capture died (the pointer moves, nothing arrives). A still screen
// is neither.
let lastRestart = -1e9, lastReset = -1e9;
async function watchPicture(peer, o) {
  const pc = peer.pc, made = peer.last ? o.framesEncoded - peer.last.frames : 1;
  const moving = peer.moves > 10;
  peer.moves = 0;
  if (made > 0) { peer.stuck = 0; peer.dead = 0; return; }
  if (peer.probing) return;
  peer.probing = true;
  try {
    const fed = await probeSource(1200);
    if (peer.pc !== pc || pc.connectionState !== 'connected') return;
    peer.stuck = fed >= 8 ? peer.stuck + 1 : 0;
    peer.dead = fed === 0 && moving ? peer.dead + 1 : 0;
  } finally { peer.probing = false; }
  const now = performance.now();
  if (peer.stuck >= 2) {
    // A jam that comes straight back means this hardware encoder can't be relied
    // on: use the software one for the rest of the session.
    peer.noHw = peer.noHw || now - peer.jammedAt < 60000;
    peer.jammedAt = now;
    peer.stuck = 0;
    console.warn(`encoder jammed, restarting${peer.noHw ? ' in software' : ''}`);
    await build(peer);
  } else if (peer.dead >= 3 && now - lastRestart < 60000) {
    // A fresh capture didn't help either: the graphics process itself is hung.
    peer.dead = 0;
    if (now - lastReset < 60000) return;
    lastReset = now;
    console.warn('graphics hung, restarting it');
    bridge.resetGpu();
  } else if (peer.dead >= 3) {
    peer.dead = 0;
    lastRestart = now;
    console.warn('capture stopped, restarting');
    await restartSource();
  }
}

// Report encoder, fps and bitrate so the dashboard can show what's happening.
setInterval(async () => {
  const out = [];
  for (const [id, peer] of [...peers]) {
    if (!peer.pc || !peer.sender) continue;
    try {
      const stats = await peer.pc.getStats();
      let o = null, pair = null, remote = null;
      stats.forEach((r) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') o = r;
        if (r.type === 'remote-inbound-rtp' && r.kind === 'video') remote = r;
        if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
      });
      if (!o) continue;
      const codec = o.codecId ? stats.get(o.codecId) : null;
      const kbps = peer.last ? ((o.bytesSent - peer.last.bytes) * 8) / (o.timestamp - peer.last.t) : 0;
      if (peer.pc && peer.pc.connectionState === 'connected') { govern(peer, o, remote); watchPicture(peer, o).catch((e) => console.warn('watch', e)); }
      peer.last = { t: o.timestamp, bytes: o.bytesSent, frames: o.framesEncoded || 0, enc: o.totalEncodeTime || 0 };
      out.push({
        id,
        fps: Math.round(o.framesPerSecond || 0),
        maxFps: Math.min(wantFps(peer), peer.cap),
        width: o.frameWidth, height: o.frameHeight,
        mbps: +(kbps / 1000).toFixed(1),
        encoder: o.encoderImplementation || '',
        hardware: !!o.powerEfficientEncoder,
        codec: codec ? codec.mimeType.replace('video/', '') : '',
        rttMs: pair && pair.currentRoundTripTime ? Math.round(pair.currentRoundTripTime * 1000) : null,
        loss: remote ? +((remote.fractionLost || 0) * 100).toFixed(1) : 0,
        limit: o.qualityLimitationReason,
        quality: peer.quality,
      });
    } catch { /* peer closed mid-read */ }
  }
  bridge.stats(out);
}, 2000);

bridge.on('join', join);
bridge.on('leave', leave);
bridge.on('signal', (d) => onSignal(d).catch((e) => console.warn('signal', e)));
bridge.on('notice', (text) => { for (const id of peers.keys()) bridge.signal(id, { t: 'notice', text: String(text) }); });
bridge.on('restart-source', () => restartSource().catch((e) => console.warn('restart', e)));
bridge.ready();
