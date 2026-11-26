# Engineering Standards & Documentation Retrieval Policy

Mandatory technical standards and documentation rules for all AI agents and human edits in `SIDE AI Video Editor` (`D:\SIDE-AI-EDITOR`).

This is a private, single-owner Windows 11 desktop application. Keep code lean, deterministic, debuggable, and strictly local-first. Do not apply open-source community ceremonies or add external/cloud dependencies.

---

## 1. Authority Hierarchy & Document Boundaries

When documents disagree or a task scope is ambiguous, follow this strict order of precedence:

1. **[AGENTS.md](../AGENTS.md):** Cross-agent charter, phase authorization boundaries, brand/QA invariants, security/provenance rules, Git preservation, and reporting format.
2. **[PRD.md](../PRD.md):** Authoritative product requirements, MVP scope, acceptance criteria, and explicit non-goals.
3. **`config/` JSON contracts:** Single Source of Truth runtime specs ([layout.json](../config/layout.json), [typography.json](../config/typography.json), [audio.json](../config/audio.json), [hud_ocr.json](../config/hud_ocr.json)).
4. **`docs/ENGINEERING_STANDARDS.md` (this file):** Mandatory coding, testing, security, runtime verification, and Context7 lookup standards.
5. **`.agents/skills/*/SKILL.md`:** Task-specific procedures for [python-engineering](../.agents/skills/python-engineering/SKILL.md), [electron-react-ts](../.agents/skills/electron-react-ts/SKILL.md), [side-editor](../.agents/skills/side-editor/SKILL.md), [ffmpeg-pipeline](../.agents/skills/ffmpeg-pipeline/SKILL.md), and [video-qa](../.agents/skills/video-qa/SKILL.md).

Never rewrite `PRD.md`, modify `config/*.json`, or bypass phase gates to satisfy an implementation shortcut.

---

## 2. Clean Code, Readability & Idiomatic Practices

- **Small, single-purpose functions:** Keep nesting shallow and return early on invalid state or edge cases. Split functions by distinct responsibility (for example: input parsing vs FFmpeg command assembly vs file cleanup), not arbitrary line counts.
- **No duplicated non-trivial logic:** When two callers or branches repeat parsing, validation, coordinate conversion, or FFmpeg filter construction, extract one shared helper in the owning module or `src/app/utils/`.
- **Exact domain naming:** Reuse established codebase identifiers consistently (`vod_id`, `job_id`, `candidate_id`, `trim_start_sec`, `anchor_y`, `stroke_width_px`) instead of inventing synonyms in new files.
- **Idiomatic language usage:** Write standard Python `3.12` (`pathlib.Path`, `dataclasses`, `contextlib`, built-in generic types) and modern ES/React `18.3` / TypeScript `5.9`. Avoid unnecessary wrapper classes, speculative config flags, or dead compatibility shims.
- **Comment discipline:** Comments explain non-obvious constraints (hardware quirks, coordinate frames, FFmpeg filter order, fail-closed intent), not what the next line does. Never add decorative banners or empty section dividers.

---

## 3. Modern Supported APIs & Deprecation Discipline

- Target verified repository runtimes and packages:
  - Python `3.12.10` in `.venv-intelligence` (`requirements.txt`)
  - Electron `45.4.1`, React `18.3.1`, ReactDOM `18.3.1`, TypeScript `5.9.3`, Remotion `4.0.545`, Webpack `5.113.0` (`package.json`)
  - FFmpeg / FFprobe `9.0.2` on Windows `PATH`
- Do not introduce deprecated APIs, filters, or flags:
  - FFmpeg: never reintroduce `boxblur=25:25`, `eq=brightness=-0.15`, or `-ar 44100`.
  - Python `3.12`: avoid `pkg_resources` in new code, `distutils`, `shell=True` subprocess calls, or `typing.List`/`Dict` aliases when built-in generics apply cleanly. Note that `ctranslate2==4.4.0` internally relies on `setuptools<81` for `pkg_resources`, which must stay pinned until a future authorized upgrade.
  - React `18.3.1`: use `createRoot` (`react-dom/client`), never `ReactDOM.render`, and never emit React `19`-only APIs (`useActionState`, `use()` hook, ref-as-prop without `forwardRef`).
