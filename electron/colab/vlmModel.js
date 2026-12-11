"use strict";

// Selectable Colab VLM checkpoints. Keys mirror VLM_MODELS in
// worker/colab_pipeline.py; the pipeline re-validates the key against
// its own allowlist, so a stale or edited setting can never load an
// arbitrary Hugging Face repo.
const DEFAULT_VLM_MODEL = "qwen3-vl-8b-bnb-4bit";
const VLM_MODEL_OPTIONS = Object.freeze({
  "qwen3-vl-8b-bnb-4bit": Object.freeze({
    key: "qwen3-vl-8b-bnb-4bit",
    modelId: "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit",
    label: "Qwen3-VL-8B bnb-4bit (default)",
  }),
  "qwen2.5-vl-7b": Object.freeze({
    key: "qwen2.5-vl-7b",
    modelId: "Qwen/Qwen2.5-VL-7B-Instruct",
    label: "Qwen2.5-VL-7B (fallback)",
  }),
});

function isValidVlmModel(value) {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(VLM_MODEL_OPTIONS, value)
  );
}

// Persisted-setting read path: missing or corrupt values fall back to
// the default, matching how the backend setting is read.
function normalizeVlmModel(value) {
  return isValidVlmModel(value) ? value : DEFAULT_VLM_MODEL;
}

// Launch path: an explicitly provided invalid selection fails closed
// before any runtime is provisioned.
function resolveVlmModel(value) {
  if (value === undefined || value === null || value === "") {
    return VLM_MODEL_OPTIONS[DEFAULT_VLM_MODEL];
  }
  if (!isValidVlmModel(value)) {
    throw new Error(
      `Invalid vlm_model: ${value}. Expected one of ${Object.keys(VLM_MODEL_OPTIONS).join(", ")}.`,
    );
  }
  return VLM_MODEL_OPTIONS[value];
}

module.exports = {
  DEFAULT_VLM_MODEL,
  VLM_MODEL_OPTIONS,
  isValidVlmModel,
  normalizeVlmModel,
  resolveVlmModel,
};
