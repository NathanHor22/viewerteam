const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('capture', {
  config: () => ipcRenderer.invoke('capture:config'),
  signal: (id, msg) => ipcRenderer.send('capture:signal', { id, msg }),
  input: (id, msg) => ipcRenderer.send('capture:input', { id, msg }),
  stats: (s) => ipcRenderer.send('capture:stats', s),
  ready: () => ipcRenderer.send('capture:ready'),
  on: (ch, fn) => ipcRenderer.on(`capture:${ch}`, (_e, d) => fn(d)),
});