- Verify API deprecation status against exact-version docs before adopting unfamiliar APIs.

---

## 4. Mandatory Version Verification Before Implementation

Before writing or editing code in any subsystem, inspect the live repository pins and installed environment:

| Subsystem | Config / Lockfile Source | Local Runtime Check |
|---|---|---|
| Production & Intelligence Python | [requirements.txt](../requirements.txt) | `.\.venv-intelligence\Scripts\python.exe --version` (`3.12.10`) |
| Root Test Python (stdlib helpers) | Local `.venv` | `.\.venv\Scripts\python.exe --version` (`3.15.2`) |
| Forensics Phase 1-2 Environment | `requirements-forensics.lock` | `.\.venv-forensics\Scripts\python.exe --version` (`3.12.10`) |
| Desktop / Renderer / Remotion | [package.json](../package.json) + `node_modules/<pkg>/package.json` | `node -v` (`v26.13.1`), `electron 45.4.1`, `react 18.3.1`, `typescript 5.9.3` |
| Video / Audio Tools | [docs/RUNTIME_AND_SETUP.md](RUNTIME_AND_SETUP.md) | `ffmpeg -version`, `ffprobe -version` (`9.0.2`) |

Never assume upstream latest behavior (for example Python `3.13+`, React `19`, or `faster-whisper` newer than `1.0.3`) exists in the project runtime.

---

## 5. Version-Aware Documentation Retrieval & Context7 Policy

External library, framework, and runtime lookups must use Context7 MCP (`context7_context7`: `resolve-library-id` followed by `query-docs`) under this strict verification workflow.

### 5.1 Mandatory Context7 Lookup Steps

1. **Identify exact installed version first** using Section 4 (for example `Python 3.12.10`, `React 18.3.1`, `Electron 45.4.1`, `TypeScript 5.9.3`).
2. **Resolve the library ID** with `resolve-library-id` (`libraryName`, focused `query`). Inspect the returned `Versions` field.
3. **Request exact-version documentation** in `query-docs` using the exact `/org/project/version` ID only when that exact installed version is indexed:
   - Exact installed matches verified in Context7: React `18.3.1` (`/react/react/v18.3.1`, plus `/reactjs/react.dev/__branch__v18` for React 18 guides) and TypeScript `5.9.3` (`/microsoft/typescript/v5.9.3`).
   - Same-minor, different-patch fallback when exact patch is unindexed: Context7 `/python/cpython` does not index `v3.12.10`. Use `/python/cpython/v3.12.16` only as a **same-minor (`3.12`), different-patch** reference for `.venv-intelligence` (`3.12.10`), never as exact-version documentation.
4. **Disclose gaps and never mislabel substituted versions.** Never silently substitute another major or minor version, and never present documentation from another patch version as exact-version documentation. Whenever an exact installed version (such as Python `3.12.10` or Electron `45.4.1`) is unavailable in Context7, state the version gap explicitly and cross-check against the installed runtime, local package docstrings/source/type declarations, official versioned release notes, and repository tests.
5. **Never treat Context7 output as change authorization.** Documentation examples never authorize upgrading a dependency, installing a new package, editing `config/*.json`, or changing architecture.

### 5.2 Mandatory Fallback Hierarchy (Strict Order)

When Context7 lacks the exact installed version or sufficient API detail, fall back in this strict order, disclose the gap, and record which sources verified the behavior:

1. **Exact-version Context7 documentation** (`/org/project/version` matching the exact installed version).
2. **Cross-checked same-minor Context7 reference** (different patch version, such as `/python/cpython/v3.12.16` for installed Python `3.12.10`), verified against items 3 and 4 below and explicitly labeled as same-minor, different-patch.
3. **Installed local artifacts:** package declarations, source code, type definitions (such as `node_modules/electron/electron.d.ts` or `.venv-intelligence/Lib/site-packages/`), runtime docstrings/behavior, and local regression tests.
4. **Official versioned documentation and release notes** for the exact installed version.
5. **Other reputable sources only when 1-4 fail**, explicitly labeled as secondary and verified against local runtime behavior.

### 5.3 Known Context7 Index Limitations

