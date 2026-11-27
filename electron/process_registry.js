'use strict';

const { spawn } = require('child_process');
const { createLogger } = require('./review_helpers');

const defaultLog = createLogger('process-registry');

function defaultTerminateProcessTree(worker, logger = defaultLog) {
  if (!worker || !worker.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(worker.pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
      });
    } catch (spawnErr) {
      logger.warn(
        `taskkill spawn failed for pid=${worker.pid}; falling back to kill():`,
        spawnErr.message,
      );
      try {
        worker.kill();
      } catch (killErr) {
        logger.debug(`Fallback worker.kill failed for pid=${worker.pid}:`, killErr.message);
      }
    }
  } else {
    try {
      worker.kill('SIGTERM');
    } catch (killErr) {
      logger.debug(`worker.kill(SIGTERM) failed for pid=${worker.pid}:`, killErr.message);
    }
  }
}

/**
 * Create an isolated, injectable registry tracking active analysis workers,
 * VOD-to-job associations, and active render processes.
 */
function createProcessRegistry({ terminateTreeFn = null, logger = null } = {}) {
  const log = logger || defaultLog;
  const terminateTree =
    typeof terminateTreeFn === 'function'
      ? terminateTreeFn
      : (proc) => defaultTerminateProcessTree(proc, log);

  const activeWorkers = new Map();
  const activeWorkersByVod = new Map();
  const activeRenderers = new Map();

  function isProcessLive(proc) {
    return !!(proc && proc.exitCode === null && !proc.killed);
  }

  function registerWorker(jobId, vodId, worker) {
    const prevForVod = vodId ? activeWorkersByVod.get(vodId) : null;
    if (prevForVod && prevForVod !== jobId) {
      activeWorkers.delete(prevForVod);
    }
    if (activeWorkers.has(jobId)) {
      for (const [mappedVodId, mappedJobId] of activeWorkersByVod.entries()) {
        if (mappedJobId === jobId && mappedVodId !== vodId) {
          activeWorkersByVod.delete(mappedVodId);
        }
      }
    }
    activeWorkers.set(jobId, worker);
    if (vodId) {
      activeWorkersByVod.set(vodId, jobId);
    }
  }

  function getWorker(jobId) {
    return activeWorkers.get(jobId);
  }

  function hasWorker(jobId) {
    return activeWorkers.has(jobId);
  }

  function getActiveJobIdForVod(vodId) {
    return activeWorkersByVod.get(vodId);
  }

  function removeWorker(jobId, vodId = null) {
    activeWorkers.delete(jobId);
    if (vodId) {
      if (activeWorkersByVod.get(vodId) === jobId) {
        activeWorkersByVod.delete(vodId);
      }
      return;
    }
    for (const [mappedVodId, mappedJobId] of activeWorkersByVod.entries()) {
      if (mappedJobId === jobId) {
        activeWorkersByVod.delete(mappedVodId);
      }
    }
  }

  function removeVodMapping(vodId) {
    activeWorkersByVod.delete(vodId);
  }

  function registerRenderer(jobId, proc) {
    activeRenderers.set(jobId, proc);
  }

  function getRenderer(jobId) {
    return activeRenderers.get(jobId);
  }

  function hasRenderer(jobId) {
    return activeRenderers.has(jobId);
  }

  function removeRenderer(jobId, proc = null) {
    if (proc !== null && activeRenderers.get(jobId) !== proc) {
      return;
    }
    activeRenderers.delete(jobId);
  }

  function terminateProcessTree(proc) {
    terminateTree(proc);
  }

  function terminateAll(customWorkersMap = null) {
    const targetWorkers = customWorkersMap || activeWorkers;
    for (const [jobId, worker] of targetWorkers.entries()) {
      try {
        terminateTree(worker);
      } catch (err) {
        log.error(`Error terminating worker ${jobId}:`, err);
      }
    }
    targetWorkers.clear();
    if (!customWorkersMap || customWorkersMap === activeWorkers) {
      activeWorkersByVod.clear();
    }

    for (const [jobId, renderer] of activeRenderers.entries()) {
      try {
        terminateTree(renderer);
      } catch (err) {
        log.error(`Error terminating renderer ${jobId}:`, err);
      }
    }
    activeRenderers.clear();
  }

  function getCounts() {
    return {
      workers: activeWorkers.size,
      vodMappings: activeWorkersByVod.size,
      renderers: activeRenderers.size,
    };
  }

  function getLegacyWorkersMap() {
    return activeWorkers;
  }

  return {
    isProcessLive,
    registerWorker,
    getWorker,
    hasWorker,
    getActiveJobIdForVod,
    removeWorker,
    removeVodMapping,
    registerRenderer,
    getRenderer,
    hasRenderer,
    removeRenderer,
    terminateProcessTree,
    terminateAll,
    getCounts,
    getLegacyWorkersMap,
  };
}

module.exports = {
  createProcessRegistry,
  defaultTerminateProcessTree,
};
