// Injects mouse and keyboard input on Windows with SendInput (through koffi, so
// there's no native module to compile). Keys go in as hardware scan codes, which
// makes Shift/Ctrl combos and non-US layouts behave like a real keyboard.
const { app, screen } = require('electron');

const isWin = process.platform === 'win32';
let win = null;

// Test runs outside the packaged app can switch real input off.
const dry = !app.isPackaged && !!process.env.LOCALDESK_DRY_INPUT;

if (isWin && !dry) {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const MOUSEINPUT = koffi.struct('LD_MOUSEINPUT', {
    dx: 'int32_t', dy: 'int32_t', mouseData: 'uint32_t',
    dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t',
  });
  const KEYBDINPUT = koffi.struct('LD_KEYBDINPUT', {
    wVk: 'uint16_t', wScan: 'uint16_t', dwFlags: 'uint32_t',
    time: 'uint32_t', dwExtraInfo: 'uintptr_t',
  });
  // INPUT is a union; two padded structs of the same 40-byte size avoid it.
  const INPUT_M = koffi.struct('LD_INPUT_M', { type: 'uint32_t', mi: MOUSEINPUT });
  const INPUT_K = koffi.struct('LD_INPUT_K', {
    type: 'uint32_t', ki: KEYBDINPUT, pad: koffi.array('uint8_t', 8),
  });
  win = {
    SIZE: koffi.sizeof(INPUT_M),
    sendMouse: user32.func('SendInput', 'uint32_t', ['uint32_t', koffi.pointer(INPUT_M), 'int32_t']),
    sendKey: user32.func('SendInput', 'uint32_t', ['uint32_t', koffi.pointer(INPUT_K), 'int32_t']),
    SetCursorPos: user32.func('SetCursorPos', 'int32_t', ['int32_t', 'int32_t']),
    IsWindow: user32.func('IsWindow', 'int32_t', ['uintptr_t']),
    frame: (() => {
      const RECT = koffi.struct('LD_RECT', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
      const dwm = koffi.load('dwmapi.dll').func('DwmGetWindowAttribute', 'int32_t', ['uintptr_t', 'uint32_t', koffi.out(koffi.pointer(RECT)), 'uint32_t']);
      return (hwnd) => { const r = {}; return dwm(hwnd, 9, r, 16) === 0 ? r : null; }; // DWMWA_EXTENDED_FRAME_BOUNDS, physical pixels
    })(),
  };
}

const MOUSE = {
  0: [0x0002, 0x0004, 0],      // left
  1: [0x0020, 0x0040, 0],      // middle
  2: [0x0008, 0x0010, 0],      // right
  3: [0x0080, 0x0100, 1],      // back (XBUTTON1)
  4: [0x0080, 0x0100, 2],      // forward (XBUTTON2)
};
const WHEEL = 0x0800, HWHEEL = 0x1000;
const K_EXT = 0x1, K_UP = 0x2, K_UNICODE = 0x4, K_SCAN = 0x8;

// KeyboardEvent.code -> [scan code, extended]
const SCAN = {
  Escape: [0x01], Minus: [0x0c], Equal: [0x0d], Backspace: [0x0e], Tab: [0x0f],
  BracketLeft: [0x1a], BracketRight: [0x1b], Enter: [0x1c], ControlLeft: [0x1d],
  Semicolon: [0x27], Quote: [0x28], Backquote: [0x29], ShiftLeft: [0x2a],
  Backslash: [0x2b], Comma: [0x33], Period: [0x34], Slash: [0x35], ShiftRight: [0x36],
  NumpadMultiply: [0x37], AltLeft: [0x38], Space: [0x39], CapsLock: [0x3a],
  NumLock: [0x45, 1], ScrollLock: [0x46], Numpad7: [0x47], Numpad8: [0x48],
  Numpad9: [0x49], NumpadSubtract: [0x4a], Numpad4: [0x4b], Numpad5: [0x4c],
  Numpad6: [0x4d], NumpadAdd: [0x4e], Numpad1: [0x4f], Numpad2: [0x50],
  Numpad3: [0x51], Numpad0: [0x52], NumpadDecimal: [0x53], IntlBackslash: [0x56],
  F11: [0x57], F12: [0x58],
  NumpadEnter: [0x1c, 1], ControlRight: [0x1d, 1], NumpadDivide: [0x35, 1],
  PrintScreen: [0x37, 1], AltRight: [0x38, 1], Home: [0x47, 1], ArrowUp: [0x48, 1],
  PageUp: [0x49, 1], ArrowLeft: [0x4b, 1], ArrowRight: [0x4d, 1], End: [0x4f, 1],
  ArrowDown: [0x50, 1], PageDown: [0x51, 1], Insert: [0x52, 1], Delete: [0x53, 1],
  MetaLeft: [0x5b, 1], MetaRight: [0x5c, 1], OSLeft: [0x5b, 1], OSRight: [0x5c, 1],
  ContextMenu: [0x5d, 1],
};
'1234567890'.split('').forEach((d, i) => { SCAN[`Digit${d}`] = [0x02 + i]; });
'QWERTYUIOP'.split('').forEach((c, i) => { SCAN[`Key${c}`] = [0x10 + i]; });
'ASDFGHJKL'.split('').forEach((c, i) => { SCAN[`Key${c}`] = [0x1e + i]; });
'ZXCVBNM'.split('').forEach((c, i) => { SCAN[`Key${c}`] = [0x2c + i]; });
for (let i = 1; i <= 10; i++) SCAN[`F${i}`] = [0x3a + i];

// Keys that only work as virtual-key codes.
const VK = {
  Pause: 0x13, AudioVolumeMute: 0xad, AudioVolumeDown: 0xae, AudioVolumeUp: 0xaf,
  MediaTrackNext: 0xb0, MediaTrackPrevious: 0xb1, MediaStop: 0xb2, MediaPlayPause: 0xb3,
};

function mouseEvent(flags, data = 0) {
  win.sendMouse(1, { type: 0, mi: { dx: 0, dy: 0, mouseData: data >>> 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } }, win.SIZE);
}
function keyEvent(vk, scan, flags) {
  win.sendKey(1, { type: 1, ki: { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 }, pad: [0, 0, 0, 0, 0, 0, 0, 0] }, win.SIZE);
}

function sendCode(code, up) {
  if (Object.hasOwn(SCAN, code)) {
    const [scan, ext] = SCAN[code];
    keyEvent(0, scan, K_SCAN | (ext ? K_EXT : 0) | (up ? K_UP : 0));
    return true;
  }
  if (Object.hasOwn(VK, code)) {
    keyEvent(VK[code], 0, up ? K_UP : 0);
    return true;
  }
  return false;
}

const num = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (n, m) => Math.max(-m, Math.min(m, n));
const known = (c) => typeof c === 'string' && (Object.hasOwn(SCAN, c) || Object.hasOwn(VK, c));
const TYPES = new Set(['move', 'down', 'up', 'wheel', 'kd', 'ku', 'combo', 'type']);

class InputController {
  constructor() {
    this.held = new Map(); // viewerId -> { keys:Set, buttons:Set }
    this.display = null;
    this.window = 0;     // when sharing one window: its handle
    this.off = false;    // when sharing a camera: there's nothing to control
    this.events = 0;       // counted everywhere, handy for testing on non-Windows
  }

  setDisplay(display) { this.display = display; this.window = 0; this.off = false; }
  setWindow(hwnd) { this.window = hwnd; this.off = false; }
  setOff() { this.off = true; }

  state(id) {
    if (!this.held.has(id)) this.held.set(id, { keys: new Set(), buttons: new Set() });
    return this.held.get(id);
  }

  moveTo(x, y) {
    if (!num(x) || !num(y)) return;
    if (this.window) {
      const r = win && win.frame(this.window);
      if (r) win.SetCursorPos(Math.round(r.left + Math.min(1, Math.max(0, x)) * (r.right - r.left - 1)), Math.round(r.top + Math.min(1, Math.max(0, y)) * (r.bottom - r.top - 1)));
      return;
    }
    const d = this.display || screen.getPrimaryDisplay();
    const b = d.bounds;
    const px = b.x + Math.min(1, Math.max(0, x)) * (b.width - 1);
    const py = b.y + Math.min(1, Math.max(0, y)) * (b.height - 1);
    if (win) {
      const p = screen.dipToScreenPoint({ x: px, y: py });
      win.SetCursorPos(Math.round(p.x), Math.round(p.y));
    }
  }

  handle(id, m) {
    if (!TYPES.has(m.t) || this.off) return;
    this.events++;
    const st = this.state(id);
    switch (m.t) {
      case 'move':
        this.moveTo(m.x, m.y);
        break;
      case 'down':
      case 'up': {
        const btn = Object.hasOwn(MOUSE, m.b) ? MOUSE[m.b] : null;
        if (!btn) return;
        if (typeof m.x === 'number') this.moveTo(m.x, m.y);
        if (win) mouseEvent(m.t === 'down' ? btn[0] : btn[1], btn[2]);
        if (m.t === 'down') st.buttons.add(m.b); else st.buttons.delete(m.b);
        break;
      }
      case 'wheel': {
        // Browser: positive dy = scroll down. Windows: positive = scroll up.
        if (!num(m.dx) || !num(m.dy)) return;
        const dy = Math.round(clamp(-m.dy, 50) * 120), dx = Math.round(clamp(m.dx, 50) * 120);
        if (win && dy) mouseEvent(WHEEL, dy);
        if (win && dx) mouseEvent(HWHEEL, dx);
        break;
      }
      case 'kd':
      case 'ku': {
        if (!known(m.code)) return;
        const up = m.t === 'ku';
        if (win) sendCode(m.code, up);
        if (up) st.keys.delete(m.code); else st.keys.add(m.code);
        break;
      }
      case 'combo':
        if (!win || !Array.isArray(m.codes) || m.codes.length > 6 || !m.codes.every(known)) return;
        for (const c of m.codes) sendCode(c, false);
        for (const c of [...m.codes].reverse()) sendCode(c, true);
        break;
      case 'type':
        this.type(String(m.text || '').slice(0, 20000));
        break;
    }
  }

  type(text) {
    if (!win) return;
    for (const ch of text.replace(/\r\n/g, '\n')) {
      if (ch === '\n') { sendCode('Enter', false); sendCode('Enter', true); continue; }
      for (let i = 0; i < ch.length; i++) {
        const u = ch.charCodeAt(i);
        keyEvent(0, u, K_UNICODE);
        keyEvent(0, u, K_UNICODE | K_UP);
      }
    }
  }

  // Release anything a viewer left held down, so keys never get stuck.
  releaseAll(id) {
    const st = this.held.get(id);
    if (!st) return;
    if (win) {
      for (const code of st.keys) sendCode(code, true);
      for (const b of st.buttons) { const btn = MOUSE[b]; if (btn) mouseEvent(btn[1], btn[2]); }
    }
    this.held.delete(id);
  }
}

module.exports = { InputController, supported: isWin };
