# ADR-002: Plane 1 Remote GPU Worker (Approved Exception)

- **Status:** Accepted
- **Date:** 2026-12-04
- **Approved by:** Ardiansyah Sulistyo (repository owner), per PRD Section 7
- **Supersedes (in part):** ADR-001 local-only model evaluation (§76, §88) no longer
  covers Plane 1. ADR-001 remains in force for everything else.
- **Governing text:** PRD Section 3.3.1, AGENTS.md Section 7 rule 4

## Context

The PRD and AGENTS.md forbade remote GPU and cloud processing outright
(PRD §4 "Everything runs locally. No remote GPU or cloud render farms";
PRD §3.3 "No CUDA, NVIDIA GPU, or discrete VRAM is available";
AGENTS.md "Explicit Non-Goals: cloud processing"). At the same time, PRD
Section 7 requires explicit human approval before any cloud service usage,
which contemplates cloud usage happening at all. The two positions collided.

Meanwhile, Plane 1 analysis in practice already ran outside the repo on a
user-operated Google Colab Tesla T4 worker, because the models it needs
(Whisper large-v3-turbo and Qwen2.5-VL-7B-Instruct 4-bit) require a GPU and
are not feasible on the target CPU (Intel Core i3-1215U, 16 GB RAM).
The local CPU path defined in ADR-001 (Silero VAD, Faster-Whisper,
YAMNet, Qwen2.5-1.5B via llama.cpp) cannot run those models.

That worker produced the first real Plane 1 output: VOD `9g5HJ3pVg6o`,
80/80 slices, 29 `layak_render` candidates, all PENDING human review.
But it ran from an unversioned notebook, with no documented contract,
no provenance, and no place in the repo that acknowledged it existed.
Every other part of this project demands verifiable results; Plane 1
was the exception, and it was undocumented.

## Decision

Allow Plane 1 analysis, and only Plane 1 analysis, on a user-operated
remote GPU worker (Google Colab Tesla T4; Kaggle 2xT4 as fallback).
Rendering, QA, review, and export remain local. The desktop app makes
no network calls in production.

The full terms are in PRD Section 3.3.1. In short:

- **Scope:** Plane 1 only. Nothing else moves off the local machine.
- **Output is untrusted input** (AGENTS.md Section 7). Worker results are
  validated locally on import. Candidates always enter as `PENDING`;
  the worker never sets approval state.
- **Provenance:** each result records model names, quantization, and the
  commit hash of the worker script that produced it.
- **Failure behavior:** no result means no candidates. No silent fallback
  to a different pipeline.
- **Versioning:** the worker notebook and the merge/import scripts live
  in `worker/` in this repo, so results are reproducible from a pinned
  commit. An unversioned worker run is not a valid Plane 1 result.

## Consequences

- The local CPU Plane 1 path (ADR-001) remains valid and is unchanged.
  The remote worker is an additional, explicitly approved path, not a
  replacement of the local-first design for the app itself.
- The import contract in PRD Section 3.3.1 is a specification, not yet
  an implementation: no importer for Colab results exists in the repo
  yet. Until one exists, results are merged with `worker/merge_colab_candidates.py`
  and imported as files, and must still pass local validation.
- VOD audio contains the voices of other players from a public stream
  recording. Uploading it to the operator's own Google Drive for
  processing is the operator's decision; it is recorded here, not
  resolved here.

## Alternatives considered

- **Keep the ban and declare Colab unofficial.** Rejected: it would
  leave the path that produced all existing candidate data without a
  contract, and the project would keep depending on unverifiable output.
- **Allow cloud processing generally.** Rejected: rendering, QA, and
  review stay local by design. The exception is deliberately narrow.
