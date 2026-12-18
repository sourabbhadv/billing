'use strict';
const { contextBridge, ipcRenderer } = require('electron');
// Minimal bridge. clearAuthCookies: on sign-out, drop Google/Supabase cookies
// so the next sign-in can choose a different account cleanly.
contextBridge.exposeInMainWorld('lazyDesktop', {
  isDesktop: true,
  platform: process.platform,
  clearAuthCookies: () => ipcRenderer.invoke('lazy:clear-auth-cookies'),
  openWaSender: () => ipcRenderer.invoke('lazy:open-wa'),
  checkForUpdate: () => ipcRenderer.invoke('lazy:check-update'),
});
