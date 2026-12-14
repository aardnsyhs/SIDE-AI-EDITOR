export interface OpenFileDialogResult {
  filePath: string;
  fileName: string;
  fileSize: number;
}

export interface ProbedMediaMeta {
  duration: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  audioChannels: number | null;
  audioSampleRate: number | null;
  fileSize: number | null;
  formatName: string | null;
}

export interface VodRecord {
  id: string;
  originalName: string;
  storedName?: string;
  storedPath?: string;
  importMode?: 'copy' | 'reference';
  sourcePath?: string;
  sourceSize?: number;
  sourceMtimeMs?: number;
  sourceFingerprint?: string;
  sourceStatus?: { mode: string; status: string; path: string | null; message: string | null };
  mediaCleanedAt?: string;
  thumbnailPath?: string | null;
  sha256?: string | null;
  fingerprint?: string | null;
  headerFingerprint?: string | null;
  importedAt?: string;
  status?: string;
  meta?: Partial<ProbedMediaMeta> | null;
  [key: string]: unknown;
}

export interface ListedVodRecord extends VodRecord {
  hasThumbnail: boolean;
}

export interface ImportVodResult {
  duplicate: boolean;
  vod: VodRecord;
}

export interface DeleteVodResult {
  ok: true;
}

export interface AppInfo {
  version: string;
  dataDir: string;
  mediaDir: string;
  ffprobeAvailable: boolean;
}

export interface StartAnalysisParams {
  vodId: string;
  vodPath: string;
  durationSec?: number;
  hasAudio?: boolean;
  hasVideo?: boolean;
  resumeJobId?: string;
}

export interface StartAnalysisResult {
  jobId: string;
  jobDir: string;
}

export type CancelAnalysisResult =
  | {
      ok: true;
      jobId: string;
      status: 'cancel_requested' | 'CANCELED' | string;
    }
  | {
      ok: false;
      jobId: string;
      status?: 'COMPLETED' | 'FAILED' | string;
      error: string;
    };

export interface PauseAnalysisResult {
  ok: true;
}

export interface GetActiveAnalysisParams {
  vodId?: string;
  jobId?: string;
}

export interface ActiveAnalysisState {
  isAnalyzing: boolean;
  active: boolean;
  jobId: string | null;
  vodId: string | null;
}

// Phase 2 durability: the reconciled Colab job state. `status` is the
// derived job status, `health` the runtime health enum, and the re-attach
// fields say whether the job can be resumed on its live session.
export interface ColabDriveIssue {
  code: string;
  message: string;
  action: string;
}

export interface ColabDriveStatus {
  enabled: boolean;
  folderId: string | null;
  folderName: string;
  archiveFolderId: string | null;
  archiveFolderName: string;
  autoArchive: boolean;
  autoPrune: boolean;
  clientConfigured: boolean;
  authenticated: boolean;
  driveScopeGranted: boolean;
  backupFolderReady: boolean;
  archiveFolderReady: boolean;
  ready: boolean;
  issues: ColabDriveIssue[];
}

export interface ColabArchiveJobStatus {
  jobId: string;
  hasManifest: boolean;
  updatedAt: string | null;
  lastError: string | null;
  verified: number;
  failed: number;
  pruned: number;
  files: Array<Record<string, unknown>>;
}

export interface ColabArchiveResult {
  ok: boolean;
  jobId: string;
  archived?: number;
  failed?: number;
  pruned: number;
  error?: string;
}

export interface StorageSettings {
  rendersDir: string;
  defaultRendersDir: string;
  configuredRendersDir: string | null;
  rendersDirSource: string;
  rendersDirError: string | null;
  mediaAutoClean: boolean;
}

export interface StorageJob {
  jobId: string;
  analysisBytes: number;
  renderBytes: number;
  hasManifest: boolean;
  archiveStatus: string;
  location: string;
  verifiedFiles: number;
  failedFiles: number;
  prunedFiles: number;
  prunableBytes: number;
  lastError: string | null;
}

export interface StorageOverview {
  rendersDir: string;
  categories: Array<{ key: string; label: string; dir: string | null; bytes: number; files: number }>;
  totalBytes: number;
  jobs: StorageJob[];
  prunableBytes: number;
  prunableJobs: number;
  settings: StorageSettings;
}

export interface ColabReconciledState {
  jobId: string;
  vodId: string | null;
  source: string | null;
  backend: string | null;
  status: string;
  health: string;
  active: boolean;
  hasCandidateResults: boolean;
  needsRecovery: boolean;
  errorMessage: string | null;
  lastVerifiedStage: string | null;
  verifiedStages: string[];
  retryFromStage: string;
  retryFromScratch: boolean;
  derivedCompleted: boolean;
  derivedProvenance: string | null;
  canReattach: boolean;
  reattachOffer: boolean;
  reattachNeedsProbe: boolean;
  reattachSessionName: string | null;
  orphaned: boolean;
  sessionRecord: Record<string, unknown>;
}