- **Python `3.12.10` (Same-Minor, Different-Patch Tag Only):** Context7 `/python/cpython` lists tags including `v3.12.16` and `v3.12.3`, with **no `v3.12.10` tag**. Disclose this patch mismatch whenever citing Python `3.12` Context7 results, and verify stdlib signatures, edge cases, or bugfix differences directly against `.venv-intelligence` (`Python 3.12.10`), local docstrings/tests, and official Python `3.12.10` release notes.
- **Electron `45.4.1` (Major Tag Unindexed):** Context7 `/electron/electron` currently lists version tags up to `v44.9.3` with **no `v45` tag**. Disclose explicitly that Context7 lacks an Electron `v45` tag, use `/electron/electron` only for general architectural baseline, and verify exact `45.4.1` signatures, options, and deprecations against installed `node_modules/electron/electron.d.ts` and official Electron `v45.4.1` documentation / release notes.

### 5.4 Practical Lookup & Mismatch Reporting Examples

- **Exact installed-version lookup (TypeScript `5.9.3` compiler options):**
  1. Confirm `node_modules/typescript/package.json` is `5.9.3`.
  2. Call `resolve-library-id(libraryName="TypeScript", query="strict compilerOptions tsconfig")`.
  3. Select exact tag `/microsoft/typescript/v5.9.3` from `Versions`.
  4. Call `query-docs(libraryId="/microsoft/typescript/v5.9.3", query="strict compilerOptions", language="TypeScript")`.
- **Same-minor, different-patch lookup & disclosure (Python `3.12.10` via `/python/cpython/v3.12.16`):**
  1. Confirm `.venv-intelligence` runs `Python 3.12.10`.
  2. Call `resolve-library-id(libraryName="Python", query="subprocess.run timeout Windows")` and confirm `v3.12.10` is not listed.
  3. Query `/python/cpython/v3.12.16` as a same-minor (`3.12`), different-patch reference, then verify behavior locally against `.venv-intelligence\Scripts\python.exe` docstrings/execution and `tests/`.
  4. Report explicitly:
     > `DOCUMENTED` (same-minor, different-patch): Context7 `/python/cpython` does not index `v3.12.10`; `subprocess.run` timeout signature retrieved from `/python/cpython/v3.12.16` and cross-checked (`VERIFIED`) against installed `.venv-intelligence` Python `3.12.10` and `tests/`.
- **Major-version fallback disclosure (Electron `45.4.1`):**
  > `DOCUMENTED` limitation: Context7 `/electron/electron` indexes up to `v44.9.3` (`v45` unavailable). `BrowserWindow` `webPreferences` and `ipcMain.handle` contracts verified against installed `node_modules/electron/electron.d.ts` (`45.4.1`) and [electron/main.js](../electron/main.js).

---

## 6. Architecture, Modularity & Separation of Concerns

Preserve strict boundaries between planes:

- **Plane 1 (`scripts/intelligence/`):** Probabilistic analysis only (`coarse_analyzer.py`, `detailed_analyzer.py`, `whisper_transcriber.py`, `visual_prober.py`, `hud_ocr.py`, `timeline_integrator.py`, `candidate_scorer.py`, `analysis_worker.py`). Outputs advisory evidence artifacts (`triage_ledger.json`, `detailed_evidence.json`, `visual_evidence.json`, `candidate_highlights.json`). Never bypass user review or mutate user VOD originals.
- **Plane 2 (`scripts/render_orchestrator.py`, `scripts/audio_master.py`, `scripts/qa_validate.py`, `src/`):** Deterministic timeline execution and validation reading from `config/*.json`. Never hardcode pixel anchors, font sizes, stroke widths, blur sigmas, or audio targets in renderers or React components.
- **Desktop Shell (`electron/`, `src/app/`):**
  - Keep IPC handlers in [electron/main.js](../electron/main.js) and serialization/projection helpers in [electron/review_helpers.js](../electron/review_helpers.js).
  - Keep renderer pure transforms (`candidateSynthesizer.js`, `subtitleUtils.js`, `reviewPersistence.js`) decoupled from React view state (`src/app/views/`) so Node unit tests (`tests/electron/run_tests.js`) run without DOM/Electron mocks where possible.
  - Preserve `preload.js` as a strict minimal bridge (`contextBridge.exposeInMainWorld`).

---

## 7. Type Safety, Explicit Contracts & Boundary Validation

