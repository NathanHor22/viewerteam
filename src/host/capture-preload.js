const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('capture', {
  config: () => ipcRenderer.invoke('capture:config'),
  signal: (id, msg) => ipcRenderer.send('capture:signal', { id, msg }),
  input: (id, msg) => ipcRenderer.send('capture:input', { id, msg }),
  stats: (s) => ipcRenderer.send('capture:stats', s),
  devices: (d) => ipcRenderer.send('capture:devices', d),
  resetGpu: () => ipcRenderer.send('capture:reset-gpu'),
  ready: () => ipcRenderer.send('capture:ready'),
  on: (ch, fn) => ipcRenderer.on(`capture:${ch}`, (_e, d) => fn(d)),
});
