const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let S = null;
let showPw = false;
let address = '-';

function toast(t) {
  const el = $('toast');
  el.textContent = t;
  el.classList.add('show');
  clearTimeout(toast.h);
  toast.h = setTimeout(() => el.classList.remove('show'), 1600);
}

const OS_ICON = { windows: '⊞', macOS: '', linux: '🐧', iOS: '📱', android: '📱' };

const hide = (t) => (S.settings.streamMode ? '••••••' : t);

function hostPill() {
  const h = S.host, n = h.viewers.length;
  if (n) return ['live', `Being controlled by ${h.viewers.map((v) => hide(v.name)).join(', ')}`];
  switch (h.status) {
    case 'listening': return ['ok', h.addr === '0.0.0.0' ? 'Ready on Tailscale and local network' : 'Ready on Tailscale'];
    case 'waiting': return ['warn', 'Waiting for Tailscale'];
    case 'off': return ['', 'Remote control is off'];
    case 'error': return ['bad', h.error || 'Something went wrong'];
    default: return ['', 'Starting…'];
  }
}

function fmtStats(st) {
  if (!st) return 'Negotiating…';
  const enc = st.encoder ? `${st.codec} · ${st.encoder}${st.hardware ? ' (hardware)' : ''}` : st.codec;
  return [st.width && `${st.width}×${st.height}`, `${st.fps} fps`, `${st.mbps} Mbps`, enc, st.rttMs != null && `${st.rttMs} ms`, st.loss > 0 && `${st.loss}% loss`].filter(Boolean).join(' · ');
}

function renderHost() {
  const s = S.settings, h = S.host;
  $('machine').textContent = hide(S.machine);
  $('hosting').checked = s.hosting;
  const [cls, text] = hostPill();
  $('hostPill').className = `pill ${cls}`;
  $('hostStatus').textContent = text;
  address = h.url || (h.addr ? `http://${h.addr}:${s.port}` : '-');
  $('addr').textContent = hide(address);
  if (s.streamMode) showPw = false;
  $('pw').textContent = showPw ? s.password : '••••••••';
  $('pwShow').textContent = showPw ? 'Hide' : 'Show';
  $('pwHint').textContent = s.trustTailnet ? '(only needed for browsers or devices outside your tailnet)' : '';
  $('details').style.opacity = s.hosting ? 1 : 0.5;

  $('sessions').innerHTML = h.viewers.map((v) => {
    const st = h.stats.find((x) => x.id === v.id);
    return `<div class="session"><span class="who">${esc(hide(v.name))}</span>
      <span class="stats">${esc(v.reconnecting ? 'Connection lost, waiting for it to return…' : fmtStats(st))}</span>
      <button class="sm danger" data-kick="${v.id}">Disconnect</button></div>`;
  }).join('');
}

function renderDevices() {
  const ts = S.tailscale;
  if (!ts || !ts.installed) {
    $('tsLine').textContent = '';
    $('devices').innerHTML = `<div class="card empty"><b>Tailscale isn't installed.</b><br>Install it on both PCs and sign in with the same account. Your devices will show up here.</div>`;
    return;
  }
  if (!ts.running) {
    $('tsLine').textContent = '';
    $('devices').innerHTML = `<div class="card empty"><b>Tailscale is ${esc((ts.state || 'stopped').toLowerCase())}.</b><br>Open Tailscale and sign in to see your devices.</div>`;
    return;
  }
  $('tsLine').textContent = ts.self ? hide(`${ts.self.login || ''} · this PC is ${ts.self.ip}`) : '';
  if (!S.peers.length) {
    $('devices').innerHTML = `<div class="card empty"><b>No other devices yet.</b><br>Install Tailscale and viewerteam on your other PC with the same Tailscale account.</div>`;
    return;
  }
  $('devices').innerHTML = S.peers.map((p) => {
    const status = !p.online ? 'Offline' : p.localdesk ? 'viewerteam ready' : 'Online, viewerteam not running';
    return `<div class="card device ${p.online ? '' : 'off'}">
      <div class="top"><div class="icon">${esc(OS_ICON[p.os] || '▢')}</div>
        <div><div class="name">${esc(hide(p.name))}</div><div class="meta mono">${esc(hide(p.ip))}</div></div></div>
      <div class="actions"><span class="pill ${p.localdesk ? 'ok' : p.online ? 'warn' : ''}"><span class="dot"></span>${esc(status)}</span>
        <button class="${p.localdesk ? 'primary' : ''}" data-connect="${esc(p.ip)}" data-name="${esc(p.name)}" ${p.online ? '' : 'disabled'}>Connect</button></div>
    </div>`;
  }).join('');
}

