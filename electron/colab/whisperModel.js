"use strict";

// Selectable Colab Whisper checkpoints. Keys mirror WHISPER_MODELS in
// worker/colab_pipeline.py; the pipeline re-validates the key against
// its own allowlist. Default large-v3 full (Mazino 2026-12-11);
// turbo remains the fallback.
const DEFAULT_WHISPER_MODEL = "large-v3";
const WHISPER_MODEL_OPTIONS = Object.freeze({
  "large-v3": Object.freeze({
    key: "large-v3",
    modelId: "openai/whisper-large-v3",
    label: "Whisper large-v3 (default)",
  }),
  "large-v3-turbo": Object.freeze({
    key: "large-v3-turbo",
    modelId: "openai/whisper-large-v3-turbo",
    label: "Whisper large-v3-turbo (fallback)",
  }),
});

function isValidWhisperModel(value) {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(WHISPER_MODEL_OPTIONS, value)
  );
}

function normalizeWhisperModel(value) {
  return isValidWhisperModel(value) ? value : DEFAULT_WHISPER_MODEL;
}

function resolveWhisperModel(value) {
  if (value === undefined || value === null || value === "") {
    return WHISPER_MODEL_OPTIONS[DEFAULT_WHISPER_MODEL];
  }
  if (!isValidWhisperModel(value)) {
    throw new Error(
      `Invalid whisper_model: ${value}. Expected one of ${Object.keys(WHISPER_MODEL_OPTIONS).join(", ")}.`,
    );
  }
  return WHISPER_MODEL_OPTIONS[value];
}

module.exports = {
  DEFAULT_WHISPER_MODEL,
  WHISPER_MODEL_OPTIONS,
  isValidWhisperModel,
  normalizeWhisperModel,
  resolveWhisperModel,
};
