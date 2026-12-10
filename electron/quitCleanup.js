"use strict";

// Quit cleanup for Colab sessions (m8). `colab stop` can take seconds per
// session and runtimeManager cleanup runs sequentially, so the old 4s
// shutdown budget raced quit and left sessions behind. The budget here is
// generous on purpose (30s), but a hung cleanup must never block quit
// forever: after the timeout the app logs and proceeds anyway.
const DEFAULT_QUIT_CLEANUP_TIMEOUT_MS = 30_000;

/**
 * Await a cleanup promise, but give up after timeoutMs and resolve with
 * { completed: false, timedOut: true } so the caller can log and proceed.
 * A cleanup rejection resolves as { completed: false, error } instead of
 * throwing, so a failed stop never blocks quit either. The cleanup keeps
 * running in the background after a timeout; it just no longer gates exit.
 */
function waitForCleanupWithTimeout(cleanupFn, opts = {}) {
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_QUIT_CLEANUP_TIMEOUT_MS;
  const log = opts.log || null;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (log && typeof log.warn === "function") {
        log.warn(
          `Quit cleanup timed out after ${timeoutMs}ms; proceeding with quit.`,
        );
      }
      resolve({ completed: false, timedOut: true });
    }, timeoutMs);
    Promise.resolve()
      .then(() => cleanupFn())
      .then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ completed: true, timedOut: false });
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (log && typeof log.warn === "function") {
            log.warn("Quit cleanup failed; proceeding with quit.", err && err.message);
          }
          resolve({ completed: false, timedOut: false, error: err });
        },
      );
  });
}

/**
 * Build an Electron `before-quit` handler that waits for cleanupFn
 * (e.g. stopping all Colab runtimes/sessions) before quitting. The first
 * invocation prevents the default quit, waits, then quits for real; the
 * second invocation (from that quit) lets Electron exit normally.
 */
function createQuitCleanupHandler({ cleanupFn, quitFn, timeoutMs, log } = {}) {
  let quitCleanupDone = false;
  return async function handleBeforeQuit(event) {
    if (quitCleanupDone) return;
    if (typeof cleanupFn !== "function") return;
    if (event && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    quitCleanupDone = true;
    await waitForCleanupWithTimeout(cleanupFn, { timeoutMs, log });
    if (typeof quitFn === "function") quitFn();
  };
}

module.exports = {
  DEFAULT_QUIT_CLEANUP_TIMEOUT_MS,
  waitForCleanupWithTimeout,
  createQuitCleanupHandler,
};
