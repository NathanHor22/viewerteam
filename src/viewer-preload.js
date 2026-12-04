// Bridge for viewer windows opened inside the app: connection and clipboard sync.
const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('viewer:info') || {};
contextBridge.exposeInMainWorld('localdesk', {
  viewerName: info.name,
  quality: info.quality,
  hz: info.hz,
  readClipboard: () => ipcRenderer.invoke('viewer:clip-read'),
  writeClipboard: (t) => ipcRenderer.send('viewer:clip-write', t),
  openSocket: () => ipcRenderer.send('viewer:open'),
  send: (m) => ipcRenderer.send('viewer:send', m),
  closeSocket: (code) => ipcRenderer.send('viewer:close-socket', code),
  onSocket: (fn) => ipcRenderer.on('viewer:socket', (_e, ev, d) => fn(ev, d)),
  close: () => ipcRenderer.send('viewer:close'),
  setLive: (on) => ipcRenderer.send('viewer:live', on),
  reload: () => ipcRenderer.send('viewer:reload'),
});