- **TypeScript (`src/`):** [tsconfig.json](../tsconfig.json) enforces `"strict": true` across `src/**/*` and `remotion.config.ts`. New TS code must compile cleanly without `@ts-ignore` suppressions; document any necessary cast with why runtime validation guarantees the shape.
- **JavaScript / Electron (`electron/`, `src/app/`):** While `.js`/`.jsx` UI files are compiled via Babel (`webpack.electron.js`), validate every IPC payload, file path, numeric bound, and JSON contract at module and process boundaries.
- **Python (`scripts/`, `tests/`):** Annotate all new or edited function parameters and return values using Python `3.12` syntax (`X | None`, `Sequence[str]`, dataclasses/`TypedDict`). Avoid untyped raw dictionaries across module boundaries where structured dataclasses or explicit schema checks belong.
- **Fail-closed parsing:** Untrusted inputs (external JSON, OCR text, renderer handoff payloads, user-selected BGM/VOD file paths) must be validated for type, range, and path safety. Missing or invalid metadata yields `UNKNOWN` or an explicit error, never silent fallback to permissive defaults.

---

## 8. Error Handling, Logging & Resource Cleanup

- **No silent exception swallowing:** Bare `except: pass`, broad `except Exception: pass`, or empty `catch {}` blocks that discard errors are forbidden. Every fallback handler must either re-raise, return a structured error state, or emit a contextual log entry (`job_id`, `candidate_id`, path, return code).
- **Subprocess safety:**
  - Always invoke external binaries (`ffmpeg`, `ffprobe`, `powershell`, Python workers) with explicit argument lists (`shell=False`).
  - Always enforce bounded `timeout` values on child subprocesses and read/truncate stderr on non-zero exits for actionable diagnostics.
  - On cancellation, timeout, or error, terminate spawned child processes/trees and clean up incomplete temp outputs without leaving stale lock or `.tmp` corruption behind.
- **File writes:** Write critical state (`review_state.json`, checkpoints, handoff/render metadata) atomically (`write temp + replace`) or via serialized single-flight queues where concurrency exists.

---

## 9. Testing, Negative Paths & QA Preservation

- **Mandatory test execution after edits:** Run impacted suites after your final edit and report exact `passed, failed, skipped, total` counts:
  - Python: `.\.venv-intelligence\Scripts\python.exe -m pytest <target_or_tests/> --tb=short`
  - Electron / UI logic: `npm run app:test` (`node tests/electron/run_tests.js`)
  - Renderer bundle (when `src/app/` changes): `npm run app:build`
- **Negative-path coverage required:** New logic or bug fixes must test adversarial and failure inputs (malformed JSON, out-of-range timestamps, missing assets, non-zero FFmpeg exit, fail-closed QA rejections, path traversal attempts), not only happy paths.
- **Preserve all 7 QA gates:** Never weaken `scripts/qa_validate.py`, bypass SHA-256 verification, abuse `--allow-short-fixture` for production outputs, or suppress skipped/failed assertions in test summaries.

---

## 10. Formatting, Linting & Type Checking Enforcement

Run and maintain the Stage 4C verification baseline cleanly:

