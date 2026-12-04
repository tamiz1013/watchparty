'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (callback) => {
  const handler = (_event, ...args) => callback(...args);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('desktop', {
  platform: process.platform,
  info: () => ipcRenderer.invoke('app:info'),
  requestMic: () => ipcRenderer.invoke('mic:request'),
  openMicSettings: () => ipcRenderer.invoke('open-mic-settings'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggle-fullscreen'),
  setFullscreen: (on) => ipcRenderer.invoke('window:set-fullscreen', !!on),
  clearStreamingData: () => ipcRenderer.invoke('streaming:clear-data'),
  updates: {
    state: () => ipcRenderer.invoke('update:state'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    onStatus: listen('update:status'),
  },
  onDeepLink: listen('deeplink'),
  onMenu: listen('menu'),
  onFullscreen: listen('fullscreen'),
});
