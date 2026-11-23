'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  openFileDialog: () => ipcRenderer.invoke('open-file-dialog'),
  probeVideo: (filePath) => ipcRenderer.invoke('probe-video', filePath),
  importVod: (filePath) => ipcRenderer.invoke('import-vod', filePath),
  listVods: () => ipcRenderer.invoke('list-vods'),
  deleteVodRecord: (id) => ipcRenderer.invoke('delete-vod-record', id),
  getThumbnailData: (vodId) => ipcRenderer.invoke('get-thumbnail-data', vodId),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),

  // Menu events pushed from main process to renderer.
  onMenuImportVod: (cb) => {
    ipcRenderer.on('menu-import-vod', cb);
    return () => ipcRenderer.removeListener('menu-import-vod', cb);
  },
});