const SETUP = [
  { key: 'tailscale', title: 'Tailscale', desc: 'Connects your PCs securely from anywhere, no port forwarding.',
    action: (st) => (!st.installed ? ['Download', () => window.ld.open('https://tailscale.com/download/windows')] : ['Sign in', () => window.ld.setup('tailscale-login')]) },
  { key: 'autostart', title: 'Start with Windows', desc: 'Runs quietly in the tray after every reboot.',
    action: () => ['Turn on', () => window.ld.setup('autostart', { enabled: true })] },
  { key: 'admin', title: 'Control admin windows', desc: 'Lets you click and type in Task Manager, installers, settings and other apps that run as administrator. viewerteam then starts with Windows with admin rights. Do this at the PC: it asks for permission once. Windows sign-in and permission (UAC) prompts still can’t be reached remotely.',
    action: (st) => [st.task ? 'Restart as admin' : 'Turn on', () => window.ld.setup('admin', { enabled: true })], admin: true },
  { key: 'awake', title: 'Stay awake when plugged in', desc: 'No sleep or hibernate on AC power; laptops keep running with the lid closed. Battery behaviour is unchanged.',
    action: () => ['Apply', () => window.ld.setup('awake')], admin: true },
  { key: 'firewall', title: 'Firewall rule', desc: 'Allows viewerteam through Windows Firewall from Tailscale devices only.',
    action: () => ['Add rule', () => window.ld.setup('firewall')], admin: true },
];

function renderSetup() {
  const st = S.setup;
  if (!st) return;
  const items = SETUP.filter((x) => x.key === 'tailscale' || st[x.key].supported);
  const done = items.filter((x) => st[x.key].done).length;
  $('setupLine').textContent = done === items.length ? 'All set' : `${done} of ${items.length} done`;
  $('setup').innerHTML = items.map((x, i) => {
    const s = st[x.key];
    const [label] = x.action(s);
    return `<div class="item"><div class="setup-row"><div class="check ${s.done ? 'done' : ''}">✓</div>
      <div><div class="t">${x.title}</div><div class="d">${x.desc}</div></div></div>
      ${s.done
        ? (x.key === 'autostart' || x.key === 'admin' ? `<button class="ghost sm" data-setup-off="${x.key}">Turn off</button>` : '<span class="muted">Done</span>')
        : `<button class="${i === items.findIndex((y) => !st[y.key].done) ? 'primary' : ''}" data-setup="${x.key}">${label}${x.admin ? ' 🛡' : ''}</button>`}
    </div>`;
  }).join('');
}

function renderSettings() {
  const s = S.settings;
  $('quality').value = s.quality;
  $('trustTailnet').checked = s.trustTailnet;
  $('lanAccess').checked = s.lanAccess;
  $('clipboardSync').checked = s.clipboardSync;
  $('streamMode').checked = s.streamMode;
  if (document.activeElement !== $('port')) $('port').value = s.port;
  const pick = (sel, list, cur) => {
    const opts = list.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');
    if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
    if (document.activeElement !== sel) sel.value = cur;
  };
  pick($('source'), S.sources || [], s.source || `screen:${S.displays.find((d) => d.label.includes('primary'))?.id}`);
  pick($('sound'), S.sounds || [], s.sound);
  $('foot').textContent = `viewerteam ${S.version}`;
}

