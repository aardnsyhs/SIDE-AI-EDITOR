'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, protocol, shell } = require('electron');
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

// ---- Paths ----------------------------------------------------------------

const DATA_DIR = path.join(app.getPath('userData'), 'side-editor');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const THUMB_DIR = path.join(DATA_DIR, 'thumbnails');
const REGISTRY_FILE = path.join(DATA_DIR, 'vod-registry.json');

// Analysis cache directory (Slice 3B.1)
const ANALYSIS_CACHE_DIR = path.join(DATA_DIR, 'vod-analysis');
const REPO_ROOT = path.resolve(__dirname, '..');
const SIDE_CACHE_MODEL_DIR = path.join(REPO_ROOT, '.side-cache', 'models');

// Python interpreter in .venv-intelligence (Slice 3B.1 analysis workers)
const VENV_INTEL_PYTHON = path.join(REPO_ROOT, '.venv-intelligence', 'Scripts', 'python.exe');
const ANALYSIS_WORKER = path.join(REPO_ROOT, 'scripts', 'intelligence', 'analysis_worker.py');
const RENDER_ORCHESTRATOR = path.join(REPO_ROOT, 'scripts', 'render_orchestrator.py');
const RENDERS_DIR = path.join(REPO_ROOT, 'out', 'renders');

