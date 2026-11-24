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

  // Analysis IPC (Slice 3B.1)
  startAnalysis: (params) => ipcRenderer.invoke('vod:start-analysis', params),
  cancelAnalysis: (jobId) => ipcRenderer.invoke('vod:cancel-analysis', { jobId }),
  getTriageLedger: (jobId) => ipcRenderer.invoke('vod:get-triage-ledger', { jobId }),
  getAnalysisStatus: (jobId) => ipcRenderer.invoke('vod:get-analysis-status', { jobId }),

  // Push events from main process to renderer (analysis progress, errors, completion)
  onAnalysisEvent: (cb) => {
    const handler = (_e, msg) => cb(msg);
    ipcRenderer.on('vod:analysis-event', handler);
    return () => ipcRenderer.removeListener('vod:analysis-event', handler);
  },

  // Menu events pushed from main process to renderer.
  onMenuImportVod: (cb) => {
    ipcRenderer.on('menu-import-vod', cb);
    return () => ipcRenderer.removeListener('menu-import-vod', cb);
  },
});
