'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, protocol, shell, safeStorage, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
  createLogger,
  BRAND_INVARIANTS,
  DEFAULT_RENDER_ENGINE,
  VALID_RENDER_ENGINES,
  VALID_RENDER_ENCODERS,
  ALLOWED_BGM_EXTENSIONS,
  validateBgmPathFormat,
  validateReviewState,
  validateHandoffContract,
  resolveMediaFile,
  createMediaProtocolHandler,
  resolveSafeRenderOutputPath,
  buildRenderCompletionSummary,
  enrichRenderOutputsWithResults,
  canSaveApprovedRenderCopy,
  buildRenderWorkerEnv,
} = require('./review_helpers');
const { createProcessRegistry } = require('./process_registry');
const {
  createQuitCleanupHandler,
  DEFAULT_QUIT_CLEANUP_TIMEOUT_MS,
} = require('./quitCleanup');
const { registerVodIpc } = require('./ipc/vodIpc');
const { registerAnalysisIpc } = require('./ipc/analysisIpc');
const { registerReviewIpc } = require('./ipc/reviewIpc');
const { registerRenderIpc } = require('./ipc/renderIpc');
const { registerColabIpc } = require('./ipc/colabIpc');
const { registerReferenceIpc } = require('./ipc/referenceIpc');
const { registerStorageIpc } = require('./ipc/storageIpc');
const { readAppSettings, resolveRendersDir } = require('./appSettings');

let colabRuntimeCleanup = null;

const log = createLogger('main');

// Register custom media scheme as privileged for streaming video in renderer
if (protocol && protocol.registerSchemesAsPrivileged) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'vod-media',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true,
      },
    },
  ]);
}

// ---- Paths & Artifact Constants ------------------------------------------

const isSmokeMode = process.argv.includes('--smoke-test') || process.env.SIDE_SMOKE_TEST === '1';
if (isSmokeMode && app && typeof app.setPath === 'function' && typeof app.getPath === 'function') {
  const hasExplicitUserDataArg = process.argv.some(
    (arg) => typeof arg === 'string' && arg.startsWith('--user-data-dir'),
  );
  if (!hasExplicitUserDataArg) {
    const smokeUserData = process.env.SIDE_SMOKE_USER_DATA
      || path.join(require('os').tmpdir(), `side-editor-smoke-${process.pid}`);
    fs.mkdirSync(smokeUserData, { recursive: true });
    app.setPath('userData', smokeUserData);
  }
}

const DATA_DIR = path.join(app.getPath('userData'), 'side-editor');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const THUMB_DIR = path.join(DATA_DIR, 'thumbnails');
const REGISTRY_FILE = path.join(DATA_DIR, 'vod-registry.json');

const ANALYSIS_CACHE_DIR = path.join(DATA_DIR, 'vod-analysis');
const REPO_ROOT = path.resolve(__dirname, '..');
const SIDE_CACHE_MODEL_DIR = path.join(REPO_ROOT, '.side-cache', 'models');

const VENV_INTEL_PYTHON = path.join(REPO_ROOT, '.venv-intelligence', 'Scripts', 'python.exe');
const ANALYSIS_WORKER = path.join(REPO_ROOT, 'scripts', 'intelligence', 'analysis_worker.py');
const RENDER_ORCHESTRATOR = path.join(REPO_ROOT, 'scripts', 'render_orchestrator.py');
const DEFAULT_RENDERS_DIR = path.join(REPO_ROOT, 'out', 'renders');
const SMOKE_RENDERS_DIR = path.join(DATA_DIR, 'renders');
// Active renders dir: user setting when valid, default otherwise,
// smoke mode always isolated. Refreshed when Settings changes it, and
// every consumer reads it through getRendersDir at call time.
let rendersDirState = resolveRendersDir({
  defaultDir: DEFAULT_RENDERS_DIR,
  smokeDir: SMOKE_RENDERS_DIR,
  isSmokeMode,
  configuredDir: readAppSettings(DATA_DIR).renders_dir,
  mediaDir: MEDIA_DIR,
  analysisDir: ANALYSIS_CACHE_DIR,
});
function getRendersDir() {
  return rendersDirState.rendersDir;
}
function refreshRendersDir() {
  rendersDirState = resolveRendersDir({
    defaultDir: DEFAULT_RENDERS_DIR,
    smokeDir: SMOKE_RENDERS_DIR,
    isSmokeMode,
    configuredDir: readAppSettings(DATA_DIR).renders_dir,
    mediaDir: MEDIA_DIR,
    analysisDir: ANALYSIS_CACHE_DIR,
  });
  return rendersDirState;
}
const RENDERS_DIR = getRendersDir();

