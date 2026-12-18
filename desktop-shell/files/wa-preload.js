'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('waDesktop', {
  getState: () => ipcRenderer.invoke('wa:state'),
  connect: () => ipcRenderer.invoke('wa:connect'),
  disconnect: (logout) => ipcRenderer.invoke('wa:disconnect', logout),
  updateSettings: (patch) => ipcRenderer.invoke('wa:settings', patch),
  enqueueTest: (phone, message) => ipcRenderer.invoke('wa:enqueue-test', phone, message),
  act: (cid, action) => ipcRenderer.invoke('wa:act', cid, action),
  onState: (cb) => ipcRenderer.on('wa:state-push', (_e, s) => cb(s)),
});
