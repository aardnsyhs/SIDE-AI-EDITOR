"use strict";

const MIN_CLIP_SEC = 15;
const MAX_CLIP_SEC = 90;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function clampTrimRange({
  trimStartSec,
  trimEndSec,
  totalDurationSec,
  edge = "range",
  pointerSec,
} = {}) {
  const total = Number.isFinite(totalDurationSec)
    ? Math.max(0, totalDurationSec)
    : 0;
  const maxDuration = Math.min(MAX_CLIP_SEC, total);
  const minDuration = Math.min(MIN_CLIP_SEC, maxDuration);
  let start = clamp(Number.isFinite(trimStartSec) ? trimStartSec : 0, 0, total);
  let end = clamp(
    Number.isFinite(trimEndSec) ? trimEndSec : start + minDuration,
    0,
    total,
  );

  if (end < start) end = start;
  if (end - start < minDuration) {
    end = Math.min(total, start + minDuration);
    if (end - start < minDuration) start = Math.max(0, end - minDuration);
  }
  if (end - start > maxDuration) end = start + maxDuration;

  if (edge === "start") {
    const value = Number.isFinite(pointerSec) ? pointerSec : start;
    start = clamp(value, Math.max(0, end - maxDuration), end - minDuration);
  } else if (edge === "end") {
    const value = Number.isFinite(pointerSec) ? pointerSec : end;
    end = clamp(
      value,
      start + minDuration,
      Math.min(total, start + maxDuration),
    );
  }

  return { trimStartSec: start, trimEndSec: end };
}

module.exports = { clampTrimRange, MAX_CLIP_SEC, MIN_CLIP_SEC };