const JOB_ARTIFACT_FILES = Object.freeze({
  TRIAGE_LEDGER: 'triage_ledger.json',
  DETAILED_EVIDENCE: 'detailed_evidence.json',
  VISUAL_EVIDENCE: 'visual_evidence.json',
  CANDIDATE_HIGHLIGHTS: 'candidate_highlights.json',
  CHECKPOINT: 'checkpoint.json',
  WORKER_ARGS: 'worker_args.json',
  REVIEW_STATE: 'review_state.json',
  RENDER_HANDOFF: 'render_handoff.json',
  RENDER_RESULTS: 'render_results.json',
});

function ensureDirs() {
  for (const d of [DATA_DIR, MEDIA_DIR, THUMB_DIR, ANALYSIS_CACHE_DIR, getRendersDir()]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }
}

// ---- Registry -------------------------------------------------------------

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_FILE)) {
      return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    }
  } catch {
    // Corrupted registry - start fresh rather than crash.
  }
  return { version: 1, vods: [] };
}

function saveRegistry(reg) {
  const tmp = REGISTRY_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), 'utf8');
  fs.renameSync(tmp, REGISTRY_FILE);
}

// ---- Process Registry & Safe Window Messaging ----------------------------

const registry = createProcessRegistry({ logger: log });

/**
 * Safely deliver an IPC push event to a BrowserWindow without crashing during shutdown races.
 * Expected destroyed-object races are ignored; unexpected send errors propagate cleanly.
 */
function sendToRenderer(win, channel, ...args) {
  if (!win) return false;
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc) return false;
  if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
  try {
    wc.send(channel, ...args);
    return true;
  } catch (err) {
    if (err && /destroyed/i.test(String(err.message || ''))) {
      log.debug(`Skipped sendToRenderer(${channel}) after window destruction`);
      return false;
    }
    throw err;
  }
}

// ---- FFprobe --------------------------------------------------------------

const FFPROBE_TIMEOUT_MS = 30_000;
const MAX_FFPROBE_STDIO_BYTES = 2 * 1024 * 1024;