export interface ColabActiveJobState {
  active: boolean;
  jobId: string | null;
  vodId: string | null;
  backend: string | null;
  status: string | null;
  health: string | null;
  reconciled: boolean;
  hasCandidateResults: boolean;
  needsRecovery: boolean;
  errorMessage: string | null;
  lastVerifiedStage: string | null;
  retryFromStage: string | null;
  retryFromScratch: boolean;
  derivedCompleted: boolean;
  canReattach: boolean;
  reattachOffer: boolean;
  reattachNeedsProbe: boolean;
  orphaned: boolean;
}

export interface ColabReattachResult {
  ok: boolean;
  jobId: string;
  backend?: string | null;
  runtimeId?: string | null;
  reason?: string;
  health?: string;
  error?: string;
}

export interface ColabStopOrphanedResult {
  ok: boolean;
  jobId: string;
  backend?: string | null;
  sessionName?: string;
  stopped?: boolean;
  needsConfirmation?: boolean;
  message?: string;
  error?: string;
}

export interface ColabStartupReconciliation {
  ranAt: string;
  jobs: ColabReconciledState[];
}

export interface AnalysisCheckpoint {
  job_id: string;
  vod_id: string;
  vod_path?: string;
  total_chunks?: number;
  chunk_duration_sec?: number;
  status: string;
  completed_chunk_indices?: number[];
  error_message?: string | null;
  created_at?: string;
  updated_at?: string;
  wav_path?: string | null;
  triage_ledger_path?: string | null;
  detailed_evidence_path?: string | null;
  visual_evidence_path?: string | null;
  candidate_highlights_path?: string | null;
  [key: string]: unknown;
}