- **Configured & Active Checks:**
  - `npm run check`: runs `npm run lint && npm run typecheck && npm run py:format:check && npm run py:lint && npm run py:typecheck`.
  - **ESLint (`eslint 10.5.0`, [eslint.config.mjs](../eslint.config.mjs)):** Covers JS, JSX, Electron, Node scripts, and TS/TSX (`@eslint/js`, `typescript-eslint 8.72.1`, `eslint-plugin-react-hooks 7.1.1`). Enforces React Hooks rules (`react-hooks/rules-of-hooks`), empty-catch/block detection (`no-empty`), and TypeScript unused/any checks. Pre-existing legacy warnings in untouched `src/app/**/*.jsx`, `electron/main.js`, `electron/smoke_runner.js`, `scripts/setup_renderer.js`, `tests/electron/run_tests.js`, `src/Root.tsx`, and `src/specimens/SpecimenGrid.tsx` carry narrow, rule-scoped transitional overrides (never whole-directory ignores) until Stage 4D/4E cleanup.
  - **TypeScript (`tsc --noEmit`, `typescript 5.9.3`, [tsconfig.json](../tsconfig.json)):** Enforces `"strict": true` over `src/**/*` and [remotion.config.ts](../remotion.config.ts).
  - **Python Ruff (`ruff 0.17.3`, [pyproject.toml](../pyproject.toml)):** Targets `py312` with `E4, E7, E9, F, I, B, UP, S110, S112` (including bare-except and `try-except-pass`/`continue` silent-swallow checks). `npm run py:format:check` and `npm run py:lint` currently gate clean Stage 4C-governed files (`tests/test_stage4c_toolchain.py`, `scripts/find_out_refs.py`, `forensics/__init__.py`), not the entire legacy `scripts/` tree.
  - **Python Mypy (`mypy 2.4.0`, [pyproject.toml](../pyproject.toml)):** Targets `python_version = "3.12"` with `no_implicit_optional = true` on bounded high-value contracts and models (`scripts/audio_master.py`, `scripts/intelligence/analysis_job.py`, `scripts/intelligence/audio_models.py`, `scripts/intelligence/candidate_models.py`, `scripts/intelligence/data_models.py`, `tests/test_stage4c_toolchain.py`).
  - **Test Suites & Production QA:** `.\.venv-intelligence\Scripts\python.exe -m pytest`, `npm run app:test` (`node tests/electron/run_tests.js`), `npm run app:build`, and `scripts/qa_validate.py`.
- **Prettier & Formatter Scope:** Prettier is not installed; preserve local JS/JSX/TS indentation and quote style cleanly, and keep Python changes formatted with Ruff on touched/governed modules without unsolicited legacy reformatting.

---

## 11. Incremental Legacy Hygiene & Mandatory Self-Review

- **Keep improvements strictly local to authorized scope:** Fix standards violations only in files and scope explicitly authorized for the current task. If you spot pre-existing defects (for example legacy JS files lacking types, existing TypeScript errors outside scope, broad `except Exception` in untouched modules, or stale `package.json` `allowScripts` entries), document them clearly as out-of-scope findings in your final report instead of rewriting them unasked.
- **Mandatory self-review before final reporting:**
  1. Run `git status --short` and inspect the complete `git diff` for your changes.
  2. Verify zero out-of-scope edits, debug leftovers, hardcoded absolute machine paths, or unused imports/helpers.
  3. Grep all callers/consumers of any changed signature, IPC channel, or schema field.
  4. Verify all internal Markdown links and file paths resolve on disk.
  5. Re-run relevant tests after your last edit and cite observed command output only.

---

## 12. Dependency & Runtime Change Governance

- Never run unapproved `pip install` or `npm install`, modify `requirements.txt`, `requirements-forensics.lock`, `package.json`, or `package-lock.json`, or change base Python/Node/Electron versions without a documented compatibility assessment and explicit written user authorization.
- Check installed packages and Python/Node standard libraries first before proposing any new dependency.

---

## 13. Security, Privacy, Local-First & Hardware Bounds

- **Local-only execution:** Zero cloud LLM calls, remote STT/TTS APIs, external stream downloads, or telemetry. AI models must load with `local_files_only=True`.
- **Electron sandbox invariants:** [electron/main.js](../electron/main.js) enforces `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Never weaken these flags or expose raw Node/Electron primitives through [electron/preload.js](../electron/preload.js).
- **Filesystem & media containment:** Resolve and validate canonical paths before reading, probing, serving via custom protocols (`vod-media://`), spawning FFmpeg, or copying exported MP4s.
- **Hardware limits (Intel Core i3-1215U, Intel UHD Graphics, 16 GB RAM, Windows 11):**
  - Application worker/thread concurrency must stay `<= 4`.
  - Video encoding defaults to `h264_qsv` with explicit `libx264` software fallback. Never require CUDA, NVIDIA drivers, or discrete VRAM.

---

## 14. Evidence-Based Reporting

Follow [AGENTS.md](../AGENTS.md) Section 10 in every completion report:
- Tag every factual statement accurately as `VERIFIED`, `DOCUMENTED`, or `UNKNOWN`.
- Report exact command names and exact `passed, failed, skipped, total` test counts observed after the final edit.
- Report any discovered standards violations outside your authorized scope in a dedicated findings section rather than hiding or silently fixing them.
