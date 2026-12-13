const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ld', {
  state: () => ipcRenderer.invoke('ui:state'),
  onState: (fn) => ipcRenderer.on('ui:state', (_e, s) => fn(s)),
  set: (k, v) => ipcRenderer.invoke('ui:set', k, v),
  connect: (ip, name) => ipcRenderer.invoke('ui:connect', ip, name),
  disconnect: (id) => ipcRenderer.invoke('ui:disconnect', id),
  refresh: () => ipcRenderer.invoke('ui:refresh'),
  sources: () => ipcRenderer.invoke('ui:sources'),
  checkUpdate: () => ipcRenderer.invoke('ui:update-check'),
  installUpdate: () => ipcRenderer.invoke('ui:update-install'),
  copy: (t) => ipcRenderer.invoke('ui:copy', t),
  open: (url) => ipcRenderer.invoke('ui:open', url),
  newPassword: () => ipcRenderer.invoke('ui:new-password'),
  setup: (step, opts) => ipcRenderer.invoke('ui:setup', step, opts),
});