export type ReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface PersistedReviewCandidate {
  status?: ReviewStatus | null;
  trim_start_sec?: number | null;
  trim_end_sec?: number | null;
  crop_offset_x?: number | null;
  notes?: string | null;
  subtitle_cards?: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface ReviewState {
  version?: number;
  job_id: string;
  updated_at?: string | null;
  candidates: Record<string, PersistedReviewCandidate>;
  [key: string]: unknown;
}

export interface SaveReviewStateResult {
  ok: true;
  savedAt: string;
}

export interface HandoffCrop916 {
  x_offset_pct?: number | null;
  top_band_px?: 460 | number | null;
  center_band_px?: 1000 | number | null;
  bottom_band_px?: 460 | number | null;
  [key: string]: unknown;
}

export interface HandoffSubtitleCard {
  id: string;
  text: string;
  startFrame: number;
  endFrame: number;
  source?: 'ai' | 'manual' | null;
  words?: unknown[] | null;
  [key: string]: unknown;
}

export interface HandoffCandidate {
  candidate_id: string;
  trim_start_sec: number;
  trim_end_sec: number;
  crop_9_16?: HandoffCrop916 | null;
  subtitle_cards?: HandoffSubtitleCard[];
  [key: string]: unknown;
}

export interface RendererHandoffPayload {
  job_id: string;
  vod_id?: string;
  source_path?: string;
  source_duration_sec?: number;
  bgm_path?: string | null;
  approved_candidates: HandoffCandidate[];
  [key: string]: unknown;
}

export interface ExportRendererHandoffResult {
  ok: true;
  handoffPath: string;
  exportedAt: string;
  candidateCount: number;
}

export type SelectBgmFileResult =
  | { canceled: true }
  | {
      canceled: false;
      filePath: string;
      filename: string;
      durationSec: number;
      codec: string | null;
      sampleRate: number | null;
    };

export type RenderEngine = 'ffmpeg' | 'remotion';
export type RenderEncoder = 'auto' | 'qsv' | 'cpu';

export interface StartRenderParams {
  jobId: string;
  candidateId?: string | null;
  engine?: RenderEngine;
  encoder?: RenderEncoder;
  bgmPath?: string | null;
}

export interface StartRenderResult {
  ok: true;
  jobId: string;
  outDir: string;
  engine: RenderEngine | string;
  encoder: RenderEncoder | string;
}

export interface CancelRenderResult {
  ok: true;
}

export interface QaGateOutcome {
  status?: string;
  passed?: boolean;
  [key: string]: unknown;
}

export interface RenderOutputItem {
  filename: string;
  filePath: string;
  sizeBytes: number;
  createdAt: string;
  candidate_id: string | null;
  status: string;
  encoder: string | null;
  engine: string | null;
  bgm_applied: boolean;
  qa_passed: boolean;
  qa_status: string;
  failed_gates: string[];
  seven_gates: Record<string, QaGateOutcome> | null;
  approved_export_eligible: boolean;
  [key: string]: unknown;
}

export interface RevealRenderOutputParams {
  jobId: string;
  filename?: string | null;
}

export interface RevealRenderOutputResult {
  ok: true;
  targetPath: string;
}

export interface SaveRenderCopyParams {
  jobId: string;
  filename: string;
  destinationPath?: string | null;
}

export type SaveRenderCopyResult =
  | { ok: false; canceled: true }
  | {
      ok: true;
      destinationPath: string;
      filename: string;
      qa_passed: true;
    };

export interface RenderCompletionSummary {
  renders: unknown[];
  totalCount: number;
  passedCount: number;
  failedCount: number;
  allPassed: boolean;
  status: string;
}

export type RenderEventPayload =
  | { event: 'started'; job_id: string; total_candidates: number; output_directory: string }
  | { event: 'progress'; candidate_id: string; stage: string; percent: number }
  | { event: 'encoder_fallback'; from: string; to: string; reason: string }
  | { event: 'candidate_finished'; index: number; total: number; result: Record<string, unknown> }
  | {
      event: 'completed';
      job_id: string;
      total_rendered: number;
      renders: unknown[];
      summary?: RenderCompletionSummary;
      allPassed?: boolean;
    }
  | {
      event: 'render_finished';
      job_id: string;
      status: string;
      allPassed: boolean;
      renders: unknown[];
      summary: RenderCompletionSummary;
    }
  | { event: 'render_error'; job_id: string; message: string }
  | { event: 'render_canceled'; job_id: string }
  | { event: 'error'; message: string; [key: string]: unknown };

export type AnalysisEventPayload =
  | {
      event: 'progress';
      data: {
        job_id: string;
        stage: string;
        percent: number;
        message: string;
        eta_seconds: number | null;
      };
    }
  | { event: 'paused'; data: { job_id: string; vod_id: string | null; message: string } }
  | { event: 'canceled'; data: { job_id: string; vod_id: string | null; message: string } }
  | {
      event: 'complete';
      data: {
        job_id: string;
        vod_id: string;
        ledger_path: string;
        detailed_evidence_path: string | null;
        visual_evidence_path: string | null;
        candidate_highlights_path: string | null;
        summary: Record<string, unknown>;
      };
    }
  | { event: 'error'; data: { job_id: string; vod_id: string | null; message: string } }
  | { event: 'warning'; data: { job_id?: string; message: string } };

export interface MenuImportVodEvent {
  readonly sender?: unknown;
  readonly senderId?: number;
  [key: string]: unknown;
}

export type ElectronUnsubscribe = () => void;

export interface ElectronAPI {
  openFileDialog(): Promise<OpenFileDialogResult | null>;
  probeVideo(filePath: string): Promise<ProbedMediaMeta>;
  importVod(filePath: string, mode?: 'copy' | 'reference'): Promise<ImportVodResult>;
  relinkVod(vodId: string): Promise<{ ok: boolean; canceled?: boolean; vod?: VodRecord }>;
  listVods(): Promise<ListedVodRecord[]>;
  deleteVodRecord(id: string): Promise<DeleteVodResult>;
  getThumbnailData(vodId: string): Promise<string | null>;
  getAppInfo(): Promise<AppInfo>;

  startAnalysis(params: StartAnalysisParams): Promise<StartAnalysisResult>;
  cancelAnalysis(jobId: string): Promise<CancelAnalysisResult>;
  pauseAnalysis(jobId: string): Promise<PauseAnalysisResult>;
  getActiveAnalysis(params?: GetActiveAnalysisParams): Promise<ActiveAnalysisState>;
  getTriageLedger(jobId: string): Promise<Record<string, unknown> | null>;
  getDetailedEvidence(jobId: string): Promise<Record<string, unknown> | null>;
  getVisualEvidence(jobId: string): Promise<Record<string, unknown> | null>;
  getCandidateHighlights(jobId: string): Promise<Record<string, unknown> | null>;
  getAnalysisStatus(jobId: string): Promise<AnalysisCheckpoint | null>;

  getReviewState(jobId: string): Promise<ReviewState>;
  saveReviewState(jobId: string, reviewState: ReviewState): Promise<SaveReviewStateResult>;
  exportRendererHandoff(
    jobId: string,
    handoffData: RendererHandoffPayload
  ): Promise<ExportRendererHandoffResult>;
  getRendererHandoff(jobId: string): Promise<RendererHandoffPayload | null>;
  getVideoUrl(vodId: string): string;

  selectBgmFile(): Promise<SelectBgmFileResult>;
  startRender(params: StartRenderParams): Promise<StartRenderResult>;
  cancelRender(jobId: string): Promise<CancelRenderResult>;
  getRenderOutputs(jobId: string): Promise<RenderOutputItem[]>;
  revealRenderOutput(params: RevealRenderOutputParams): Promise<RevealRenderOutputResult>;
  saveRenderCopy(params: SaveRenderCopyParams): Promise<SaveRenderCopyResult>;

  onRenderEvent(cb: (msg: RenderEventPayload) => void): ElectronUnsubscribe;
  onAnalysisEvent(cb: (msg: AnalysisEventPayload) => void): ElectronUnsubscribe;
  onMenuImportVod(cb: (event: MenuImportVodEvent) => void): ElectronUnsubscribe;

  getColabAuthStatus(): Promise<Record<string, unknown>>;
  getColabDriveStatus(): Promise<ColabDriveStatus>;
  setColabDriveBackupEnabled(enabled: boolean): Promise<ColabDriveStatus>;
  setColabDriveArchiveSettings(settings: { autoArchive?: boolean; autoPrune?: boolean }): Promise<ColabDriveStatus>;
  setupColabDrive(): Promise<ColabDriveStatus>;
  setupColabDriveFolder(): Promise<ColabDriveStatus>;
  getColabArchiveStatus(jobId?: string): Promise<{ drive: ColabDriveStatus; job: ColabArchiveJobStatus | null }>;
  archiveColabJob(jobId: string, prune?: boolean): Promise<ColabArchiveResult>;
  pruneArchivedColabJob(jobId: string): Promise<ColabArchiveResult>;
  getStorageOverview(): Promise<StorageOverview>;
  restoreArchivedJob(jobId: string): Promise<ColabArchiveResult & { restored?: number; skipped?: number }>;
  bulkPruneVerifiedRenders(): Promise<{ ok: boolean; pruned: number; jobs: Array<{ jobId: string; pruned: number }> }>;
  openJobInDrive(jobId: string): Promise<{ ok: true; url: string }>;
  getStorageSettings(): Promise<StorageSettings>;
  chooseRendersDir(): Promise<{ canceled: boolean; settings: StorageSettings }>;
  setRendersDir(path: string | null): Promise<{ canceled: boolean; settings: StorageSettings }>;
  setMediaAutoClean(enabled: boolean): Promise<StorageSettings>;
  onDriveArchiveEvent(cb: (msg: Record<string, unknown>) => void): ElectronUnsubscribe;
  saveColabOAuthConfig(params: { clientId: string; clientSecret?: string }): Promise<Record<string, unknown>>;
  startColabOAuth(): Promise<Record<string, unknown>>;
  getColabManualAuthUrl(): Promise<{ authUrl: string }>;
  completeColabOAuthCode(code: string): Promise<Record<string, unknown>>;
  logoutColab(): Promise<Record<string, unknown>>;
  startColabAnalysis(params: StartAnalysisParams): Promise<{ ok: boolean; jobId: string }>;
  cancelColabAnalysis(jobId: string): Promise<{ ok: boolean; error?: string }>;
  getActiveColabJob(params: { vodId: string }): Promise<ColabActiveJobState>;
  getLastColabProgress(jobId: string): Promise<{ progress: { stage: string | null; percent: number | null; message: string | null } | null }>;
  reconcileColabJob(jobId: string): Promise<ColabReconciledState>;
  reattachColabJob(jobId: string): Promise<ColabReattachResult>;
  stopOrphanedRuntime(jobId: string, confirm: boolean): Promise<ColabStopOrphanedResult>;
  getStartupReconciliation(): Promise<ColabStartupReconciliation>;
  cleanupColabRuntime(): Promise<{ ok: boolean }>;
  getColabBackend(): Promise<{ backend: 'mcp' | 'cli-wsl' }>;
  setColabBackend(backend: 'mcp' | 'cli-wsl'): Promise<{ backend: 'mcp' | 'cli-wsl' }>;
  getColabVlmModel(): Promise<{ vlmModel: 'qwen3-vl-8b-bnb-4bit' | 'qwen2.5-vl-7b' }>;
  setColabVlmModel(vlmModel: 'qwen3-vl-8b-bnb-4bit' | 'qwen2.5-vl-7b'): Promise<{ vlmModel: 'qwen3-vl-8b-bnb-4bit' | 'qwen2.5-vl-7b' }>;
  getColabWhisperModel(): Promise<{ whisperModel: 'large-v3' | 'large-v3-turbo' }>;
  setColabWhisperModel(whisperModel: 'large-v3' | 'large-v3-turbo'): Promise<{ whisperModel: 'large-v3' | 'large-v3-turbo' }>;
  getColabCliStatus(): Promise<Record<string, unknown>>;
  logoutColabCli(): Promise<{ ok: boolean; blocked?: boolean; jobId?: string; vodId?: string; backend?: string; message?: string }>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}
