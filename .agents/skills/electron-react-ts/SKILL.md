---
name: electron-react-ts
description: Electron 45.4.1, React 18.3.1, and TypeScript 5.9.3 standards for SIDE desktop main process, preload bridge, UI workspace, and Remotion compositions.
---

# SIDE Electron / React / TypeScript Skill

Use before creating or editing files under `electron/`, `src/`, `webpack.electron.js`, `remotion.config.ts`, or `tests/electron/`. Read alongside [AGENTS.md](../../../AGENTS.md), [ENGINEERING_STANDARDS.md](../../../docs/ENGINEERING_STANDARDS.md), and [side-editor](../side-editor/SKILL.md).

## 1. Verified Runtime & Compiler Baselines

- **Electron:** `45.4.1` (`^45.4.1` in [package.json](../../../package.json)).
- **React & ReactDOM:** `18.3.1` (`^18.2.0` in [package.json](../../../package.json)).
- **TypeScript:** `5.9.3` (`^5.0.0` in [package.json](../../../package.json); [tsconfig.json](../../../tsconfig.json) enforces `"strict": true` across `src/**/*` and `remotion.config.ts`).
- **Remotion:** `4.0.545` (`^4.0.0`, [remotion.config.ts](../../../remotion.config.ts), [src/Composition.tsx](../../../src/Composition.tsx)).
- **Renderer Bundler:** `webpack 5.113.0` + `babel-loader` ([webpack.electron.js](../../../webpack.electron.js)) bundling `src/app/index.jsx`.
- Note on mixed JS/TS workspace: `src/app/` contains `.js`/`.jsx` files compiled by Babel, while `src/**/*.ts(x)` and `remotion.config.ts` are TypeScript under `strict: true`. Do not silently rewrite `.js`/`.jsx` modules to `.ts`/`.tsx` or alter `tsconfig.json` unless explicitly authorized.

## 2. Secure Electron Main / Preload / Renderer Boundaries

Preserve the existing hardened Electron security posture in [electron/main.js](../../../electron/main.js) and [electron/preload.js](../../../electron/preload.js):
- **Never weaken `BrowserWindow` `webPreferences`:** keep `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`.
- **Minimal preload surface:** Expose only explicit, task-scoped functions via `contextBridge.exposeInMainWorld('electronAPI', { ... })`. Never expose raw `ipcRenderer`, `fs`, `path`, `child_process`, or generic command-execution helpers to the renderer.
- **Event listener cleanup:** Every `ipcRenderer.on(...)` wrapper in `preload.js` (such as `onAnalysisEvent`, `onRenderEvent`) must register an explicit wrapper function and return an unsubscribe callback calling `ipcRenderer.removeListener(...)`.
- **Custom protocol & path safety:** Validate `vodId`, `jobId`, `candidateId`, and filesystem paths in the main process before spawning Python workers, serving `vod-media://` streams, revealing files, or copying QA-verified exports (`vod:save-render-copy`).

## 3. Explicit & Validated IPC Contracts

- Register invokable main handlers with `ipcMain.handle(channel, async (_event, payload) => ...)` and validate payload types, non-empty IDs, numeric bounds, and required fields before acting.
- Fail closed on invalid inputs, missing VOD/job provenance, active concurrency collisions, or unverified QA state (`render_results.json` must pass all 7 QA gates before export delivery).
- Keep pure transformation, candidate synthesis, subtitle projection, and coalesced persistence logic in testable modules ([electron/review_helpers.js](../../../electron/review_helpers.js), [candidateSynthesizer.js](../../../src/app/utils/candidateSynthesizer.js), [subtitleUtils.js](../../../src/app/utils/subtitleUtils.js), [reviewPersistence.js](../../../src/app/utils/reviewPersistence.js)) rather than burying business logic inside React components or raw IPC handlers.

## 4. React 18.3.1 Hooks, State & UI Discipline

- Stick to **React `18.3.1`** APIs (`createRoot`, `useState`, `useEffect`, `useMemo`, `useCallback`, `useRef`, `forwardRef` if ref forwarding is needed). Do not rely on React 19 features.
- Include accurate dependency arrays in `useEffect` / `useMemo` / `useCallback`, and clean up subscriptions, IPC listeners, media listeners, and timers on unmount.
- Avoid race conditions in async persistence or playback seeks (use single-flight coalesced saves and pre-export flushes as in `reviewPersistence.js` and [HighlightReviewWorkspace.jsx](../../../src/app/views/HighlightReviewWorkspace.jsx)).
- Read brand geometry, watermark, and subtitle specs from `config/layout.json` and `config/typography.json`; never hardcode divergent preview coordinates or stroke values in JSX/TSX.

## 5. TypeScript 5.9.3 Strictness, Lifecycle & Testing

- Keep all `src/**/*.ts(x)` additions strict-type clean (explicit prop interfaces, discriminated unions for state, `null`/`undefined` narrowing, no `any` or `@ts-ignore` shortcuts).
- Manage worker/subprocess lifecycles cleanly on window close, cancel, and error paths so Python analysis or render processes do not leak.
- **Verification commands:**
  - Electron & React review logic tests: `npm run app:test` (`node tests/electron/run_tests.js`)
  - Production renderer bundle check: `npm run app:build`
  - Add negative-path cases in `tests/electron/run_tests.js` for IPC validation failures, fail-closed QA gating, and invalid subtitle/timeline bounds.
  - Run `npm run lint` (`eslint 10.5.0`, [eslint.config.mjs](../../../eslint.config.mjs)) and `npm run typecheck` (`tsc --noEmit`). Prettier is not installed; preserve local formatting conventions without reformatting unrelated files.

## 6. Version-Aware Documentation & Deprecation Verification

Follow [ENGINEERING_STANDARDS.md](../../../docs/ENGINEERING_STANDARDS.md) Section 5:
- **React `18.3.1`:** Query Context7 `/react/react/v18.3.1` (or `/reactjs/react.dev/__branch__v18` for hooks guides).
- **TypeScript `5.9.3`:** Query Context7 `/microsoft/typescript/v5.9.3`.
- **Electron `45.4.1` (Mandatory Fallback Rule):** Context7 `/electron/electron` indexes tags only up to `v44.9.3` and has **no `v45` index tag**. For any Electron `45.4.1` API, `webPreferences` option, protocol API, or deprecation check:
  1. Disclose the missing `v45` Context7 tag explicitly.
  2. Cross-verify exact signatures and deprecation notices against installed `node_modules/electron/electron.d.ts` and official Electron `v45.4.1` documentation / release notes.
