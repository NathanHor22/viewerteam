// Viewer: receives the WebRTC stream and sends mouse, keyboard and clipboard.
(() => {
  const $ = (id) => document.getElementById(id);
  const video = $('v'), bar = $('bar'), dot = $('dot');
  const app = window.localdesk || null; // present when opened inside the LocalDesk app

  const hashPw = new URLSearchParams(location.hash.slice(1)).get('pw');
  if (hashPw !== null) history.replaceState(null, '', location.pathname); // keep it out of history
  let password = hashPw || sessionStorage.getItem('ld-pw') || '';
  let quality = localStorage.getItem('ld-quality') || 'balanced';
  $('quality').value = quality;

  let ws = null, pc = null, connected = false, retry = 0, closedByUser = false;
  const held = new Set();
  let lastClip = null; // last text synced either way, to avoid ping-pong

  const send = (o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const toast = (t) => { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => el.classList.remove('show'), 1800); };
  const setStatus = (t) => { $('statusText').textContent = t; $('status').classList.toggle('hidden', !t); };

  function connect() {
    setStatus(retry ? 'Reconnecting…' : 'Connecting…');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.onopen = () => send({ t: 'hello', password, quality, name: app ? app.viewerName : (navigator.userAgentData?.platform || 'Browser') });
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = (e) => {
      connected = false; dot.classList.remove('on');
      if (pc) { pc.close(); pc = null; }
      releaseAll();
      if (e.code === 4001) { askPassword(password ? 'Wrong password.' : ''); return; }
      if (e.code === 4002) { setStatus('Disconnected by the other PC.'); return; }
      if (closedByUser) return;
      retry++;
      setTimeout(connect, Math.min(5000, 500 * retry));
    };
  }

  function askPassword(err) {
    setStatus('');
    $('login').classList.remove('hidden');
    $('err').textContent = err || '';
    $('pw').value = '';
    $('pw').focus();
  }
  $('login').onsubmit = (e) => {
    e.preventDefault();
    password = $('pw').value;
    $('login').classList.add('hidden');
    retry = 0;
    connect();
  };

  async function onMessage(m) {
    if (m.t === 'welcome') {
      $('hostName').textContent = m.name;
      document.title = `${m.name} · LocalDesk`;
      if (password) { sessionStorage.setItem('ld-pw', password); app?.savePassword(location.hostname, password); }
      retry = 0;
      startPeer();
    } else if (m.t === 'offer') {
      await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      send({ t: 'answer', sdp: pc.localDescription.sdp });
    } else if (m.t === 'ice' && pc) {
      pc.addIceCandidate(m.c).catch(() => {});
    } else if (m.t === 'restart') {
      ws.close();
    } else if (m.t === 'clip') {
      if (!m.text) return;
      lastClip = m.text;
      if (app) app.writeClipboard(m.text);
      else if (navigator.clipboard?.writeText) navigator.clipboard.writeText(m.text).catch(() => prompt('Remote clipboard:', m.text));
      else prompt('Remote clipboard (copy it from here):', m.text);
      if (!m.silent) toast('Copied remote clipboard');
    }
  }

  function startPeer() {
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.onicecandidate = (e) => { if (e.candidate) send({ t: 'ice', c: e.candidate.toJSON() }); };
    pc.ontrack = (e) => { video.srcObject = e.streams[0]; video.play().catch(() => {}); };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') { connected = true; dot.classList.add('on'); setStatus(''); video.focus(); }
      if (pc.connectionState === 'failed') ws.close();
    };
  }

  // ---------- stats
  let lastBytes = 0, lastT = 0;
  setInterval(async () => {
    if (!pc) { $('stats').textContent = ''; return; }
    const s = await pc.getStats();
    let inb = null, pair = null;
    s.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') inb = r;
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
    });
    if (!inb) return;
    const mbps = lastT ? ((inb.bytesReceived - lastBytes) * 8) / ((inb.timestamp - lastT) * 1000) : 0;
    lastBytes = inb.bytesReceived; lastT = inb.timestamp;
    const codec = inb.codecId && s.get(inb.codecId) ? s.get(inb.codecId).mimeType.replace('video/', '') : '';
    const rtt = pair && pair.currentRoundTripTime ? `${Math.round(pair.currentRoundTripTime * 1000)} ms` : '';
    $('stats').textContent = [`${Math.round(inb.framesPerSecond || 0)} fps`, `${mbps.toFixed(1)} Mbps`, rtt, codec].filter(Boolean).join(' · ');
  }, 1000);

  // ---------- mouse (maps through object-fit: contain letterboxing)
  function norm(clientX, clientY) {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth || r.width, vh = video.videoHeight || r.height;
    const scale = Math.min(r.width / vw, r.height / vh);
    const w = vw * scale, h = vh * scale;
    const left = r.left + (r.width - w) / 2, top = r.top + (r.height - h) / 2;
    return { x: Math.min(1, Math.max(0, (clientX - left) / w)), y: Math.min(1, Math.max(0, (clientY - top) / h)) };
  }
  let lastMove = 0, pendingMove = null;
  video.addEventListener('mousemove', (e) => {
    bar.classList.toggle('tuck', e.clientY > 70 && connected);
    pendingMove = norm(e.clientX, e.clientY);
    const now = performance.now();
    if (now - lastMove >= 8) { lastMove = now; send({ t: 'move', ...pendingMove }); pendingMove = null; }
  });
  setInterval(() => { if (pendingMove) { send({ t: 'move', ...pendingMove }); pendingMove = null; } }, 16);
  video.addEventListener('mousedown', (e) => { e.preventDefault(); video.focus(); send({ t: 'down', b: e.button, ...norm(e.clientX, e.clientY) }); });
  window.addEventListener('mouseup', (e) => { if (connected) send({ t: 'up', b: e.button, ...norm(e.clientX, e.clientY) }); });
  video.addEventListener('contextmenu', (e) => e.preventDefault());
  video.addEventListener('auxclick', (e) => e.preventDefault());
  let wheelAcc = { x: 0, y: 0 };
  video.addEventListener('wheel', (e) => {
    e.preventDefault();
    const k = e.deltaMode === 1 ? 1 / 3 : e.deltaMode === 2 ? 3 : 1 / 100; // to notches
    wheelAcc.x += e.deltaX * k; wheelAcc.y += e.deltaY * k;
  }, { passive: false });
  setInterval(() => {
    if (Math.abs(wheelAcc.x) >= 0.05 || Math.abs(wheelAcc.y) >= 0.05) {
      send({ t: 'wheel', dx: +wheelAcc.x.toFixed(2), dy: +wheelAcc.y.toFixed(2) });
      wheelAcc = { x: 0, y: 0 };
    }
  }, 16);

  // ---------- touch (phone/tablet): tap to click, drag to drag, two fingers to scroll
  let touch = null;
  video.addEventListener('touchstart', (e) => {
    e.preventDefault();
    if (e.touches.length === 2) { touch = { scroll: true, y: e.touches[0].clientY }; return; }
    const t = e.touches[0]; const p = norm(t.clientX, t.clientY);
    touch = { x: t.clientX, y: t.clientY, down: false, p };
    send({ t: 'move', ...p });
    touch.timer = setTimeout(() => { send({ t: 'down', b: 0, ...p }); touch.down = true; }, 180);
  }, { passive: false });
  video.addEventListener('touchmove', (e) => {
    e.preventDefault(); if (!touch) return;
    if (touch.scroll) { const y = e.touches[0].clientY; send({ t: 'wheel', dx: 0, dy: (touch.y - y) / 40 }); touch.y = y; return; }
    const t = e.touches[0]; const p = norm(t.clientX, t.clientY);
    if (!touch.down) { clearTimeout(touch.timer); send({ t: 'down', b: 0, ...touch.p }); touch.down = true; }
    send({ t: 'move', ...p }); touch.p = p;
  }, { passive: false });
  video.addEventListener('touchend', (e) => {
    e.preventDefault(); if (!touch) return;
    if (!touch.scroll) {
      clearTimeout(touch.timer);
      if (!touch.down) send({ t: 'down', b: 0, ...touch.p });
      send({ t: 'up', b: 0, ...touch.p });
    }
    touch = null;
  }, { passive: false });

  // ---------- keyboard
  const typingInUi = () => ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement !== $('mobileKb');
  window.addEventListener('keydown', (e) => {
    if (!connected || typingInUi() || document.activeElement === $('mobileKb')) return;
    e.preventDefault();
    held.add(e.code);
    send({ t: 'kd', code: e.code });
  });
  window.addEventListener('keyup', (e) => {
    if (!connected || typingInUi() || document.activeElement === $('mobileKb')) return;
    e.preventDefault();
    held.delete(e.code);
    send({ t: 'ku', code: e.code });
  });
  function releaseAll() { for (const code of held) send({ t: 'ku', code }); held.clear(); }
  window.addEventListener('blur', releaseAll);

  // Mobile keyboard: send what's typed as text.
  $('mobileKb').addEventListener('input', (e) => { const t = e.target.value; if (t) send({ t: 'type', text: t }); e.target.value = ''; });
  $('mobileKb').addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' || e.key === 'Enter') { e.preventDefault(); send({ t: 'combo', codes: [e.key === 'Enter' ? 'Enter' : 'Backspace'] }); }
  });

  // ---------- clipboard
  async function readLocalClipboard() {
    if (app) return app.readClipboard();
    if (navigator.clipboard?.readText) { try { return await navigator.clipboard.readText(); } catch {} }
    return prompt('Paste the text to send to the remote PC:') || '';
  }
  $('btnClipSend').onclick = async () => { const t = await readLocalClipboard(); if (t) { send({ t: 'clip-set', text: t }); toast('Clipboard sent'); } video.focus(); };
  $('btnClipGet').onclick = () => { send({ t: 'clip-get' }); video.focus(); };
  $('btnType').onclick = async () => { const t = prompt('Text to type on the remote PC:'); if (t) send({ t: 'type', text: t }); video.focus(); };

  // In the app, keep clipboards in sync automatically: yours goes over when you
  // switch into the viewer, theirs comes back when you switch away.
  if (app) {
    window.addEventListener('focus', async () => {
      const t = await app.readClipboard();
      if (t && t !== lastClip) { send({ t: 'clip-set', text: t }); lastClip = t; }
    });
    window.addEventListener('blur', () => send({ t: 'clip-get', silent: true }));
    $('btnClipSend').classList.add('hidden');
    $('btnClipGet').classList.add('hidden');
  }

  // ---------- toolbar
  $('quality').onchange = (e) => { quality = e.target.value; localStorage.setItem('ld-quality', quality); send({ t: 'quality', quality }); toast(`Quality: ${e.target.selectedOptions[0].text}`); video.focus(); };
  $('btnTask').onclick = () => { send({ t: 'combo', codes: ['ControlLeft', 'ShiftLeft', 'Escape'] }); video.focus(); };
  $('btnWin').onclick = () => { send({ t: 'combo', codes: ['MetaLeft'] }); video.focus(); };
  $('btnAudio').onclick = () => { video.muted = !video.muted; $('btnAudio').textContent = video.muted ? '🔇' : '🔊'; video.focus(); };
  $('btnKb').onclick = () => $('mobileKb').focus();
  $('btnFs').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.(); video.focus(); };
  $('btnBye').onclick = () => { closedByUser = true; ws?.close(); if (app) app.close(); else setStatus('Disconnected.'); };

  connect();
})();
