// Viewer: receives the WebRTC stream and sends mouse, keyboard and clipboard.
(() => {
  const $ = (id) => document.getElementById(id);
  const video = $('v'), bar = $('bar'), dot = $('dot');
  const app = window.localdesk || null; // present when opened inside the viewerteam app

  const hashPw = new URLSearchParams(location.hash.slice(1)).get('pw');
  if (hashPw !== null) history.replaceState(null, '', location.pathname); // keep it out of history
  let password = hashPw || sessionStorage.getItem('ld-pw') || '';
  let quality = localStorage.getItem('ld-quality') || app?.quality || 'balanced';
  $('quality').value = quality;

  let pc = null, dc = null, ic = null, refreshes = 0, connected = false, retry = 0, closedByUser = false, ended = false;
  let token = '', hostV = 1, clipOk = true, seq = 0, retryTimer = null, socketUp = false, epoch, badSince = 0;
  let pendingIce = [], chain = Promise.resolve();
  const MAX_CLIP = 500000;
  const held = new Set();
  let lastClip = null; // last text synced either way, to avoid ping-pong

  // In the app the socket lives in the main process; in a browser it's a WebSocket.
  const native = !!app?.openSocket; // v0.1 apps load this page but lack the socket bridge
  const net = native ? {
    open() { app.openSocket(); },
    send(o) { if (socketUp) app.send(o); },
    close(code) { socketUp = false; app.closeSocket(code); },
  } : {
    ws: null, dead: null,
    open() {
      this.close();
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      this.ws = ws;
      const slow = setTimeout(() => { if (ws.readyState === 0) ws.close(); }, 10000);
      ws.onopen = () => { if (this.ws === ws) { this.seen = Date.now(); onOpen(); } };
      ws.onmessage = (e) => { if (this.ws !== ws) return; this.seen = Date.now(); try { onMessage(JSON.parse(e.data)); } catch {} };
      ws.onclose = (e) => { clearTimeout(slow); if (this.ws === ws) { this.ws = null; onClose(e.code); } };
    },
    send(o) { if (this.ws && this.ws.readyState === 1 && !(o.t === 'move' && this.ws.bufferedAmount > 65536)) this.ws.send(JSON.stringify(o)); },
    close(code) { const ws = this.ws; this.ws = null; socketUp = false; if (ws) ws.close(code || 1000); },
  };
  if (native) app.onSocket((ev, d) => { if (ev === 'open') onOpen(); else if (ev === 'message') onMessage(d); else onClose(d.code); });
  // Browsers can't ping: ask for a pong, and give up on a socket that went quiet.
  else setInterval(() => {
    if (!socketUp || hostV < 2) return;
    if (Date.now() - net.seen > 18000) { net.close(4004); onClose(1006); } else net.send({ t: 'ping' });
  }, 4000);

  const INPUT = new Set(['down', 'up', 'wheel', 'kd', 'ku', 'combo', 'type']);
  // Clicks and keys go over the media connection when it's up (it survives a stuck
  // control socket), otherwise over the socket.
  const send = (o) => {
    if (INPUT.has(o.t) && ic && ic.readyState === 'open' && ic.bufferedAmount < 262144) { try { ic.send(JSON.stringify(o)); return; } catch {} }
    net.send(o);
  };
  const canInput = () => connected || (!!ic && ic.readyState === 'open' && mediaUp());
  // Pointer moves go over an unreliable channel, so one lost packet never holds up the rest.
  function sendMove(p) {
    if (!canInput()) return;
    const m = { t: 'move', ...p, s: ++seq };
    if (dc && dc.readyState === 'open' && dc.bufferedAmount < 4096) { try { dc.send(JSON.stringify(m)); return; } catch {} }
    send(m);
  }
  const toast = (t) => { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => el.classList.remove('show'), 1800); };
  const longToast = (t) => { toast(t); clearTimeout(toast.h); toast.h = setTimeout(() => $('toast').classList.remove('show'), 7000); };
  const setStatus = (t) => { $('statusText').textContent = t; $('status').classList.toggle('hidden', !t); };

  function connect() {
    clearTimeout(retryTimer);
    retryTimer = null;
    ended = false;
    if (!mediaUp()) setStatus(retry ? 'Reconnecting…' : 'Connecting…');
    net.open();
  }
  const mediaUp = () => !!pc && pc.connectionState === 'connected';
  // This screen's refresh rate: frames beyond it can't be shown.
  let hz = app?.hz || undefined;
  if (!hz) {
    const ts = [];
    const tick = (t) => {
      ts.push(t);
      if (ts.length < 40) { requestAnimationFrame(tick); return; }
      const gaps = ts.slice(1).map((x, i) => x - ts[i]).sort((x, y) => x - y);
      hz = Math.round(1000 / gaps[gaps.length >> 1]) || undefined;
    };
    requestAnimationFrame(tick);
  }
  function onOpen() {
    socketUp = true;
    send({ t: 'hello', v: 2, resume: token, password, quality, hz, name: app ? app.viewerName : (navigator.userAgentData?.platform || 'Browser') });
  }
  function dropPeer() {
    if (pc) { pc.onconnectionstatechange = null; pc.onicecandidate = null; pc.close(); }
    pc = null; dc = null; ic = null; pendingIce = [];
  }
  function onClose(code) {
    socketUp = false; connected = false; dot.classList.remove('on'); app?.setLive?.(false);
    held.clear();
    if (closedByUser) return;
    const final = { 4001: '', 4002: 'Disconnected by the other PC. Click to reconnect.', 4003: 'Too many wrong passwords. Wait a minute, then click to try again.' };
    if (code in final) {
      dropPeer(); token = ''; ended = true;
      if (code === 4001) askPassword(password ? 'Wrong password.' : ''); else setStatus(final[code]);
      return;
    }
    // Newer hosts keep the session for a while, so the picture carries on meanwhile.
    if (hostV < 2) dropPeer();
    if (mediaUp()) toast('Connection interrupted, reconnecting…'); else setStatus('Reconnecting…');
    const wait = Math.min(4000, 250 * 1.6 ** retry) * (0.8 + Math.random() * 0.4);
    retry++;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, wait);
  }
  const retryNow = () => { if (retryTimer) { retry = 0; connect(); } };
  window.addEventListener('online', retryNow);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) retryNow(); });
  $('status').addEventListener('click', () => { if (ended) { retry = 0; connect(); } else if (retry > 2 || badSince) refresh(); });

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

  // One at a time: an ICE candidate must not overtake the offer it belongs to.
  function onMessage(m) { chain = chain.then(() => handle(m)).catch((e) => { console.warn(e); if (socketUp) recoverMedia(); }); }

  async function handle(m) {
    if (m.t === 'welcome') {
      $('hostName').textContent = m.name;
      document.title = `${m.name} · viewerteam`;
      if (password && !native) { sessionStorage.setItem('ld-pw', password); app?.savePassword?.(location.hostname, password); }
      retry = 0; badSince = 0;
      hostV = m.v || 1; token = m.token || ''; clipOk = m.clip !== false;
      if (m.resumed && mediaUp()) { live(); toast('Reconnected'); }
      else if (m.resumed) send({ t: 'renegotiate', fresh: true });
    } else if (m.t === 'offer') {
      if (!pc || m.fresh || hostV < 2) startPeer(m.e);
      const p = pc;
      await p.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      await p.setLocalDescription(await p.createAnswer());
      if (p !== pc) return;
      send({ t: 'answer', e: epoch, sdp: p.localDescription.sdp });
      for (const c of pendingIce.splice(0)) p.addIceCandidate(c).catch(() => {});
    } else if (m.t === 'ice') {
      if (m.e !== undefined && pc && m.e !== epoch) return;
      if (pc && pc.remoteDescription) pc.addIceCandidate(m.c).catch(() => {}); else pendingIce.push(m.c);
    } else if (m.t === 'restart') {
      net.close(); onClose(1006);
    } else if (m.t === 'sources') {
      if (Array.isArray(m.sources)) fill($('source'), m.sources, m.source);
      if (Array.isArray(m.sounds)) fill($('sound'), m.sounds, m.sound);
    } else if (m.t === 'notice') {
      if (m.admin) longToast(String(m.text));
      else if (!mediaUp()) setStatus(String(m.text)); else toast(String(m.text));
    } else if (m.t === 'clip') {
      if (!m.text) return;
      lastClip = m.text;
      if (app) app.writeClipboard(m.text);
      else if (navigator.clipboard?.writeText) navigator.clipboard.writeText(m.text).catch(() => prompt('Remote clipboard:', m.text));
      else prompt('Remote clipboard (copy it from here):', m.text);
      if (!m.silent) toast('Copied remote clipboard');
    }
  }

  function live() { connected = true; badSince = 0; refreshes = 0; app?.setLive?.(true); dot.classList.add('on'); setStatus(''); video.focus(); }

  function startPeer(e) {
    dropPeer();
    epoch = e;
    const p = pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    p.onicecandidate = (ev) => { if (ev.candidate) send({ t: 'ice', e, c: ev.candidate.toJSON() }); };
    p.ontrack = (ev) => {
      // Show frames as soon as they decode instead of buffering for smoothness.
      try { ev.receiver.jitterBufferTarget = 0; } catch {}
      video.srcObject = ev.streams[0];
      video.play().catch(() => {});
    };
    p.ondatachannel = (ev) => { if (ev.channel.label === 'moves') dc = ev.channel; else if (ev.channel.label === 'input') ic = ev.channel; };
    p.onconnectionstatechange = () => {
      if (p !== pc) return;
      if (p.connectionState === 'connected') { if (socketUp) live(); }
      else if (p.connectionState === 'failed') recoverMedia();
      else if (p.connectionState === 'disconnected') setTimeout(() => { if (p === pc && p.connectionState !== 'connected') recoverMedia(); }, 2500);
    };
  }

  // Last resort when the host's own recovery didn't bring the picture back.
  function recoverMedia() {
    if (hostV >= 2) send({ t: 'renegotiate', fresh: true });
    else if (socketUp) { net.close(); onClose(1006); }
  }
  setInterval(() => {
    if (!socketUp || ended || !token && hostV >= 2) { badSince = 0; return; }
    if (mediaUp()) { badSince = 0; return; }
    const now = Date.now();
    if (!badSince) badSince = now;
    if (now - badSince > 4000 && pc) setStatus('Restoring the picture…');
    if (now - badSince > 12000) { badSince = now; if (++refreshes > 2) refresh(); else recoverMedia(); }
  }, 1000);

  // Start completely fresh: new session, new connection, new picture.
  function refresh() {
    closedByUser = true;
    try { net.close(1000); } catch {}
    dropPeer();
    setStatus('Refreshing…');
    setTimeout(() => (app?.reload ? app.reload() : location.reload()), 150);
  }
  $('btnRefresh').onclick = refresh;

  // ---------- stats
  let lastBytes = 0, lastT = 0, lastLost = 0, lastGot = 0, lastRec = 0, lastDec = 0;
  setInterval(async () => {
    if (!pc) { $('stats').textContent = ''; return; }
    let s;
    try { s = await pc.getStats(); } catch { return; }
    let inb = null, pair = null;
    s.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') inb = r;
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
    });
    if (!inb) return;
    const mbps = lastT && inb.bytesReceived >= lastBytes ? ((inb.bytesReceived - lastBytes) * 8) / ((inb.timestamp - lastT) * 1000) : 0;
    lastBytes = inb.bytesReceived; lastT = inb.timestamp;
    const lost = inb.packetsLost - lastLost, got = inb.packetsReceived - lastGot;
    lastLost = inb.packetsLost; lastGot = inb.packetsReceived;
    const loss = lost > 0 && got > 0 ? `${(100 * lost / (lost + got)).toFixed(1)}% loss` : '';
    // Tell the host when decoding falls behind, so it can ease off.
    if (hostV >= 2 && connected && !document.hidden && inb.framesDecoded >= lastDec) send({ t: 'fb', received: inb.framesReceived - lastRec, decoded: inb.framesDecoded - lastDec });
    lastRec = inb.framesReceived; lastDec = inb.framesDecoded;
    const codec = inb.codecId && s.get(inb.codecId) ? s.get(inb.codecId).mimeType.replace('video/', '') : '';
    const rtt = pair && pair.currentRoundTripTime ? `${Math.round(pair.currentRoundTripTime * 1000)} ms` : '';
    $('stats').textContent = [`${Math.round(inb.framesPerSecond || 0)} fps`, `${mbps.toFixed(1)} Mbps`, rtt, loss, codec].filter(Boolean).join(' · ');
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
    pendingMove = norm(e.clientX, e.clientY);
    const now = performance.now();
    if (now - lastMove >= 8) { lastMove = now; sendMove(pendingMove); pendingMove = null; }
  });
  setInterval(() => { if (pendingMove) { sendMove(pendingMove); pendingMove = null; } }, 8);
  video.addEventListener('mousedown', (e) => { e.preventDefault(); video.focus(); pendingMove = null; send({ t: 'down', b: e.button, s: ++seq, ...norm(e.clientX, e.clientY) }); });
  window.addEventListener('mouseup', (e) => { if (canInput()) { pendingMove = null; send({ t: 'up', b: e.button, s: ++seq, ...norm(e.clientX, e.clientY) }); } });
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
    sendMove(p);
    touch.timer = setTimeout(() => { send({ t: 'down', b: 0, s: ++seq, ...p }); touch.down = true; }, 180);
  }, { passive: false });
  video.addEventListener('touchmove', (e) => {
    e.preventDefault(); if (!touch) return;
    if (touch.scroll) { const y = e.touches[0].clientY; send({ t: 'wheel', dx: 0, dy: (touch.y - y) / 40 }); touch.y = y; return; }
    const t = e.touches[0]; const p = norm(t.clientX, t.clientY);
    if (!touch.down) { clearTimeout(touch.timer); send({ t: 'down', b: 0, s: ++seq, ...touch.p }); touch.down = true; }
    sendMove(p); touch.p = p;
  }, { passive: false });
  video.addEventListener('touchend', (e) => {
    e.preventDefault(); if (!touch) return;
    if (!touch.scroll) {
      clearTimeout(touch.timer);
      if (!touch.down) send({ t: 'down', b: 0, s: ++seq, ...touch.p });
      send({ t: 'up', b: 0, s: ++seq, ...touch.p });
    }
    touch = null;
  }, { passive: false });

  // ---------- keyboard
  const typingInUi = () => (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement !== $('mobileKb')) || !menu.classList.contains('hidden');
  window.addEventListener('keydown', (e) => {
    if (!canInput() || typingInUi() || document.activeElement === $('mobileKb')) return;
    e.preventDefault();
    held.add(e.code);
    send({ t: 'kd', code: e.code });
  });
  window.addEventListener('keyup', (e) => {
    if (!canInput() || typingInUi() || document.activeElement === $('mobileKb')) return;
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
  $('btnClipSend').onclick = async () => { const t = await readLocalClipboard(); if (t && t.length > MAX_CLIP) toast('Clipboard is too large to send'); else if (t) { send({ t: 'clip-set', text: t }); toast('Clipboard sent'); } video.focus(); };
  $('btnClipGet').onclick = () => { send({ t: 'clip-get' }); video.focus(); };
  $('btnType').onclick = async () => { const t = prompt('Text to type on the remote PC:'); if (t) send({ t: 'type', text: t }); video.focus(); };

  // In the app, keep clipboards in sync automatically: yours goes over when you
  // switch into the viewer, theirs comes back when you switch away.
  if (app) {
    window.addEventListener('focus', async () => {
      if (!clipOk || !connected) return;
      const t = await app.readClipboard();
      if (t && t.length <= MAX_CLIP && t !== lastClip) { send({ t: 'clip-set', text: t }); lastClip = t; }
    });
    window.addEventListener('blur', () => clipOk && connected && send({ t: 'clip-get', silent: true }));
    $('btnClipSend').classList.add('hidden');
    $('btnClipGet').classList.add('hidden');
  }

  // ---------- toolbar
  $('quality').onchange = (e) => { quality = e.target.value; localStorage.setItem('ld-quality', quality); send({ t: 'quality', quality }); toast(`Quality: ${e.target.selectedOptions[0].text}`); video.focus(); };
  $('btnWin').onclick = () => { send({ t: 'combo', codes: ['MetaLeft'] }); video.focus(); };
  const showMute = () => { $('btnAudio').textContent = video.muted ? '🔇 Sound off' : '🔊 Sound on'; };
  $('btnAudio').onclick = () => { video.muted = !video.muted; showMute(); };
  // Sound plays straight away in the app; a browser needs one tap first.
  if (app) video.muted = false;
  else for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, () => { if (video.muted && !video.dataset.userMuted) { video.muted = false; showMute(); } }, { once: true, capture: true });
  $('btnAudio').addEventListener('click', () => { video.dataset.userMuted = video.muted ? '1' : ''; });
  showMute();

  // More menu: what's shown, which sound, quality and the rest.
  const menu = $('menu');
  $('btnMenu').onclick = (e) => { e.stopPropagation(); menu.classList.toggle('hidden'); if (!menu.classList.contains('hidden')) send({ t: 'sources-get' }); };
  document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && e.target !== $('btnMenu')) menu.classList.add('hidden'); });
  const fill = (sel, list, cur) => { sel.innerHTML = ''; for (const o of list) sel.add(new Option(o.label, o.id)); sel.value = cur; };
  $('source').onchange = (e) => { send({ t: 'source-set', source: e.target.value }); toast('Switching…'); };
  $('sound').onchange = (e) => { send({ t: 'source-set', sound: e.target.value }); toast('Switching sound…'); };
  $('btnKb').onclick = () => $('mobileKb').focus();
  $('btnFs').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.(); video.focus(); };
  $('btnBye').onclick = () => { closedByUser = true; net.close(1000); dropPeer(); if (app) app.close(); else setStatus('Disconnected.'); };

  connect();
})();
