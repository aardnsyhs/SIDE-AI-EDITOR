'use strict';

const fsDefault = require('fs');
const pathDefault = require('path');

/**
 * Register review-state and renderer-handoff persistence IPC handlers.
 */
function registerReviewIpc(ctx) {
  const { ipcMain, paths, helpers, artifactFiles } = ctx;
  const fs = ctx.fs || fsDefault;
  const path = ctx.path || pathDefault;

  const { ANALYSIS_CACHE_DIR } = paths;
  const { assertSafeJobId, validateReviewState, validateHandoffContract } = helpers;
  const reviewFileName = (artifactFiles && artifactFiles.REVIEW_STATE) || 'review_state.json';
  const handoffFileName = (artifactFiles && artifactFiles.RENDER_HANDOFF) || 'render_handoff.json';

  ipcMain.handle('vod:get-review-state', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const reviewPath = path.join(ANALYSIS_CACHE_DIR, jobId, reviewFileName);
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

  ipcMain.handle('vod:save-review-state', async (_e, { jobId, reviewState }) => {
    assertSafeJobId(jobId);
    validateReviewState(reviewState);
    const jobDir = path.join(ANALYSIS_CACHE_DIR, jobId);
    if (!fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });
    const reviewPath = path.join(jobDir, reviewFileName);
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

  ipcMain.handle('vod:export-renderer-handoff', async (_e, { jobId, handoffData }) => {
    assertSafeJobId(jobId);
    validateHandoffContract(handoffData);
    const jobDir = path.join(ANALYSIS_CACHE_DIR, jobId);
    if (!fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });
    const handoffPath = path.join(jobDir, handoffFileName);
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

  ipcMain.handle('vod:get-renderer-handoff', async (_e, { jobId }) => {
    assertSafeJobId(jobId);
    const handoffPath = path.join(ANALYSIS_CACHE_DIR, jobId, handoffFileName);
    if (!fs.existsSync(handoffPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(handoffPath, 'utf8'));
    } catch {
      return null;
    }
  });
}

module.exports = {
  registerReviewIpc,
};