function ensureDirs() {
  for (const d of [DATA_DIR, MEDIA_DIR, THUMB_DIR, ANALYSIS_CACHE_DIR, RENDERS_DIR]) {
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
  fs.renameSync(tmp, REGISTRY_FILE); // atomic on same filesystem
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
      terminateProcessTree(proc);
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

  // Frame rate: stored as "30000/1001" or "60/1"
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
      terminateProcessTree(proc);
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

// ---- IPC handlers ---------------------------------------------------------

function registerIpc() {
  ipcMain.handle('open-file-dialog', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Select VOD File',
      filters: [
        { name: 'Video Files', extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'ts', 'flv', 'm4v'] },
        { name: 'All Files', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const fp = result.filePaths[0];
    const stat = fs.statSync(fp);
    return { filePath: fp, fileName: path.basename(fp), fileSize: stat.size };
  });

  ipcMain.handle('probe-video', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath) throw new Error('Invalid path');
    if (!fs.existsSync(filePath)) throw new Error('File does not exist');
    if (!fs.statSync(filePath).isFile()) throw new Error('Path is not a file');
    const raw = await ffprobeExec(filePath);
    return parseProbedMeta(raw);
  });

  ipcMain.handle('import-vod', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !filePath) throw new Error('Invalid path');
    if (!fs.existsSync(filePath)) throw new Error('Source file does not exist');

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('Source is not a file');

    // Probe first - reject bad files before touching the registry.
    let meta;
    try {
      const raw = await ffprobeExec(filePath);
      meta = parseProbedMeta(raw);
    } catch (err) {
      throw new Error(`Validation failed: ${err.message}`, { cause: err });
    }

    // Duplicate verification: preliminary filter by size/header, followed by full SHA-256 equality check.
    const fileSize = stat.size;
    const headerFingerprint = computeHeaderFingerprint(filePath);
    const reg = loadRegistry();

    const candidates = reg.vods.filter((v) => {
      const vSize = v.meta?.fileSize || v.fileSize;
      return vSize === fileSize || (v.headerFingerprint && v.headerFingerprint === headerFingerprint);
    });

    let fullSha256 = null;
    if (candidates.length > 0) {
      fullSha256 = await computeFullSha256(filePath);
      for (const candidate of candidates) {
        let candidateSha = candidate.sha256;
        if (!candidateSha && candidate.storedPath && fs.existsSync(candidate.storedPath)) {
          candidateSha = await computeFullSha256(candidate.storedPath);
          candidate.sha256 = candidateSha;
          saveRegistry(reg);
        }
        if (candidateSha === fullSha256) {
          return { duplicate: true, vod: candidate };
        }
      }
    }

    const vodId = `vod_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ext = path.extname(filePath);
    const baseName = path.basename(filePath, ext);
    // Safe filename: strip non-alphanumeric except dash/underscore/dot
    const safeBase = baseName.replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 120);
    let destName = `${safeBase}${ext}`;
    let destPath = path.join(MEDIA_DIR, destName);

    // Collision handling: append vodId segment if name already exists.
    if (fs.existsSync(destPath)) {
      destName = `${safeBase}_${vodId}${ext}`;
      destPath = path.join(MEDIA_DIR, destName);
    }
    assertSafeDest(destPath);

    // Copy file. Use streaming copy to handle large VODs without loading into RAM.
    let finalSha256 = fullSha256;
    try {
      await new Promise((resolve, reject) => {
        const src = fs.createReadStream(filePath);
        const dst = fs.createWriteStream(destPath);
        const hashStream = !finalSha256 ? crypto.createHash('sha256') : null;

        src.on('data', (chunk) => {
          if (hashStream) hashStream.update(chunk);
        });
        src.on('error', (err) => {
          dst.destroy();
          reject(err);
        });
        dst.on('error', (err) => {
          src.destroy();
          reject(err);
        });
        dst.on('finish', () => {
          if (hashStream) finalSha256 = hashStream.digest('hex');
          resolve();
        });
        src.pipe(dst);
      });
    } catch (copyErr) {
      if (fs.existsSync(destPath)) {
        try {
          fs.unlinkSync(destPath);
        } catch (unlinkErr) {
          log.warn('Failed to clean up partial imported media copy:', unlinkErr.message);
        }
      }
      throw new Error(`File copy failed: ${copyErr.message}`, { cause: copyErr });
    }

    try {
      // Extract thumbnail (non-fatal if it fails).
      const thumbPath = await extractThumbnail(destPath, vodId, meta.duration);

      const record = {
        id: vodId,
        originalName: path.basename(filePath),
        storedName: destName,
        storedPath: destPath,
        thumbnailPath: thumbPath,
        sha256: finalSha256,
        fingerprint: finalSha256,
        headerFingerprint,
        importedAt: new Date().toISOString(),
        status: 'imported',
        meta: {
          ...meta,
          fileSize: stat.size,
        },
      };

      reg.vods.push(record);
      saveRegistry(reg);

      return { duplicate: false, vod: record };
    } catch (regErr) {
      // If registration fails, clean up the copied media file
      if (fs.existsSync(destPath)) {
        try {
          fs.unlinkSync(destPath);
        } catch (unlinkErr) {
          log.warn('Failed to clean up unregistered media copy:', unlinkErr.message);
        }
      }
      throw regErr;
    }
  });

  ipcMain.handle('list-vods', async () => {
    const reg = loadRegistry();
    // Strip internal storedPath from renderer; renderer doesn't need raw fs paths.
    return reg.vods.map((v) => ({
      ...v,
      hasThumbnail: !!v.thumbnailPath,
    }));
  });

  ipcMain.handle('delete-vod-record', async (_e, vodId) => {
    if (typeof vodId !== 'string' || !vodId) throw new Error('Invalid id');
    const reg = loadRegistry();
    const idx = reg.vods.findIndex((v) => v.id === vodId);
    if (idx === -1) throw new Error('Record not found');
    const [removed] = reg.vods.splice(idx, 1);
    saveRegistry(reg);
    // Remove stored media and thumbnail; verify paths are inside DATA_DIR
    for (const p of [removed.storedPath, removed.thumbnailPath]) {
      if (p) {
        try {
          assertSafeDataPath(p);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch (unlinkErr) {
          log.warn(`Could not delete stored VOD asset (${p}):`, unlinkErr.message);
        }
      }
    }
    return { ok: true };
  });

  ipcMain.handle('get-thumbnail-data', async (_e, vodId) => {
    if (typeof vodId !== 'string' || !vodId) return null;
    const thumbPath = path.join(THUMB_DIR, `${vodId}.jpg`);
    if (!fs.existsSync(thumbPath)) return null;
    // Return as base64 data URL so the renderer doesn't need fs access.
    const data = fs.readFileSync(thumbPath);
    return `data:image/jpeg;base64,${data.toString('base64')}`;
  });

  ipcMain.handle('get-app-info', async () => ({
    version: app.getVersion(),
    dataDir: DATA_DIR,
    mediaDir: MEDIA_DIR,
    ffprobeAvailable: !!(await new Promise((r) => {
      let done = false;
      const p = spawn('ffprobe', ['-version'], { shell: false, stdio: 'ignore' });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        terminateProcessTree(p);
        r(false);
      }, 5000);
      p.on('close', (c) => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        r(c === 0);
      });
      p.on('error', () => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        r(false);
      });
    })),
  }));
}

// ---- Analysis IPC handlers (Slice 3B.1 & Phase 4B) -----------------------

// Map of active analysis workers: job_id -> child_process
const _activeWorkers = new Map();
// Map of active analysis workers: vod_id -> job_id
const _activeWorkersByVod = new Map();
// Map of active render processes: job_id -> child_process
const _activeRenderers = new Map();

function terminateProcessTree(worker) {
  if (!worker || !worker.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(worker.pid), '/T', '/F'], { shell: false, stdio: 'ignore' });
    } catch (spawnErr) {
      log.warn(`taskkill spawn failed for pid=${worker.pid}; falling back to kill():`, spawnErr.message);
      try {
        worker.kill();
      } catch (killErr) {
        log.debug(`Fallback worker.kill failed for pid=${worker.pid}:`, killErr.message);
      }
    }
  } else {
    try {
      worker.kill('SIGTERM');
    } catch (killErr) {
      log.debug(`worker.kill(SIGTERM) failed for pid=${worker.pid}:`, killErr.message);
    }
  }
}

function terminateAllWorkers(workersMap = _activeWorkers) {
  for (const [jobId, worker] of workersMap.entries()) {
    try {
      terminateProcessTree(worker);
    } catch (err) {
      log.error(`Error terminating worker ${jobId}:`, err);
    }
  }
  workersMap.clear();
  if (workersMap === _activeWorkers) {
    _activeWorkersByVod.clear();
  }

  for (const [jobId, renderer] of _activeRenderers.entries()) {
    try {
      terminateProcessTree(renderer);
    } catch (err) {
      log.error(`Error terminating renderer ${jobId}:`, err);
    }
  }
  _activeRenderers.clear();
}

function registerAnalysisIpc() {
  // Start a coarse VOD analysis job.
  ipcMain.handle('vod:start-analysis', async (_e, params) => {
    const { vodId, vodPath, durationSec, hasAudio, hasVideo, resumeJobId } = params;
    if (!vodId || !vodPath) throw new Error('vodId and vodPath are required');
    if (!fs.existsSync(vodPath)) throw new Error(`VOD file not found: ${vodPath}`);

    // Prevent duplicate concurrent workers for the same VOD
    const existingJobId = _activeWorkersByVod.get(vodId);
    if (existingJobId) {
      const existingWorker = _activeWorkers.get(existingJobId);
      if (existingWorker && existingWorker.exitCode === null && !existingWorker.killed) {
        throw new Error(`An analysis worker is already active for this VOD (job: ${existingJobId})`);
      } else {
        _activeWorkersByVod.delete(vodId);
        _activeWorkers.delete(existingJobId);
      }
    }

    // Validate resumeJobId if provided
    if (resumeJobId) {
      assertSafeJobId(resumeJobId);
      const resumeChkPath = path.join(ANALYSIS_CACHE_DIR, resumeJobId, 'checkpoint.json');
      if (!fs.existsSync(resumeChkPath)) {
        throw new Error(`Cannot resume job ${resumeJobId}: checkpoint file not found`);
      }
      let cp;
      try {
        cp = JSON.parse(fs.readFileSync(resumeChkPath, 'utf8'));
      } catch (err) {
        throw new Error(`Cannot resume job ${resumeJobId}: corrupt checkpoint (${err.message})`, { cause: err });
      }
      if (cp.job_id && cp.job_id !== resumeJobId) {
        throw new Error(`Cannot resume job ${resumeJobId}: checkpoint job_id mismatch`);
      }
      if (cp.vod_id && cp.vod_id !== vodId) {
        throw new Error(`Cannot resume job ${resumeJobId}: checkpoint vod_id mismatch`);
      }
      if (cp.status === 'CANCELED') {
        throw new Error(`Cannot resume job ${resumeJobId}: job has been canceled`);
      }
      if (cp.status === 'COMPLETED') {
        throw new Error(`Cannot resume job ${resumeJobId}: job has already completed`);
      }
      if (cp.status === 'FAILED') {
        throw new Error(`Cannot resume job ${resumeJobId}: job has failed`);
      }
      if (cp.status !== 'PAUSED') {
        throw new Error(`Cannot resume job ${resumeJobId}: job is not in PAUSED state (${cp.status})`);
      }
    }

    // Generate or use resumed job ID: job_{vodId}_{timestamp}
    let jobId = resumeJobId;
    if (!jobId) {
      const ts = Date.now();
      jobId = `job_${vodId}_${ts.toString(36)}`;
    }
    assertSafeJobId(jobId);
    const jobDir = path.join(ANALYSIS_CACHE_DIR, jobId);
    fs.mkdirSync(jobDir, { recursive: true });

    // Write args JSON file for the worker subprocess.
    const argsData = {
      job_id: jobId,
      vod_id: vodId,
      vod_path: vodPath,
      duration_sec: durationSec || 0,
      has_audio: hasAudio !== false,
      has_video: hasVideo !== false,
      cache_root: ANALYSIS_CACHE_DIR,
      model_dir: SIDE_CACHE_MODEL_DIR,
    };
    const argsPath = path.join(jobDir, 'worker_args.json');
    fs.writeFileSync(argsPath, JSON.stringify(argsData, null, 2), 'utf8');

    // Spawn Python analysis worker.
    const workerEnv = {
      ...process.env,
      OMP_NUM_THREADS: '4',
      MKL_NUM_THREADS: '4',
      OPENBLAS_NUM_THREADS: '4',
      PYTHONUNBUFFERED: '1',
    };

    const worker = spawn(VENV_INTEL_PYTHON, [ANALYSIS_WORKER, argsPath], {
      env: workerEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    _activeWorkers.set(jobId, worker);
    _activeWorkersByVod.set(vodId, jobId);

    let buffer = '';
    worker.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete last line
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          // Forward progress, pause, cancel, and completion events to renderer
          if (mainWindow) {
            mainWindow.webContents.send('vod:analysis-event', msg);
          }
        } catch {
          // Not JSON: worker debug output, ignore.
        }
      }
    });

    worker.stderr.on('data', (chunk) => {
      // Log worker errors for debugging; don't forward raw stderr to renderer.
      const text = chunk.toString('utf8').trim();
      if (text) log.error(`[worker:${jobId}] ${text}`);
    });

    worker.on('close', (code) => {
      _activeWorkers.delete(jobId);
      if (_activeWorkersByVod.get(vodId) === jobId) {
        _activeWorkersByVod.delete(vodId);
      }
      if (code !== 0 && mainWindow) {
        mainWindow.webContents.send('vod:analysis-event', {
          event: 'error',
          data: { job_id: jobId, vod_id: vodId, message: `Worker exited with code ${code}` },
        });
      }
    });

    worker.on('error', (err) => {
      _activeWorkers.delete(jobId);
      if (_activeWorkersByVod.get(vodId) === jobId) {
        _activeWorkersByVod.delete(vodId);
      }
      if (mainWindow) {
        mainWindow.webContents.send('vod:analysis-event', {
          event: 'error',
          data: { job_id: jobId, vod_id: vodId, message: err.message },
        });
      }
    });

    return { jobId, jobDir };
  });

  // Cancel an analysis job (running or paused).
  ipcMain.handle('vod:cancel-analysis', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const worker = _activeWorkers.get(jobId);
    const isLiveWorker = !!(worker && worker.exitCode === null && !worker.killed);

    if (isLiveWorker) {
      try {
        worker.stdin.write(JSON.stringify({ command: 'cancel' }) + '\n');
      } catch (writeErr) {
        log.debug(`Cancel stdin write failed for job ${jobId}:`, writeErr.message);
      }
      // Give the worker 3 seconds to clean up gracefully, then force kill tree.
      const killTimer = setTimeout(() => {
        if (_activeWorkers.has(jobId)) {
          terminateProcessTree(worker);
          _activeWorkers.delete(jobId);
          for (const [vId, jId] of _activeWorkersByVod.entries()) {
            if (jId === jobId) _activeWorkersByVod.delete(vId);
          }
        }
      }, 3000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      worker.once('close', () => clearTimeout(killTimer));
      return { ok: true, jobId, status: 'cancel_requested' };
    }

    // No active worker process: handle paused, canceled, or stale checkpoint.
    const jobDir = path.join(ANALYSIS_CACHE_DIR, jobId);
    const chkPath = path.join(jobDir, 'checkpoint.json');
    if (!fs.existsSync(chkPath)) {
      _activeWorkers.delete(jobId);
      return { ok: false, jobId, error: `Checkpoint not found for job ${jobId}` };
    }

    let cp;
    try {
      cp = JSON.parse(fs.readFileSync(chkPath, 'utf8'));
    } catch (err) {
      _activeWorkers.delete(jobId);
      return { ok: false, jobId, error: `Corrupt checkpoint for job ${jobId}: ${err.message}` };
    }

    // Verify job identity provenance
    if (cp.job_id && cp.job_id !== jobId) {
      return {
        ok: false,
        jobId,
        error: `Checkpoint job_id mismatch: expected ${jobId}, found ${cp.job_id}`,
      };
    }
    const vodId = cp.vod_id || null;

    const cleanVodMapping = () => {
      if (vodId && _activeWorkersByVod.get(vodId) === jobId) {
        _activeWorkersByVod.delete(vodId);
      }
      _activeWorkers.delete(jobId);
    };

    if (cp.status === 'PAUSED') {
      // Eligible state for paused-job checkpoint mutation
      cp.status = 'CANCELED';
      cp.updated_at = new Date().toISOString();
      const tmpPath = chkPath + '.tmp';
      fs.writeFileSync(tmpPath, JSON.stringify(cp, null, 2), 'utf8');
      fs.renameSync(tmpPath, chkPath);

      cleanVodMapping();

      if (mainWindow) {
        mainWindow.webContents.send('vod:analysis-event', {
          event: 'canceled',
          data: {
            job_id: jobId,
            vod_id: vodId,
            message: 'Analysis canceled by user',
          },
        });
      }
      return { ok: true, jobId, status: 'CANCELED' };
    }

    if (cp.status === 'CANCELED') {
      // Idempotent success: already canceled
      cleanVodMapping();
      return { ok: true, jobId, status: 'CANCELED' };
    }

    if (cp.status === 'COMPLETED') {
      // Unrelated terminal state: must remain COMPLETED
      return {
        ok: false,
        jobId,
        status: 'COMPLETED',
        error: `Cannot cancel job ${jobId}: job has already completed`,
      };
    }

    if (cp.status === 'FAILED') {
      // Unrelated terminal state: must remain FAILED
      return {
        ok: false,
        jobId,
        status: 'FAILED',
        error: `Cannot cancel job ${jobId}: job has already failed`,
      };
    }

    // RUNNING or other in-progress status with no active worker process.
    // Stale/orphaned state: explicitly mark as FAILED rather than treating as confirmed paused.
    cp.status = 'FAILED';
    cp.error = 'Worker process not active for running job';
    cp.updated_at = new Date().toISOString();
    const tmpPath = chkPath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(cp, null, 2), 'utf8');
    fs.renameSync(tmpPath, chkPath);

    cleanVodMapping();

    if (mainWindow) {
      mainWindow.webContents.send('vod:analysis-event', {
        event: 'error',
        data: {
          job_id: jobId,
          vod_id: vodId,
          message: 'Worker process not active for running job',
        },
      });
    }
    return {
      ok: false,
      jobId,
      status: 'FAILED',
      error: 'Worker process not active for running job',
    };
  });

  // Pause a running analysis job.
  ipcMain.handle('vod:pause-analysis', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const worker = _activeWorkers.get(jobId);
    if (worker) {
      try {
        worker.stdin.write(JSON.stringify({ command: 'pause' }) + '\n');
      } catch (writeErr) {
        log.debug(`Pause stdin write failed for job ${jobId}:`, writeErr.message);
      }
    }
    return { ok: true };
  });

  // Query whether an active analysis job is running.
  ipcMain.handle('vod:get-active-analysis', async (_e, { vodId, jobId } = {}) => {
    if (jobId) {
      assertSafeJobId(jobId);
      const worker = _activeWorkers.get(jobId);
      const isAnalyzing = !!(worker && worker.exitCode === null && !worker.killed);
      return { isAnalyzing, jobId, vodId: null };
    }
    if (vodId) {
      const activeJobId = _activeWorkersByVod.get(vodId);
      if (activeJobId) {
        const worker = _activeWorkers.get(activeJobId);
        const isAnalyzing = !!(worker && worker.exitCode === null && !worker.killed);
        if (isAnalyzing) {
          return { isAnalyzing: true, jobId: activeJobId, vodId };
        } else {
          _activeWorkersByVod.delete(vodId);
          _activeWorkers.delete(activeJobId);
        }
      }
    }
    return { isAnalyzing: false, jobId: null, vodId: null };
  });

  // Load triage ledger from a completed job.
  ipcMain.handle('vod:get-triage-ledger', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const ledgerPath = path.join(ANALYSIS_CACHE_DIR, jobId, 'triage_ledger.json');
    if (!fs.existsSync(ledgerPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    } catch {
      return null;
    }
  });

  // Load detailed audio evidence from a completed/partial job (Slice 3B.2).
  ipcMain.handle('vod:get-detailed-evidence', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const evidencePath = path.join(ANALYSIS_CACHE_DIR, jobId, 'detailed_evidence.json');
    if (!fs.existsSync(evidencePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    } catch {
      return null;
    }
  });

  // Load visual scene and multimodal evidence from a completed/partial job (Slice 3B.3).
  ipcMain.handle('vod:get-visual-evidence', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const evidencePath = path.join(ANALYSIS_CACHE_DIR, jobId, 'visual_evidence.json');
    if (!fs.existsSync(evidencePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    } catch {
      return null;
    }
  });

  // Load canonical candidate highlights from a completed/partial job (Slice 4A).
  ipcMain.handle('vod:get-candidate-highlights', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const highlightsPath = path.join(ANALYSIS_CACHE_DIR, jobId, 'candidate_highlights.json');
    if (!fs.existsSync(highlightsPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(highlightsPath, 'utf8'));
    } catch {
      return null;
    }
  });

  // Load checkpoint status for a job.
  ipcMain.handle('vod:get-analysis-status', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const cpPath = path.join(ANALYSIS_CACHE_DIR, jobId, 'checkpoint.json');
    if (!fs.existsSync(cpPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(cpPath, 'utf8'));
    } catch {
      return null;
    }
  });

  // Load review state (Slice 3B.4)
  ipcMain.handle('vod:get-review-state', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const reviewPath = path.join(ANALYSIS_CACHE_DIR, jobId, 'review_state.json');
    if (!fs.existsSync(reviewPath)) {
      return {
        version: 1,
        job_id: jobId,
        updated_at: null,
        candidates: {},
      };
    }
    try {
      return JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
    } catch {
      return {
        version: 1,
        job_id: jobId,
        updated_at: null,
        candidates: {},
      };
    }
  });

  // Save review state (Slice 3B.4)
  ipcMain.handle('vod:save-review-state', async (_e, { jobId, reviewState }) => {
    assertSafeJobId(jobId);
    validateReviewState(reviewState);
    const jobDir = path.join(ANALYSIS_CACHE_DIR, jobId);
    if (!fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });
    const reviewPath = path.join(jobDir, 'review_state.json');
    const tmpPath = `${reviewPath}.tmp`;
    const toSave = {
      ...reviewState,
      job_id: jobId,
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(tmpPath, JSON.stringify(toSave, null, 2), 'utf8');
    fs.renameSync(tmpPath, reviewPath);
    return { ok: true, savedAt: toSave.updated_at };
  });

  // Export renderer handoff contract (Slice 3B.4)
  ipcMain.handle('vod:export-renderer-handoff', async (_e, { jobId, handoffData }) => {
    assertSafeJobId(jobId);
    validateHandoffContract(handoffData);
    const jobDir = path.join(ANALYSIS_CACHE_DIR, jobId);
    if (!fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });
    const handoffPath = path.join(jobDir, 'render_handoff.json');
    const tmpPath = `${handoffPath}.tmp`;
    const toSave = {
      ...handoffData,
      job_id: jobId,
      exported_at: new Date().toISOString(),
    };
    fs.writeFileSync(tmpPath, JSON.stringify(toSave, null, 2), 'utf8');
    fs.renameSync(tmpPath, handoffPath);
    return {
      ok: true,
      handoffPath,
      exportedAt: toSave.exported_at,
      candidateCount: toSave.approved_candidates.length,
    };
  });

  // Load renderer handoff contract if previously exported (Slice 3B.4)
  ipcMain.handle('vod:get-renderer-handoff', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const handoffPath = path.join(ANALYSIS_CACHE_DIR, jobId, 'render_handoff.json');
    if (!fs.existsSync(handoffPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
    } catch {
      return null;
    }
  });

  function readRenderResultsDoc(outDir) {
    const resultsPath = path.join(outDir, 'render_results.json');
    if (!fs.existsSync(resultsPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
    } catch {
      return null;
    }
  }

  function writeRenderResultsDoc(outDir, jobId, incomingSummary) {
    const existing = readRenderResultsDoc(outDir);
    const mergedByFile = new Map();
    if (existing && Array.isArray(existing.renders)) {
      for (const item of existing.renders) {
        const key = item && (item.filename || (item.output_path ? path.basename(item.output_path) : null));
        if (key) mergedByFile.set(key, item);
      }
    }
    for (const item of (incomingSummary.renders || [])) {
      const key = item && (item.filename || (item.output_path ? path.basename(item.output_path) : null));
      if (key) mergedByFile.set(key, item);
    }
    const mergedRenders = Array.from(mergedByFile.values());
    const doc = {
      version: 1,
      job_id: jobId,
      updated_at: new Date().toISOString(),
      last_run: {
        totalCount: incomingSummary.totalCount,
        passedCount: incomingSummary.passedCount,
        failedCount: incomingSummary.failedCount,
        allPassed: incomingSummary.allPassed,
        status: incomingSummary.status,
      },
      renders: mergedRenders,
    };
    const resultsPath = path.join(outDir, 'render_results.json');
    const tmpPath = `${resultsPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2), 'utf8');
    fs.renameSync(tmpPath, resultsPath);
    return doc;
  }

  // Select and validate a local BGM audio asset before rendering
  ipcMain.handle('vod:select-bgm-file', async () => {
    const res = await dialog.showOpenDialog(mainWindow || undefined, {
      title: 'Select Background Music (BGM) Audio File',
      properties: ['openFile'],
      filters: [
        { name: 'Audio Files', extensions: ALLOWED_BGM_EXTENSIONS.map((e) => e.replace('.', '')) },
      ],
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return { canceled: true };
    }
    const chosen = validateBgmPathFormat(res.filePaths[0]);
    if (!fs.existsSync(chosen) || !fs.statSync(chosen).isFile()) {
      throw new Error(`BGM audio file not found: ${chosen}`);
    }
    const raw = await ffprobeExec(chosen);
    const audioStream = (raw.streams || []).find((s) => s.codec_type === 'audio');
    if (!audioStream) {
      throw new Error('Selected BGM file contains no audio stream');
    }
    const durationSec = parseFloat(raw.format?.duration) || parseFloat(audioStream.duration) || 0;
    if (!(durationSec > 0)) {
      throw new Error('Selected BGM audio file has invalid duration');
    }
    return {
      canceled: false,
      filePath: chosen,
      filename: path.basename(chosen),
      durationSec: Math.round(durationSec * 100) / 100,
      codec: audioStream.codec_name || null,
      sampleRate: audioStream.sample_rate ? parseInt(audioStream.sample_rate, 10) : null,
    };
  });

  // Start rendering approved candidate(s) from render_handoff.json
  ipcMain.handle('vod:start-render', async (_e, {
    jobId,
    candidateId = null,
    engine = DEFAULT_RENDER_ENGINE,
    encoder = 'auto',
    bgmPath = null,
  }) => {
    assertSafeJobId(jobId);
    const selectedEngine = engine || DEFAULT_RENDER_ENGINE;
    if (!VALID_RENDER_ENGINES.includes(selectedEngine)) {
      throw new Error(`Unsupported render engine "${selectedEngine}". Valid options: ${VALID_RENDER_ENGINES.join(', ')}`);
    }
    const selectedEncoder = encoder || 'auto';
    if (!VALID_RENDER_ENCODERS.includes(selectedEncoder)) {
      throw new Error(`Unsupported video encoder "${selectedEncoder}". Valid options: ${VALID_RENDER_ENCODERS.join(', ')}`);
    }
    if (_activeRenderers.has(jobId)) {
      throw new Error(`A render job is already running for job ID "${jobId}"`);
    }

    const handoffPath = path.join(ANALYSIS_CACHE_DIR, jobId, 'render_handoff.json');
    if (!fs.existsSync(handoffPath)) {
      throw new Error(`No render_handoff.json found for job ID "${jobId}". Export handoff first.`);
    }

    let resolvedBgm = bgmPath ? validateBgmPathFormat(bgmPath) : null;
    if (!resolvedBgm) {
      try {
        const handoffDoc = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
        if (handoffDoc && handoffDoc.bgm_path) {
          resolvedBgm = validateBgmPathFormat(handoffDoc.bgm_path);
        }
      } catch {
        // Invalid JSON handled by orchestrator
      }
    }
    if (resolvedBgm) {
      if (!fs.existsSync(resolvedBgm) || !fs.statSync(resolvedBgm).isFile()) {
        throw new Error(`Selected BGM file not found: ${resolvedBgm}`);
      }
      const bgmProbe = await ffprobeExec(resolvedBgm);
      const hasAudioStream = (bgmProbe.streams || []).some((s) => s.codec_type === 'audio');
      if (!hasAudioStream) {
        throw new Error('Selected BGM file contains no audio stream');
      }
    }

    const outDir = path.join(RENDERS_DIR, jobId);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const workerEnv = buildRenderWorkerEnv(process.env, REPO_ROOT);

    const renderArgs = [
      RENDER_ORCHESTRATOR,
      '--handoff', handoffPath,
      '--output-dir', outDir,
      '--engine', selectedEngine,
      '--encoder', selectedEncoder,
    ];
    if (candidateId) {
      renderArgs.push('--candidate', candidateId);
    }
    if (resolvedBgm) {
      renderArgs.push('--bgm', resolvedBgm);
    }

    const proc = spawn(VENV_INTEL_PYTHON, renderArgs, {
      env: workerEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    _activeRenderers.set(jobId, proc);

    let buffer = '';
    let completedSummary = null;
    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg && msg.event === 'completed') {
            completedSummary = buildRenderCompletionSummary(msg);
            writeRenderResultsDoc(outDir, jobId, completedSummary);
            if (mainWindow) {
              mainWindow.webContents.send('vod:render-event', {
                ...msg,
                summary: completedSummary,
                allPassed: completedSummary.allPassed,
              });
            }
          } else if (mainWindow) {
            mainWindow.webContents.send('vod:render-event', msg);
          }
        } catch {
          // Output log line
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) console.error(`[renderer:${jobId}]`, text);
    });

    proc.on('close', (code) => {
      _activeRenderers.delete(jobId);
      if (mainWindow) {
        if (code === 0) {
          const summary = completedSummary || buildRenderCompletionSummary({ renders: [] });
          mainWindow.webContents.send('vod:render-event', {
            event: 'render_finished',
            job_id: jobId,
            status: summary.status,
            allPassed: summary.allPassed,
            renders: summary.renders,
            summary,
          });
        } else {
          mainWindow.webContents.send('vod:render-event', {
            event: 'render_error',
            job_id: jobId,
            message: `Render orchestrator exited with code ${code}`,
          });
        }
      }
    });

    proc.on('error', (err) => {
      _activeRenderers.delete(jobId);
      if (mainWindow) {
        mainWindow.webContents.send('vod:render-event', {
          event: 'render_error',
          job_id: jobId,
          message: err.message,
        });
      }
    });

    return { ok: true, jobId, outDir, engine: selectedEngine, encoder: selectedEncoder };
  });

  // Cancel a running render job
  ipcMain.handle('vod:cancel-render', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const proc = _activeRenderers.get(jobId);
    if (proc) {
      terminateProcessTree(proc);
      _activeRenderers.delete(jobId);
      if (mainWindow) {
        mainWindow.webContents.send('vod:render-event', {
          event: 'render_canceled',
          job_id: jobId,
        });
      }
    }
    return { ok: true };
  });

  // Load outputs of rendered videos for a job (with persisted QA verification metadata)
  ipcMain.handle('vod:get-render-outputs', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const outDir = path.join(RENDERS_DIR, jobId);
    if (!fs.existsSync(outDir)) return [];
    const files = fs.readdirSync(outDir).filter((f) => f.toLowerCase().endsWith('.mp4'));
    const rawEntries = files.map((f) => {
      const filePath = path.join(outDir, f);
      const stat = fs.statSync(filePath);
      return {
        filename: f,
        filePath,
        sizeBytes: stat.size,
        createdAt: stat.birthtime.toISOString(),
      };
    });
    const resultsDoc = readRenderResultsDoc(outDir);
    return enrichRenderOutputsWithResults(rawEntries, resultsDoc);
  });

  // Reveal a rendered MP4 in Explorer or open the job render folder
  ipcMain.handle('vod:reveal-render-output', async (_e, { jobId, filename = null }) => {
    assertSafeJobId(jobId);
    const outDir = path.resolve(RENDERS_DIR, jobId);
    if (filename) {
      const targetPath = resolveSafeRenderOutputPath(RENDERS_DIR, jobId, filename);
      if (!fs.existsSync(targetPath)) {
        throw new Error(`Rendered output file not found: ${filename}`);
      }
      shell.showItemInFolder(targetPath);
      return { ok: true, targetPath };
    }
    if (!fs.existsSync(outDir)) {
      throw new Error(`Render output folder does not exist yet for job "${jobId}"`);
    }
    const errMsg = await shell.openPath(outDir);
    if (errMsg) {
      throw new Error(`Failed to open output folder: ${errMsg}`);
    }
    return { ok: true, targetPath: outDir };
  });

  // Save a copy of a QA-approved rendered MP4 to a user-chosen destination
  ipcMain.handle('vod:save-render-copy', async (_e, { jobId, filename, destinationPath = null }) => {
    assertSafeJobId(jobId);
    const sourcePath = resolveSafeRenderOutputPath(RENDERS_DIR, jobId, filename);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Rendered output file not found: ${filename}`);
    }

    const outDir = path.resolve(RENDERS_DIR, jobId);
    const resultsDoc = readRenderResultsDoc(outDir);
    const enriched = enrichRenderOutputsWithResults([{ filename, filePath: sourcePath }], resultsDoc);
    const record = enriched[0];
    if (!canSaveApprovedRenderCopy(record)) {
      const failedDesc = record && record.failed_gates && record.failed_gates.length > 0
        ? record.failed_gates.join(', ')
        : 'QA verification missing or failed';
      throw new Error(`Export blocked: "${filename}" is not QA-approved (${failedDesc}).`);
    }

    let targetDest = destinationPath;
    if (!targetDest) {
      const saveRes = await dialog.showSaveDialog(mainWindow || undefined, {
        title: 'Save Approved 9:16 MP4',
        defaultPath: filename,
        filters: [{ name: 'MP4 Video', extensions: ['mp4'] }],
      });
      if (saveRes.canceled || !saveRes.filePath) {
        return { ok: false, canceled: true };
      }
      targetDest = saveRes.filePath;
    }

    fs.copyFileSync(sourcePath, targetDest);
    return { ok: true, destinationPath: targetDest, filename, qa_passed: true };
  });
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
          click() { win.webContents.send('menu-import-vod'); },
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

// ---- Window ---------------------------------------------------------------

let mainWindow = null;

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
    show: false, // avoid white flash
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
    registerIpc();
    registerAnalysisIpc();
    createWindow();
  });

  app.on('window-all-closed', () => {
    terminateAllWorkers();
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    terminateAllWorkers();
  });

  app.on('will-quit', () => {
    terminateAllWorkers();
  });

  app.on('activate', () => {
    if (mainWindow === null) createWindow();
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    assertSafeJobId,
    terminateProcessTree,
    terminateAllWorkers,
    _activeWorkers,
    BRAND_INVARIANTS,
    validateReviewState,
    validateHandoffContract,
    resolveMediaFile,
    registerMediaProtocol,
    MEDIA_DIR,
    DATA_DIR,
  };
}
