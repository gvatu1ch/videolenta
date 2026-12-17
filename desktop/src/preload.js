const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('videolenta', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (settings) => ipcRenderer.invoke('settings:set', settings),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  openExternal: (url) => ipcRenderer.invoke('shell:open', url),
  isDesktop: true,
});
