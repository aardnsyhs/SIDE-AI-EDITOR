'use strict';

const fsDefault = require('fs');
const pathDefault = require('path');
const { spawn: spawnDefault } = require('child_process');
const { buildRenderCompletionSummary } = require('../review_helpers');
const { assertVodUsable } = require('../vodMedia');

const DEFAULT_RENDER_RESULTS_FILE = 'render_results.json';
const DEFAULT_RENDER_HANDOFF_FILE = 'render_handoff.json';

function readRenderResultsDoc(
  outDir,
  fsLib = fsDefault,
  pathLib = pathDefault,
  resultsFileName = DEFAULT_RENDER_RESULTS_FILE,
) {
  const resultsPath = pathLib.join(outDir, resultsFileName);
  if (!fsLib.existsSync(resultsPath)) return null;
  try {
    return JSON.parse(fsLib.readFileSync(resultsPath, 'utf8'));
  } catch {
    return null;
  }
}

function writeRenderResultsDoc(
  outDir,
  jobId,
  incomingSummary,
  fsLib = fsDefault,
  pathLib = pathDefault,
  resultsFileName = DEFAULT_RENDER_RESULTS_FILE,
) {
  const existing = readRenderResultsDoc(outDir, fsLib, pathLib, resultsFileName);
  const mergedByFile = new Map();
  if (existing && Array.isArray(existing.renders)) {
    for (const item of existing.renders) {
      const key = item && (item.filename || (item.output_path ? pathLib.basename(item.output_path) : null));
      if (key) mergedByFile.set(key, item);
    }
  }
  for (const item of (incomingSummary.renders || [])) {
    const key = item && (item.filename || (item.output_path ? pathLib.basename(item.output_path) : null));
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
  const resultsPath = pathLib.join(outDir, resultsFileName);
  const tmpPath = `${resultsPath}.tmp`;
  fsLib.writeFileSync(tmpPath, JSON.stringify(doc, null, 2), 'utf8');
  fsLib.renameSync(tmpPath, resultsPath);
  return doc;
}

/**
 * Register BGM selection, render orchestration, cancellation, output listing, and export delivery IPC handlers.
 */
function registerRenderIpc(ctx) {
  const { ipcMain, dialog, shell, paths, registry, helpers, sendToRenderer, getMainWindow, log } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;
  const spawn = ctx.spawn || spawnDefault;

  const artifactFiles = ctx.artifactFiles || {};
  const handoffFileName = artifactFiles.RENDER_HANDOFF || DEFAULT_RENDER_HANDOFF_FILE;
  const resultsFileName = artifactFiles.RENDER_RESULTS || DEFAULT_RENDER_RESULTS_FILE;

  const { ANALYSIS_CACHE_DIR, VENV_INTEL_PYTHON, RENDER_ORCHESTRATOR } = paths;
  const rendersDirOf = () =>
    typeof ctx.getRendersDir === 'function' ? ctx.getRendersDir() : paths.RENDERS_DIR;
  const {
    DEFAULT_RENDER_ENGINE,
    VALID_RENDER_ENGINES,
    VALID_RENDER_ENCODERS,
    ALLOWED_BGM_EXTENSIONS,
    assertSafeJobId,
    validateBgmPathFormat,
    ffprobeExec,
    buildWorkerEnv,
    resolveSafeRenderOutputPath,
    enrichRenderOutputsWithResults,
    canSaveApprovedRenderCopy,
  } = helpers;
  const summarizeCompletion = helpers.buildRenderCompletionSummary || buildRenderCompletionSummary;

  ipcMain.handle('vod:select-bgm-file', async () => {
    const res = await dialog.showOpenDialog(getMainWindow() || undefined, {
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
    if (registry.hasRenderer(jobId)) {
      throw new Error(`A render job is already running for job ID "${jobId}"`);
    }

    const handoffPath = path.join(ANALYSIS_CACHE_DIR, jobId, handoffFileName);
    if (!fs.existsSync(handoffPath)) {
      throw new Error(`No render_handoff.json found for job ID "${jobId}". Export handoff first.`);
    }

    // A reference VOD that moved or changed must fail here with a
    // clear message, not render from a different file. When the
    // registry resolves a relinked path, that resolved path is what
    // the orchestrator must read, so the handoff source_path is
    // rewritten atomically before spawn. Discarding the resolved
    // path would render from the stale pre-relink location.
    try {
      const handoffDoc = JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
      if (handoffDoc && handoffDoc.vod_id && helpers.loadRegistry) {
        const record = (helpers.loadRegistry().vods || []).find(
          (vod) => vod.id === handoffDoc.vod_id,
        );
        if (record) {
          const resolvedSourcePath = assertVodUsable(
            record,
            handoffDoc.source_path,
            { fs, mediaDir: paths.MEDIA_DIR },
          );
          if (
            resolvedSourcePath &&
            resolvedSourcePath !== handoffDoc.source_path
          ) {
            const updated = { ...handoffDoc, source_path: resolvedSourcePath };
            const tmpPath = `${handoffPath}.tmp`;
            fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2), 'utf8');
            fs.renameSync(tmpPath, handoffPath);
          }
        } else if (
          handoffDoc.source_path &&
          !fs.existsSync(handoffDoc.source_path)
        ) {
          throw new Error(
            `Render source file is missing and its VOD record was not found: ${handoffDoc.source_path}. Re-import or relink the VOD first.`,
          );
        }
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        // Invalid JSON handled by orchestrator
      } else {
        throw err;
      }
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

    const outDir = path.join(rendersDirOf(), jobId);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const workerEnv = buildWorkerEnv();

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

    registry.registerRenderer(jobId, proc);

    let buffer = '';
    let completedSummary = null;

    function processRenderStdoutLine(line) {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        if (msg && msg.event === 'completed') {
          completedSummary = summarizeCompletion(msg);
          writeRenderResultsDoc(outDir, jobId, completedSummary, fs, path, resultsFileName);
          sendToRenderer('vod:render-event', {
            ...msg,
            summary: completedSummary,
            allPassed: completedSummary.allPassed,
          });
        } else {
          sendToRenderer('vod:render-event', msg);
        }
      } catch {
        // Non-JSON log output from renderer, ignore.
      }
    }

    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        processRenderStdoutLine(line);
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) log.error(`[renderer:${jobId}] ${text}`);
    });

    proc.on('close', (code) => {
      if (buffer && buffer.trim()) {
        processRenderStdoutLine(buffer);
        buffer = '';
      }
      registry.removeRenderer(jobId, proc);
      if (code === 0) {
        const summary = completedSummary || summarizeCompletion({ renders: [] });
        sendToRenderer('vod:render-event', {
          event: 'render_finished',
          job_id: jobId,
          status: summary.status,
          allPassed: summary.allPassed,
          renders: summary.renders,
          summary,
        });
        // Auto-archive hook, wired by colabIpc on the shared context.
        // Fire and forget: archiving must never fail a finished render.
        if (typeof ctx.onRenderCompleted === 'function') {
          try {
            ctx.onRenderCompleted(jobId);
          } catch (err) {
            if (log && typeof log.warn === 'function') {
              log.warn('drive_auto_archive_hook_failed', {
                jobId,
                error: err && err.message ? err.message : String(err),
              });
            }
          }
        }
      } else {
        sendToRenderer('vod:render-event', {
          event: 'render_error',
          job_id: jobId,
          message: `Render orchestrator exited with code ${code}`,
        });
      }
    });

    proc.on('error', (err) => {
      registry.removeRenderer(jobId, proc);
      sendToRenderer('vod:render-event', {
        event: 'render_error',
        job_id: jobId,
        message: err.message,
      });
    });

    return { ok: true, jobId, outDir, engine: selectedEngine, encoder: selectedEncoder };
  });

  ipcMain.handle('vod:cancel-render', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const proc = registry.getRenderer(jobId);
    if (proc) {
      registry.terminateProcessTree(proc);
      registry.removeRenderer(jobId, proc);
      sendToRenderer('vod:render-event', {
        event: 'render_canceled',
        job_id: jobId,
      });
    }
    return { ok: true };
  });

  ipcMain.handle('vod:get-render-outputs', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const outDir = path.join(rendersDirOf(), jobId);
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
    const resultsDoc = readRenderResultsDoc(outDir, fs, path, resultsFileName);
    return enrichRenderOutputsWithResults(rawEntries, resultsDoc);
  });

  ipcMain.handle('vod:reveal-render-output', async (_e, { jobId, filename = null }) => {
    assertSafeJobId(jobId);
    const outDir = path.resolve(rendersDirOf(), jobId);
    if (filename) {
      const targetPath = resolveSafeRenderOutputPath(rendersDirOf(), jobId, filename);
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

  ipcMain.handle('vod:save-render-copy', async (_e, { jobId, filename, destinationPath = null }) => {
    assertSafeJobId(jobId);
    const sourcePath = resolveSafeRenderOutputPath(rendersDirOf(), jobId, filename);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Rendered output file not found: ${filename}`);
    }

    const outDir = path.resolve(rendersDirOf(), jobId);
    const resultsDoc = readRenderResultsDoc(outDir, fs, path, resultsFileName);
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
      const saveRes = await dialog.showSaveDialog(getMainWindow() || undefined, {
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

module.exports = {
  registerRenderIpc,
  readRenderResultsDoc,
  writeRenderResultsDoc,
};
