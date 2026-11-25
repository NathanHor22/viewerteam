// Runs in a hidden window. Captures the screen once and streams it to each
// viewer over its own WebRTC connection, preferring hardware H.264.
const bridge = window.capture;

const PRESETS = {
  sharp:    { maxBitrate: 20_000_000, maxFramerate: 30, scale: 1,   degradation: 'maintain-resolution', hint: 'detail' },
  balanced: { maxBitrate: 10_000_000, maxFramerate: 60, scale: 1,   degradation: 'maintain-resolution', hint: 'detail' },
  low:      { maxBitrate: 2_500_000,  maxFramerate: 30, scale: 1.5, degradation: 'maintain-framerate',  hint: 'motion' },
};

const peers = new Map(); // id -> { pc, sender, quality, last }
let stream = null;
let streamPromise = null;

async function getStream() {
  if (stream) return stream;
  if (!streamPromise) {
    streamPromise = (async () => {
      const cfg = await bridge.config();
      const s = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 60, max: 60 }, cursor: 'always' },
        audio: !!cfg.audio,
      });
      stream = s;
      s.getVideoTracks()[0].addEventListener('ended', () => { stream = null; });
      return s;
    })().finally(() => { streamPromise = null; });
  }
  return streamPromise;
}

function stopStreamIfIdle() {
  if (peers.size === 0 && stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
}

function preferH264(transceiver) {
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps || !transceiver.setCodecPreferences) return;
  const rank = (c) => {
    if (c.mimeType === 'video/H264') return /profile-level-id=42e01f|packetization-mode=1/.test(c.sdpFmtpLine || '') ? 0 : 1;
    if (c.mimeType === 'video/VP9') return 2;
    if (c.mimeType === 'video/VP8') return 3;
    return 4;
  };
  transceiver.setCodecPreferences([...caps.codecs].sort((a, b) => rank(a) - rank(b)));
}

// Start the bandwidth estimate high instead of ramping up from ~300 kbps, so
// text is sharp from the first second. Tailscale links are usually fast enough.
function boostBitrate(sdp) {
  const video = sdp.split(/(?=^m=)/m).map((section) => {
    if (!section.startsWith('m=video')) return section;
    return section.replace(/^(a=fmtp:\d+ .*)$/gm, (line) =>
      /x-google-start-bitrate/.test(line) || /apt=/.test(line) ? line
        : `${line};x-google-start-bitrate=6000;x-google-min-bitrate=1500`);
  });
  return video.join('');
}

async function applyQuality(peer, name) {
  const p = PRESETS[name] || PRESETS.balanced;
  peer.quality = name;
  const params = peer.sender.getParameters();
  params.encodings = params.encodings && params.encodings.length ? params.encodings : [{}];
  params.encodings[0].maxBitrate = p.maxBitrate;
  params.encodings[0].maxFramerate = p.maxFramerate;
  params.encodings[0].scaleResolutionDownBy = p.scale;
  params.degradationPreference = p.degradation;
  try { await peer.sender.setParameters(params); } catch (e) { console.warn('setParameters', e); }
  if (peer.sender.track) peer.sender.track.contentHint = p.hint;
}

async function join({ id, quality }) {
  const s = await getStream();
  const pc = new RTCPeerConnection({ iceServers: [] }); // Tailscale handles reachability
  const video = s.getVideoTracks()[0];
  const tv = pc.addTransceiver(video, { direction: 'sendonly', streams: [s] });
  preferH264(tv);
  for (const a of s.getAudioTracks()) pc.addTransceiver(a, { direction: 'sendonly', streams: [s] });

  const peer = { pc, sender: tv.sender, quality, last: null };
  peers.set(id, peer);

  pc.onicecandidate = (e) => { if (e.candidate) bridge.signal(id, { t: 'ice', c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') applyQuality(peer, peer.quality);
    if (pc.connectionState === 'failed') bridge.signal(id, { t: 'restart' });
  };

  await pc.setLocalDescription(await pc.createOffer());
  bridge.signal(id, { t: 'offer', sdp: pc.localDescription.sdp });
}

function leave({ id }) {
  const peer = peers.get(id);
  if (peer) peer.pc.close();
  peers.delete(id);
  stopStreamIfIdle();
}

async function onSignal({ id, msg }) {
  const peer = peers.get(id);
  if (!peer) return;
  if (msg.t === 'answer') await peer.pc.setRemoteDescription({ type: 'answer', sdp: boostBitrate(msg.sdp) });
  else if (msg.t === 'ice' && msg.c) await peer.pc.addIceCandidate(msg.c).catch(() => {});
  else if (msg.t === 'quality') applyQuality(peer, msg.quality);
}

// Display or audio setting changed: swap the source without dropping viewers.
async function restartSource() {
  if (!stream) return;
  stream.getTracks().forEach((t) => t.stop());
  stream = null;
  if (peers.size === 0) return;
  const s = await getStream();
  const v = s.getVideoTracks()[0];
  for (const peer of peers.values()) {
    await peer.sender.replaceTrack(v);
    applyQuality(peer, peer.quality);
  }
}

// Report encoder, fps and bitrate so the dashboard can show what's happening.
setInterval(async () => {
  const out = [];
  for (const [id, peer] of peers) {
    const stats = await peer.pc.getStats();
    let o = null, codec = null, pair = null;
    stats.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') o = r;
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
    });
    if (o && o.codecId) codec = stats.get(o.codecId);
    if (!o) continue;
    const now = { t: o.timestamp, bytes: o.bytesSent };
    const kbps = peer.last ? ((now.bytes - peer.last.bytes) * 8) / (now.t - peer.last.t) : 0;
    peer.last = now;
    out.push({
      id,
      fps: Math.round(o.framesPerSecond || 0),
      width: o.frameWidth, height: o.frameHeight,
      mbps: +(kbps / 1000).toFixed(1),
      encoder: o.encoderImplementation || '',
      hardware: !!o.powerEfficientEncoder,
      codec: codec ? codec.mimeType.replace('video/', '') : '',
      rttMs: pair && pair.currentRoundTripTime ? Math.round(pair.currentRoundTripTime * 1000) : null,
      quality: peer.quality,
    });
  }
  bridge.stats(out);
}, 2000);

bridge.on('join', join);
bridge.on('leave', leave);
bridge.on('signal', (d) => onSignal(d).catch((e) => console.warn('signal', e)));
bridge.on('restart-source', () => restartSource().catch((e) => console.warn('restart', e)));
bridge.ready();