function renderUpdate() {
  const u = S.update || {};
  const bar = $('updateBar');
  const show = ['available', 'downloading', 'installing'].includes(u.status) || (u.status === 'error' && u.error);
  bar.classList.toggle('hidden', !show);
  bar.classList.toggle('err', u.status === 'error');
  $('updateTitle').textContent = u.status === 'error' ? 'Update didn’t work' : `viewerteam ${u.version || ''} is available`;
  $('updateText').textContent = u.status === 'downloading' ? `Downloading… ${Math.round((u.progress || 0) * 100)}%`
    : u.status === 'installing' ? 'Installing. viewerteam will restart by itself in a moment.'
    : u.status === 'error' ? (u.error || '') : `You have ${S.version}. Updating restarts viewerteam; it comes back in the tray.`;
  $('updateBtn').classList.toggle('hidden', !['available', 'error'].includes(u.status));
  $('updateBtn').textContent = u.status === 'error' ? 'Try again' : 'Update now';
}

function render(state) {
  S = state;
  renderUpdate();
  renderHost();
  renderDevices();
  renderSetup();
  renderSettings();
}

// ---------- events
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.connect) { window.ld.connect(t.dataset.connect, t.dataset.name); return; }
  if (t.dataset.kick) { window.ld.disconnect(Number(t.dataset.kick)); return; }
  if (t.dataset.copy === 'addr') { window.ld.copy(address); toast('Address copied'); return; }
  if (t.dataset.setupOff) { await window.ld.setup(t.dataset.setupOff, { enabled: false }); return; }
  if (t.dataset.setup) {
    const item = SETUP.find((x) => x.key === t.dataset.setup);
    t.disabled = true;
    const r = await item.action(S.setup[item.key])[1]();
    t.disabled = false;
    if (r && r.ok === false) toast(item.admin ? 'Cancelled or needs admin approval' : (r.error || 'Failed'));
    return;
  }
});
$('refresh').onclick = async () => { toast('Refreshing…'); await window.ld.refresh(); };
$('updateBtn').onclick = async () => { $('updateBtn').disabled = true; const r = await window.ld.installUpdate(); $('updateBtn').disabled = false; if (r && r.ok === false && r.error !== 'later') toast(r.error); };
$('checkUpdate').onclick = async () => {
  toast('Checking for updates…');
  const u = await window.ld.checkUpdate();
  toast(u.status === 'available' ? `Version ${u.version} is available` : u.status === 'current' ? 'You have the latest version' : `Couldn’t check: ${u.error || 'no connection'}`);
};
$('pwShow').onclick = () => { showPw = !showPw; renderHost(); };
$('pwCopy').onclick = () => { window.ld.copy(S.settings.password); toast('Password copied'); };
$('pwNew').onclick = async () => { await window.ld.newPassword(); showPw = !S.settings.streamMode; toast('New password set'); };
$('hosting').onchange = (e) => window.ld.set('hosting', e.target.checked);
$('quality').onchange = (e) => window.ld.set('quality', e.target.value);
$('source').onchange = (e) => window.ld.set('source', e.target.value);
$('source').onfocus = () => window.ld.sources();
$('sound').onchange = (e) => window.ld.set('sound', e.target.value);
$('trustTailnet').onchange = (e) => window.ld.set('trustTailnet', e.target.checked);
$('lanAccess').onchange = (e) => window.ld.set('lanAccess', e.target.checked);
$('clipboardSync').onchange = (e) => window.ld.set('clipboardSync', e.target.checked);
$('streamMode').onchange = (e) => window.ld.set('streamMode', e.target.checked);
$('port').onchange = (e) => {
  const v = Number(e.target.value);
  if (v >= 1024 && v <= 65535) window.ld.set('port', v); else toast('Port must be 1024-65535');
};

window.ld.onState(render);
window.ld.state().then(render);
