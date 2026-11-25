// Bridge for viewer windows opened inside the app: clipboard sync and
// remembering the other PC's password.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('localdesk', {
  viewerName: ipcRenderer.sendSync('viewer:name'),
  readClipboard: () => ipcRenderer.invoke('viewer:clip-read'),
  writeClipboard: (t) => ipcRenderer.send('viewer:clip-write', t),
  savePassword: (ip, pw) => ipcRenderer.send('viewer:save-password', ip, pw),
  close: () => ipcRenderer.send('viewer:close'),
});
