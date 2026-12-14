'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  openFileDialog: () => ipcRenderer.invoke('open-file-dialog'),
  probeVideo: (filePath) => ipcRenderer.invoke('probe-video', filePath),
  importVod: (filePath, mode) => ipcRenderer.invoke('import-vod', { filePath, mode }),
  relinkVod: (vodId) => ipcRenderer.invoke('relink-vod', { vodId }),
  listVods: () => ipcRenderer.invoke('list-vods'),
  deleteVodRecord: (id) => ipcRenderer.invoke('delete-vod-record', id),
  getThumbnailData: (vodId) => ipcRenderer.invoke('get-thumbnail-data', vodId),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),

  // Analysis IPC (Slice 3B.1 & 3B.2 & 3B.3 & Phase 4B)
  startAnalysis: (params) => ipcRenderer.invoke('vod:start-analysis', params),
  cancelAnalysis: (jobId) => ipcRenderer.invoke('vod:cancel-analysis', { jobId }),
  pauseAnalysis: (jobId) => ipcRenderer.invoke('vod:pause-analysis', { jobId }),
  getActiveAnalysis: (params) => ipcRenderer.invoke('vod:get-active-analysis', params),
  getTriageLedger: (jobId) => ipcRenderer.invoke('vod:get-triage-ledger', { jobId }),
  getDetailedEvidence: (jobId) => ipcRenderer.invoke('vod:get-detailed-evidence', { jobId }),
  getVisualEvidence: (jobId) => ipcRenderer.invoke('vod:get-visual-evidence', { jobId }),
  getCandidateHighlights: (jobId) => ipcRenderer.invoke('vod:get-candidate-highlights', { jobId }),
  getAnalysisStatus: (jobId) => ipcRenderer.invoke('vod:get-analysis-status', { jobId }),

  // Review & Renderer Handoff (Slice 3B.4)
  getReviewState: (jobId) => ipcRenderer.invoke('vod:get-review-state', { jobId }),
  saveReviewState: (jobId, reviewState) => ipcRenderer.invoke('vod:save-review-state', { jobId, reviewState }),
  exportRendererHandoff: (jobId, handoffData) => ipcRenderer.invoke('vod:export-renderer-handoff', { jobId, handoffData }),
  getRendererHandoff: (jobId) => ipcRenderer.invoke('vod:get-renderer-handoff', { jobId }),
  getVideoUrl: (vodId) => `vod-media://vod/${encodeURIComponent(vodId)}`,

  // Rendering Pipeline Execution (Phase 3 Integration & MVP Delivery)
  selectBgmFile: () => ipcRenderer.invoke('vod:select-bgm-file'),
  startRender: (params) => ipcRenderer.invoke('vod:start-render', params),
  cancelRender: (jobId) => ipcRenderer.invoke('vod:cancel-render', { jobId }),
  getRenderOutputs: (jobId) => ipcRenderer.invoke('vod:get-render-outputs', { jobId }),
  revealRenderOutput: (params) => ipcRenderer.invoke('vod:reveal-render-output', params),
  saveRenderCopy: (params) => ipcRenderer.invoke('vod:save-render-copy', params),
  onRenderEvent: (cb) => {
    const handler = (_e, msg) => cb(msg);
    ipcRenderer.on('vod:render-event', handler);
    return () => ipcRenderer.removeListener('vod:render-event', handler);
  },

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

  // Colab MCP OAuth & Remote Analysis
  getColabAuthStatus: () => ipcRenderer.invoke('colab:get-auth-status'),
  getColabDriveStatus: () => ipcRenderer.invoke('colab:get-drive-status'),
  setColabDriveBackupEnabled: (enabled) => ipcRenderer.invoke('colab:set-drive-backup-enabled', { enabled }),
  setColabDriveArchiveSettings: (settings) => ipcRenderer.invoke('colab:set-drive-archive-settings', settings),
  setupColabDrive: () => ipcRenderer.invoke('colab:setup-drive'),
  setupColabDriveFolder: () => ipcRenderer.invoke('colab:setup-drive-folder'),
  getColabArchiveStatus: (jobId) => ipcRenderer.invoke('colab:get-archive-status', { jobId }),
  archiveColabJob: (jobId, prune) => ipcRenderer.invoke('colab:archive-job', { jobId, prune }),
  pruneArchivedColabJob: (jobId) => ipcRenderer.invoke('colab:prune-archived-job', { jobId }),
  getStorageOverview: () => ipcRenderer.invoke('storage:get-overview'),
  restoreArchivedJob: (jobId) => ipcRenderer.invoke('storage:restore-job', { jobId }),
  bulkPruneVerifiedRenders: () => ipcRenderer.invoke('storage:bulk-prune-verified'),
  openJobInDrive: (jobId) => ipcRenderer.invoke('storage:open-in-drive', { jobId }),
  getStorageSettings: () => ipcRenderer.invoke('storage:get-settings'),
  chooseRendersDir: () => ipcRenderer.invoke('storage:choose-renders-dir'),
  setRendersDir: (path) => ipcRenderer.invoke('storage:set-renders-dir', { path }),
  setMediaAutoClean: (enabled) => ipcRenderer.invoke('storage:set-media-auto-clean', { enabled }),
  onDriveArchiveEvent: (cb) => {
    const handler = (_e, msg) => cb(msg);
    ipcRenderer.on('colab:archive-event', handler);
    return () => ipcRenderer.removeListener('colab:archive-event', handler);
  },
  saveColabOAuthConfig: (params) => ipcRenderer.invoke('colab:save-oauth-config', params),
  startColabOAuth: () => ipcRenderer.invoke('colab:start-oauth'),
  getColabManualAuthUrl: () => ipcRenderer.invoke('colab:get-manual-auth-url'),
  completeColabOAuthCode: (code) => ipcRenderer.invoke('colab:complete-oauth-code', { code }),
  logoutColab: () => ipcRenderer.invoke('colab:logout'),
  startColabAnalysis: (params) => ipcRenderer.invoke('colab:start-analysis', params),
  cancelColabAnalysis: (jobId) => ipcRenderer.invoke('colab:cancel-analysis', { jobId }),
  getActiveColabJob: (params) => ipcRenderer.invoke('colab:get-active-job', params),
  getLastColabProgress: (jobId) => ipcRenderer.invoke('colab:get-last-progress', { jobId }),
  // Phase 2 durability: reconciled state, re-attach, orphaned-runtime
  // stop (ask-first), and the startup reconciliation snapshot.
  reconcileColabJob: (jobId) => ipcRenderer.invoke('colab:reconcile-job', { jobId }),
  reattachColabJob: (jobId) => ipcRenderer.invoke('colab:reattach-job', { jobId }),
  stopOrphanedRuntime: (jobId, confirm) => ipcRenderer.invoke('colab:stop-orphaned-runtime', { jobId, confirm }),
  getStartupReconciliation: () => ipcRenderer.invoke('colab:get-startup-reconciliation'),
  cleanupColabRuntime: () => ipcRenderer.invoke('colab:cleanup-runtime'),
  getColabBackend: () => ipcRenderer.invoke('colab:get-backend'),
  setColabBackend: (backend) => ipcRenderer.invoke('colab:set-backend', { backend }),
  getColabVlmModel: () => ipcRenderer.invoke('colab:get-vlm-model'),
  setColabVlmModel: (vlmModel) => ipcRenderer.invoke('colab:set-vlm-model', { vlmModel }),
  getColabWhisperModel: () => ipcRenderer.invoke('colab:get-whisper-model'),
  setColabWhisperModel: (whisperModel) => ipcRenderer.invoke('colab:set-whisper-model', { whisperModel }),
  getColabCliStatus: () => ipcRenderer.invoke('colab:get-cli-status'),
  logoutColabCli: () => ipcRenderer.invoke('colab:cli-logout'),

  // Reference-video style presets
  importReference: () => ipcRenderer.invoke('reference:import'),
  listReferencePresets: () => ipcRenderer.invoke('reference:list-presets'),
  saveReferencePreset: (preset) => ipcRenderer.invoke('reference:save-preset', { preset }),
  analyzeReference: (path) => ipcRenderer.invoke('reference:analyze', { path }),
  onReferenceEvent: (cb) => {
    const handler = (_e, msg) => cb(msg);
    ipcRenderer.on('reference:event', handler);
    return () => ipcRenderer.removeListener('reference:event', handler);
  },
});