function ffprobeExec(filePath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ];
    const proc = spawn('ffprobe', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      registry.terminateProcessTree(proc);
      log.error(`ffprobe timed out after ${FFPROBE_TIMEOUT_MS}ms`);
      reject(new Error('ffprobe timed out'));
    }, FFPROBE_TIMEOUT_MS);

    proc.stdout.on('data', (d) => {
      if (stdout.length < MAX_FFPROBE_STDIO_BYTES) {
        stdout += d.toString('utf8').slice(0, MAX_FFPROBE_STDIO_BYTES - stdout.length);
      }
    });
    proc.stderr.on('data', (d) => {
      if (stderr.length < MAX_FFPROBE_STDIO_BYTES) {
        stderr += d.toString('utf8').slice(0, MAX_FFPROBE_STDIO_BYTES - stderr.length);
      }
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code !== 0) return reject(new Error(`ffprobe exited ${code}: ${stderr.trim()}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error('ffprobe output is not valid JSON', { cause: err }));
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      log.error('ffprobe spawn failed:', err.message);
      reject(new Error(`ffprobe spawn failed: ${err.message}`, { cause: err }));
    });
  });
}

function parseProbedMeta(raw) {
  const videoStream = (raw.streams || []).find((s) => s.codec_type === 'video');
  const audioStream = (raw.streams || []).find((s) => s.codec_type === 'audio');
  const fmt = raw.format || {};

  if (!videoStream) throw new Error('No video stream found in file');

  let fps = null;
  const rFrameRate = videoStream.r_frame_rate || videoStream.avg_frame_rate;
  if (rFrameRate && rFrameRate.includes('/')) {
    const [n, d] = rFrameRate.split('/').map(Number);
    if (d !== 0) fps = Math.round((n / d) * 100) / 100;
  }

  return {
    duration: parseFloat(fmt.duration) || parseFloat(videoStream.duration) || null,
    width: videoStream.width || null,
    height: videoStream.height || null,
    fps,
    videoCodec: videoStream.codec_name || null,
    audioCodec: audioStream ? audioStream.codec_name : null,
    audioChannels: audioStream ? audioStream.channels : null,
    audioSampleRate: audioStream ? parseInt(audioStream.sample_rate) : null,
    fileSize: parseInt(fmt.size) || null,
    formatName: fmt.format_name || null,
  };
}

// ---- Thumbnail extraction ------------------------------------------------

const THUMB_TIMEOUT_MS = 15_000;

function extractThumbnail(srcPath, vodId, duration = null) {
  return new Promise((resolve) => {
    const thumbPath = path.join(THUMB_DIR, `${vodId}.jpg`);
    const seekSec = duration && duration > 0 ? (duration >= 5 ? 5 : Math.max(0, duration / 2)) : 0;
    const args = [
      '-ss', seekSec.toString(),
      '-i', srcPath,
      '-vframes', '1',
      '-q:v', '3',
      '-y',
      thumbPath,
    ];
    const proc = spawn('ffmpeg', args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      registry.terminateProcessTree(proc);
      log.warn(`Thumbnail extraction timed out after ${THUMB_TIMEOUT_MS}ms for vodId=${vodId}`);
      resolve(null);
    }, THUMB_TIMEOUT_MS);

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve(code === 0 && fs.existsSync(thumbPath) ? thumbPath : null);
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      log.warn(`Thumbnail ffmpeg spawn error for vodId=${vodId}:`, err.message);
      resolve(null);
    });
  });
}

// ---- File identity and duplicate verification -----------------------------

function computeHeaderFingerprint(filePath) {
  const BUF = 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(BUF);
  const bytesRead = fs.readSync(fd, buf, 0, BUF, 0);
  fs.closeSync(fd);
  return crypto.createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex');
}

function computeFullSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// ---- Safe path guard -----------------------------------------------------

function assertSafeDest(destPath) {
  const resolved = path.resolve(destPath);
  const base = path.resolve(MEDIA_DIR);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    throw new Error('Destination path escapes media directory');
  }
}

function assertSafeDataPath(targetPath) {
  if (!targetPath) return;
  const resolved = path.resolve(targetPath);
  const base = path.resolve(DATA_DIR);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    throw new Error('Target path escapes application data directory');
  }
}

function assertSafeJobId(jobId) {
  if (typeof jobId !== 'string' || !/^job_[a-zA-Z0-9_-]+$/.test(jobId)) {
    throw new Error(`Invalid job ID: ${jobId}`);
  }
}

// ---- Window & IPC Context -------------------------------------------------

let mainWindow = null;

function createIpcContext(overrides = {}) {
  const activeRegistry = overrides.registry || registry;
  const winGetter = overrides.getMainWindow || (() => mainWindow);
  return {
    ipcMain: overrides.ipcMain || ipcMain,
    dialog: overrides.dialog || dialog,
    shell: overrides.shell || shell,
    safeStorage: overrides.safeStorage || safeStorage,
    app: overrides.app || app,
    fs: overrides.fs || fs,
    path: overrides.path || path,
    crypto: overrides.crypto || crypto,
    spawn: overrides.spawn || spawn,
    registry: activeRegistry,
    paths: {
      DATA_DIR,
      MEDIA_DIR,
      THUMB_DIR,
      ANALYSIS_CACHE_DIR,
      RENDERS_DIR: getRendersDir(),
      DEFAULT_RENDERS_DIR,
      REPO_ROOT,
      SIDE_CACHE_MODEL_DIR,
      VENV_INTEL_PYTHON,
      ANALYSIS_WORKER,
      RENDER_ORCHESTRATOR,
      ...(overrides.paths || {}),
    },
    artifactFiles: {
      ...JOB_ARTIFACT_FILES,
      ...(overrides.artifactFiles || {}),
    },
    helpers: {
      assertSafeJobId,
      assertSafeDest,
      assertSafeDataPath,
      loadRegistry,
      saveRegistry,
      ffprobeExec,
      parseProbedMeta,
      extractThumbnail,
      computeHeaderFingerprint,
      computeFullSha256,
      validateBgmPathFormat,
      validateReviewState,
      validateHandoffContract,
      resolveSafeRenderOutputPath,
      buildRenderCompletionSummary,
      enrichRenderOutputsWithResults,
      canSaveApprovedRenderCopy,
      buildWorkerEnv: () => buildRenderWorkerEnv(process.env, REPO_ROOT),
      BRAND_INVARIANTS,
      DEFAULT_RENDER_ENGINE,
      VALID_RENDER_ENGINES,
      VALID_RENDER_ENCODERS,
      ALLOWED_BGM_EXTENSIONS,
      ...(overrides.helpers || {}),
    },
    getRendersDir: overrides.getRendersDir || getRendersDir,
    refreshRendersDir: overrides.refreshRendersDir || refreshRendersDir,
    resolveRendersDir: overrides.resolveRendersDir || (() => rendersDirState),
    sendToRenderer: overrides.sendToRenderer || ((channel, ...args) => sendToRenderer(winGetter(), channel, ...args)),
    getMainWindow: winGetter,
    log: overrides.log || log,
  };
}

// ---- Menu -----------------------------------------------------------------

function buildMenu(win) {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Import VOD...',
          accelerator: 'CmdOrCtrl+O',
          click() { sendToRenderer(win, 'menu-import-vod'); },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: `SIDE AI Video Editor v${app.getVersion()}`,
          enabled: false,
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  ensureDirs();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0a0a0a',
    title: 'SIDE AI Video Editor',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    show: false,
  });

  buildMenu(mainWindow);

  const isDev = process.env.SIDE_DEV === '1';
  if (isDev) {
    mainWindow.loadURL('http://localhost:3131');
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/renderer/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (process.argv.includes('--smoke-test') || process.env.SIDE_SMOKE_TEST === '1') {
      const { runSmokeAndAcceptance } = require('./smoke_runner');
      runSmokeAndAcceptance(mainWindow);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function registerMediaProtocol(deps = {}) {
  const proto = deps.protocolApi !== undefined ? deps.protocolApi : protocol;
  const loadReg = deps.loadReg || loadRegistry;
  const resolveFile = deps.resolveFile || resolveMediaFile;
  const existsSyncFn = deps.existsSyncFn || fs.existsSync;
  const onError = deps.onError || ((err) => console.error('[media-protocol]', err));

  if (!proto || typeof proto.handle !== 'function') {
    return false;
  }

  proto.handle(
    'vod-media',
    createMediaProtocolHandler({
      loadRegistry: loadReg,
      mediaDir: MEDIA_DIR,
      resolveFile,
      existsSyncFn,
      onError,
    }),
  );
  return true;
}

if (app && typeof app.whenReady === 'function') {
  app.whenReady().then(() => {
    registerMediaProtocol();
    const ctx = createIpcContext();
    registerVodIpc(ctx);
    registerAnalysisIpc(ctx);
    registerReviewIpc(ctx);
    registerRenderIpc(ctx);
    const colabCtrl = registerColabIpc(ctx);
    registerReferenceIpc(ctx);
    registerStorageIpc(ctx);
    // Stale RUNNING reconciliation: list-vods reads live state from the
    // local worker registry and both Colab runners, so a RUNNING
    // checkpoint with no live job reads as UNKNOWN after an app restart
    // instead of showing RUNNING forever. Wired here (after all IPC
    // modules register) and read at call time by vodIpc.
    ctx.isAnalysisJobLive = (jobId) => {
      try {
        const worker = registry.getWorker(jobId);
        if (worker && registry.isProcessLive(worker)) return true;
      } catch {
        // Fall through to the Colab runners.
      }
      for (const runner of [colabCtrl.cliRunner, colabCtrl.runner]) {
        if (runner && typeof runner.isJobActive === "function") {
          try {
            if (runner.isJobActive(jobId)) return true;
          } catch {
            // A runner probe failure means "not proven live": keep checking.
          }
        }
      }
      return false;
    };
    colabRuntimeCleanup = () =>
      Promise.allSettled([
        colabCtrl.runtimeManager.cleanupAll(colabCtrl.mcp),
        colabCtrl.cliRunner.cleanupAll(),
      ]);
    // Phase 2: the local worker start path shares the same per-VOD owner
    // checker the Colab runners use, so a live Colab job blocks a local
    // start for the same VOD and vice versa. Read at call time by
    // analysisIpc, like isAnalysisJobLive above.
    ctx.checkAnalysisOwner = colabCtrl.checkAnalysisOwner;
    // Phase 2: reconcile jobs that were RUNNING when the app last ran.
    // Results are surfaced (via colab:get-startup-reconciliation and the
    // review workspace), never silently applied as FAILED or COMPLETED.
    if (typeof colabCtrl.runStartupReconciliation === "function") {
      try {
        colabCtrl.runStartupReconciliation();
      } catch (err) {
        log.warn("colab_startup_reconciliation_failed", err && err.message);
      }
    }
    // Phase 2 power-resume (spec Section 3.9): a sleep gap over 300 s
    // must not false-positive PIPELINE_TIMEOUT. Reset the heartbeat
    // tracker baselines on both runners so the gap counts as unobserved.
    if (powerMonitor && typeof powerMonitor.on === "function") {
      powerMonitor.on("resume", () => {
        let reset = { cli: 0, mcp: 0 };
        try {
          if (typeof colabCtrl.resetHeartbeatBaselines === "function") {
            reset = colabCtrl.resetHeartbeatBaselines();
          }
        } catch (err) {
          log.warn("colab_power_resume_reset_failed", err && err.message);
        }
        log.info("colab_power_resume_heartbeat_reset", reset);
      });
    }
    createWindow();
  });

  app.on('window-all-closed', () => {
    registry.terminateAll();
    if (process.platform !== 'darwin') app.quit();
  });

  // Quit waits for Colab session stops (m8): `colab stop` can take seconds
  // per session and runtimeManager cleanup runs sequentially, so the old
  // 4s budget raced quit and left sessions behind. The handler below
  // waits up to DEFAULT_QUIT_CLEANUP_TIMEOUT_MS (30s), then logs and
  // quits anyway so a hung cleanup never blocks exit forever.
  const handleColabQuitCleanup = createQuitCleanupHandler({
    cleanupFn: () =>
      colabRuntimeCleanup ? colabRuntimeCleanup() : Promise.resolve(),
    quitFn: () => app.quit(),
    timeoutMs: DEFAULT_QUIT_CLEANUP_TIMEOUT_MS,
    log,
  });
  app.on('before-quit', (e) => {
    registry.terminateAll();
    handleColabQuitCleanup(e);
  });

  app.on('will-quit', () => {
    registry.terminateAll();
  });

  app.on('activate', () => {
    if (mainWindow === null) createWindow();
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    assertSafeJobId,
    terminateProcessTree: registry.terminateProcessTree,
    terminateAllWorkers: registry.terminateAll,
    _activeWorkers: registry.getLegacyWorkersMap(),
    sendToRenderer,
    createIpcContext,
    JOB_ARTIFACT_FILES,
    BRAND_INVARIANTS,
    validateReviewState,
    validateHandoffContract,
    resolveMediaFile,
    registerMediaProtocol,
    MEDIA_DIR,
    DATA_DIR,
    getRendersDir,
  };
}
