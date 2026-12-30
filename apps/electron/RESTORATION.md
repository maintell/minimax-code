# Desktop client restoration report

This document records what was recovered from the installed client, how, what
was verified, and every known deviation. The recovery pipeline itself lives in
[`tools/restore/`](./tools/restore/README.md) so reviewers can re-run it against
a locally installed client.

## Source

| | |
| --- | --- |
| Installed client | `MiniMax Code` 3.1.30, restored from the installed client (`%LOCALAPPDATA%\Programs\MiniMax Code`) |
| Application | `@mmx-agent/electron` 3.1.30, Electron 42.8.0 (Chromium 148), `buildEnv=prod`, locale `zh` |
| Identity | appId `com.minimax.agent.cn`, runtime app name `MiniMax`, user data `%APPDATA%\MiniMax` |
| Package | `resources/app.asar` (476 MB), `resources/app.asar.unpacked`, `resources/resources/**` |

Version history of this recovery:

| App | Date | Notes |
| --- | --- | --- |
| 3.1.30 | 2026-12-30 | Current. Maintenance release: the per-file `dist/main` is byte-identical to 3.1.29 (586 files), only the prebuilt utility ESM bundle rotates its chunk hashes (10 added, 10 removed, `entry.mjs` and `module-locations.json` updated). No upstream change to any patched file, so the twelve local-patched files and the `installer-diagnostics.nsh` `MavisInstallerTrace` macro carry over verbatim; `embedded-browser-manager.ts` keeps its `setTimeout as sleep` alias. Vendor stays at 49 packages with zero manifest drift; three JS files and eleven native binaries refreshed (`show_widget` description renamed Living UI; harness permission guard adds `humanApprovalRequired`, which plugin hooks cannot override). `package.json` version 3.1.30; no dependency or lockfile change. Renderer chunk rotation, refreshed model menu and public images, a new `pptx-core` wasm hash set with updated manifests/`dotnet.js`, and refreshed session-transfer client and `abe-broker`. `app.asar.unpacked` is the same 630-file layout, covered by the existing `asarUnpack`. |
| 3.1.29 | 2026-12-23 | Main process: 586 files (was 566). New modules: compute connector (`modules/compute-connector/**`, `ipc/genUiSandbox.ipc.ts`), GenUI sandbox (`modules/gen-ui-sandbox/**`, `modules/observability/gen-ui-sandbox.ts`, `modules/protocol/default-session-request-guard.ts`), `deeplink/{bunny-open,connection-settings}.ts`, `desktop-computer-use-overlay.ts`, `local-runtime/utility/ssh-peer-broker.ts`, `remote-control-bridge/net-ws.ts`, `plugin-appearance/pages/boot-window-controls.ts`, `windows/{bunny-island-dock,window-button-visibility}.ts`; `ipc/storage.ipc.ts` gains the bunny island dock state and the session-handoff / computer-use overlay settings. 49 packages vendored (`@mavis/compute-connector@0.1.0` joins; two local-runtime-v2 files removed by the restore pipeline). Direct dependencies add `@esbuild/win32-x64@0.25.12` and `yaml@2.9.0`; `@tencent-connect/qqbot-nodejs@1.1.0` stays from 3.1.26. Eight patched files were overwrites; `ipc/proxy.ipc.ts`, `ipc/storage.ipc.ts` and `windows/archonChatWindow.ts` were merged against upstream changes; `embedded-browser-manager.ts` re-imported `setTimeout` from `node:timers/promises` for the sixth release running and was aliased to `sleep` again. The shipped `app.asar.unpacked` (630 files) is covered by the existing `asarUnpack` with no change. |
| 3.1.26 | 2026-12-16 | Official 3.1.26 switched the main entry to a prebuilt esbuild bundle (`dist/main/bundle/index.cjs` + `module-locations.json`) and ships a prebuilt utility ESM bundle under `dist/main/modules/local-runtime/utility/bundle/**`; the per-file `dist/main/*.js` are still complete (566 files, was 544), so the recovery keeps the tsc per-file build and `package.json main = dist/main/index.js`. New modules: session windows (`windows/sessionWindows.ts`, `sessionWindowIdentity.ts`, `sessionWindowRegistry.ts`, `ipc/sessionWindow.ipc.ts`), browser history (`modules/browser-history/**`, `browserHistory.ipc.ts`, embedded-browser history recorders), `desktop-language.ts`, `web-link-preview.ts` (+ `WEB_LINK_PREVIEW` IPC), `deeplink/plugin-marketplace.ts` + `pending-link-slot.ts`, `miniapp-permission-changes.ts`, `miniAppPopoutChecklist.ipc.ts`, `remote-control-bridge/ws-proxy.ts`, `ssh-runtime/remote-directory-create.ts`, `terminal/windows-process-probe.ts`, `observability/background-desktop.ts`, `local-runtime/utility/{bundle-entry-path,bundled-esm-imports,dev-runtime-reload}.ts`. New dependency `@tencent-connect/qqbot-nodejs@1.1.0` (QQ channel transport in `@mavis/local-runtime-v2`, not vendored — resolved from npm); 54 packages vendored. Upstream changed seven patched files, so the offline-mode and update-channel patches were merged into the new shapes; `renderer-incident-controller.ts` was reworked upstream and `logIncident()` re-inserted; `embedded-browser-manager.ts` re-imported `setTimeout` from `node:timers/promises` for the fifth release running and was aliased to `sleep` again. `asarUnpack` gained `@esbuild/win32-x64/**`, `esbuild/**` and `@mavis/local-runtime-v2/assets/mac-apps/**` to match the shipped overlay. |
| 3.1.24 | 2026-12-07 | Ten new modules, led by bunny island hosting: `windows/archonChatWindow.ts` gained `supportsBunnyIsland`, `BUNNY_ISLAND_FRAME`, `attachBunnyIsland` and the `did-create-window` / `setWindowOpenHandler` pair that scopes the island frame to the window that created it. Workspace authority, window visibility, the utility protocol/control pair and the document-preview CDN staging path also changed. Main process: 544 files (was 534). Nine patched files were pure overwrites; `windows/archonChatWindow.ts` also changed upstream, so its console-message forwarding patch was merged into the new shape. `modules/browser/embedded-browser-manager.ts` re-imported `setTimeout` from `node:timers/promises` at module scope for the fourth release running and was aliased to `sleep` again. 215 vendor files rebuilt with **no version drift**. |
| 3.1.22 | 2026-12-04 | One new module (`modules/document-preview/cdn-preview-staging.ts`) plus document-preview IPC, model-menu limits/popup and the IPC index. Main process: 534 files (was 533). All ten patched files were pure overwrites. Renderer chunk rotation, new `pptx-core` wasm hash set, 63 vendor files rebuilt. |
| 3.1.21 | 2026-12-03 | The plugin-appearance and share-link runtimes land in the main process: `modules/plugin-appearance/**`, `shareLink.ipc.ts`, `modules/share-link/**`, `pending-share-link.ts`, the shadow-desktop pair (`shadow-desktop-*`, `shadow-host-release.ts`), storage cleanup, an SSH data plane with port forwarding, remote host adapters, plugin boot/details, mini-app deprecated API and creation — 44 new modules, main process 533 files (was 473). Six patched files were merged against upstream changes (login diagnostics, `warmupLocalRuntimeWhenSignedOut`, plugin boot overlay, `requiresLocalCredentialReset`, cert-reload retry, share-link/clipboard config); four were pure overwrites. |
| 3.1.19 | 2026-11-26 | The screenshot pipeline lands in the main process: `modules/screenshot/**` (capture session, window and controls, preload bridges, native snapshot, region mask, permissions, storage, analytics, media validation, shortcut, space/inline output) plus `ipc/mcodeToolsAssets.ipc.ts`, `ipc/miniAppFiles.ipc.ts`, `miniapp-file-open.ts`, `miniapp-files-preload.ts`, `model-menu-{advisor,limits}.ts`, `modules/browser/agent-{input-marker,scroll-guard}.ts`, `modules/browser/embedded-browser-takeover-pill.ts`, `config-issues/**` and `plugin-try.ts` — 36 new modules, main process 473 files (was 439). Upstream also changed four files this distribution patches (`ipc/auth.ipc.ts` login diagnostics, `lifecycle/application-modules.ts` screenshot lifecycle + initial-window chain, `ipc/updater.ipc.ts` metadata-only checks, `modules/updater/pending-check.ts` in-flight probe dedup), so those patches were merged rather than re-applied. One conversion defect was fixed: `modules/browser/embedded-browser-manager.ts` had `setTimeout` imported from `node:timers/promises` at module scope, shadowing the global for six plain-timer call sites (`clearTimeout` on a promise is a no-op); it is now aliased to `sleep` and only the awaited poll uses it. 901 vendor files rebuilt with **no version drift**. |
| 3.1.16 | 2026-11-17 | Maintenance release with no upstream change to the main process (439 files, byte-identical to 3.1.15). Renderer chunk rotation, a new `pptx-core` wasm hash set, refreshed abe-broker and session-transfer binaries, refreshed `public/` images; all ten patched files were pure overwrites. |
| 3.1.15 | 2026-11-15 | Largest release since 3.1.10 for the main process: 16 new modules (`ipc/preview-host-guard.ts`, `ipc/uiMetrics.ipc.ts`, `lifecycle/quota-auto-resume-wake.ts`, `modules/browser/browser-js-dialog-{gate,registry}.ts`, `modules/browser/miniapp-{content-preview,preview-cache}.ts`, `modules/diagnostics/bunny-feedback-bundle.ts`, `modules/local-runtime/utility/{device-online,supervisor-metrics}.ts`, `modules/mcode-tools/host-bin-dir.ts`, `modules/observability/{desktop-metrics,main-memory-logger}.ts`, `sigtrap-guard.ts`, `utils/device-{hardware-info,manufacturer}.ts`) plus SSE stream ownership tracking in `ipc/proxy.ipc.ts`, per-request abort checks, and an updater lane refactor (`getUpdateServerUrl` now derives `releasePath` inline; `modules/updater/state.ts` installs on quit for internal builds). The Windows installer is now **split per architecture** (`MiniMax Code Setup <ver>-x64.exe`, payload only `app-64.7z`), so the download is 287 MB instead of 572 MB. New `pptx-core` wasm hash set, `installer-common.nsh` and `install-mcode-test.sh` changes, refreshed session-transfer client. 776 vendor files rebuilt with **no version drift** (48 packages). Main process: 439 files (was 423). |
| 3.1.14 | 2026-11-11 | Maintenance release with no upstream change to the main process: the shipped `dist/main` is byte-identical to 3.1.13 (423 files). Renderer chunk rotation, a new `pptx-core` wasm hash set, refreshed abe-broker and session-transfer binaries, a changed prod-zh lane, and 11 vendor manifests gaining the `file:` edges the shipped build now declares. Offline mode was fixed here to keep the signed-in identity (see "Offline mode"). |
| 3.1.13 | 2026-11-10 | A service fetch path for the utility process (`main/modules/local-runtime/utility/network-service-fetch.ts` plus its wiring), a refreshed elevated profile-import broker and session-transfer client, a new `pptx-core` wasm hash set (the previous hashes return alongside), and a changed prod-zh environment lane. No dependency drift. Main process: 423 files (was 422). |
| 3.1.12 | 2026-11-09 | Mini-app hosting moves into the main process (`main/modules/browser/miniapp-host*.ts`, `main/ipc/miniAppHost.ipc.ts`), PowerPoint editing gains a full local pipeline (`main/modules/document-preview/pptx-edit/**`, `pptPreviewQuery`/`pptxEditing` IPC, `pptx-core` fonts and new wasm hashes) and browser-profile import ships a separate elevated broker (`resources/abe-broker/win32-x64`, `main/modules/browser-profile-import/**`). `resources/model-access-host/host-entry.mjs` and an updater test-branch switch are new. Vendor versions are unchanged (48 packages) but 319 runtime files were rebuilt. Main process: 422 files (was 388). |
| 3.1.10 | 2026-11-03 | The v1 local runtime is gone: the shipped tree no longer carries `@mavis/local-runtime` (57 packages remain vendored), and `@mavis/local-runtime-v2` grows by ~700 files. Embedded browser rework in the main process — `native-browser-view`, `webview-browser-view`, guest registry/input, backend policy store, telemetry runtime plus a sanitizer, full-page capture and downloads (`main/modules/browser/**`, `main/ipc/browser*.ipc.ts`). New `main/modules/file-open-with/**` (Windows "打开方式" enhancement, with a generated text-type list), `main/modules/deeplink/workspace-open.ts`, `main/utils/default-project-dir.ts`, auth refresh diagnostics/environment, `data-dir-relocation-guard` and `cua-overlay-target`. `resources/file-associations.nsh` stops writing `OpenWithProgids` (it lists `SupportedTypes` instead), `pptx-core` moved to new content hashes, the session-transfer client was rebuilt, and the QuickJS wasm runtime (`quickjs-emscripten`, `quickjs-emscripten-core`, `@jitl/*`) joins the unpacked set. The new PTC worker resolves its own module URL against `app.asar.unpacked` (`.../runner/ptc/worker-path.js`), so `@mavis/local-runtime-v2`'s PTC modules and its `package.json` must be unpacked as well — leaving them in the archive fails at runtime with `Cannot find module ... quickjs-worker.js`. `@opentelemetry/*` is no longer a direct dependency (transitive only). Main process: 388 files (was 357). |
| 3.1.6 | 2026-10-27 | Renderer assets moved out of `public/`: the shipped `public/` keeps only the six files the main process and the plugin pages load, and `out/assets/**` carries the images. New packaged Computer Use component (`resources/computer-use/0.34.1/win32-x64/**`) and the vendored `@mavis/computer-use` package it is driven by; mini-app speech/tool IPC, browser device-preview and permission-panel modules are new. `pptx-core` moved to a new content hash. Main process: 357 files (was 346). |
| 3.1.4 | 2026-10-20 | New `@minimax/mcode-app-server-protocol` dependency, an SSH runtime (`main/modules/ssh-runtime/**`), mini-app agent IPC and detached windows; the Word/Excel editor IPC modules are gone. Renderer grew ~14 MB. |
| 3.1.1 | 2026-10-17 | Initial recovery. |

## What was recovered

| Part | Method | Fidelity |
| --- | --- | --- |
| Main process (`main/**`) | The shipped `dist/main` is per-file `tsc` CommonJS output with comments preserved. `tools/restore/convert-main.mjs` reverses every emitted pattern (imports, re-exports, dynamic imports, declaration-form exports) back to TypeScript using the TypeScript compiler API and text-level replacement, keeping comments and formatting. | Recompiling the recovered sources with tsc 5.9.3 (`target: ES2022`, `module: commonjs`, `esModuleInterop`) reproduces **566 of 586 files byte-identically**; nine of the remaining twenty differ only in the *order* of adjacent export-assignment statements (one of them additionally inlines an arrow function into its export assignment, 10 lines total, semantically inert), and the other eleven carry this distribution's offline-mode, update-channel and renderer-incident-log patches (see "Known deviations"). See "Verification" below. |
| Renderer (`out/**`) | Committed as the prebuilt static Next.js export. | Byte-identical to the shipped `out/`. The upstream UI sources are not part of this distribution and the build carries no source maps, so a source recovery is not possible. |
| `public/**` | Committed as-is from the shipped app root. | Byte-identical. 3.1.6 moved the renderer images into `out/assets/**`, so only six files remain: the prompt-config key carriers the main process reads (`public/assets/img/breakDown.png`, `computer_use.png`, see `main/config/prompt-config-key.ts`) and four plugin/permission images the renderer loads. The directory stays a runtime dependency, not only renderer input. |
| Model menu (`model-menu/**`) | Committed as the prebuilt Vite build output. | Byte-identical. |
| Prebuilt preload bundle (`main/modules/browser/miniapp-preload.bundle.js`) | Copied verbatim (esbuild output; banner references `main/modules/browser/preload.ts`). | Byte-identical. |
| Runtime resources (`resources/mcode-tools`, `pptx-core`, `session-transfer`, `computer-use`) | Copied from `<install>/resources/resources/`. | Byte-identical. `computer-use/` is the packaged Computer Use component (v0.34.1, `win32-x64`), which the main process locates at `process.resourcesPath/resources/computer-use`. |
| Build resources (`resources/icon.ico`, `installer-*.nsh`, DMG assets, entitlements, tray icons) | Copied from `<install>/resources/resources/`; the electron-builder configuration was reconstructed around them (`directories.buildResources: resources`, `extraResources: resources -> resources`). | Files byte-identical; the packaging configuration is reconstructed (see deviations). |
| Dependency snapshots (`vendor/**`) | Runtime files of every first-party and native package the client actually loads, extracted from the shipped `node_modules` (+ `app.asar.unpacked` overlays). Manifests are rewritten for local `file:` resolution. | Code byte-identical; manifests rewritten (see "Vendor manifest rewrites"). |
| Environment file (`env/prod-zh.env`) | The shipped `.env.local` (prod/zh lane), mapped to `.env.local` inside the app package at build time. | Byte-identical content. |

## Verification

1. **Emit equivalence.** `tools/restore/verify-main.mjs` compiles `main/**` with
   the app `tsconfig.json` and diffs every emitted file against the shipped
   `dist/main`. Result: 566/586 identical, 20 files differing (unchanged
   through 3.1.30, whose per-file `dist/main` equals 3.1.29):
   - nine with export-order-only differences (`config/env.js`,
     `ipc/documentPreview.ipc.js`, `modules/desktop-appearance.js`,
     `modules/document-preview/artifact-protocol.js`,
     `modules/local-runtime/computer-use/component-release.js`,
     `modules/local-runtime/computer-use/shadow-host-release.js`,
     `modules/browser/browser-js-dialog-gate.js`,
     `modules/gen-ui-sandbox/index.js`,
     `modules/observability/browser-telemetry-sanitizer.js`), caused by
     information the CommonJS build erases (the position of bare `export {}`
     re-export statements, the hoisting order of exported function assignments,
     and whether an exported arrow function is inlined into its
     `exports.x = …` assignment); they do not change any runtime behaviour.
   - eleven carrying this distribution's patches: the offline-mode patch
     (`ipc/auth.ipc.ts`, `ipc/proxy.ipc.ts`, `ipc/storage.ipc.ts`,
     `lifecycle/application-modules.ts`, `windows/archonChatWindow.ts`,
     `windows/initial-auth.ts`), the update-channel patch
     (`ipc/updater.ipc.ts`, `modules/updater/config.ts`,
     `modules/updater/index.ts`, `modules/updater/pending-check.ts`) and the
     renderer incident log in `lifecycle/renderer-incident-controller.ts`, plus
     the added `modules/connectivity/offline-mode.ts` and
     `modules/updater/release-feed.ts`.

   1 prebuilt bundle is copied verbatim.
2. **Packaged-run verification.** `pnpm package` produces
   `dist/installers/win-unpacked/` and the NSIS installer. Launching the packaged
   executable with an isolated profile (`--user-data-dir`, and a desktop-store
   `config.localRuntimeDataParentDir` pointing at an isolated directory) boots
   the client end to end: the main process starts, the `app://` protocol serves
   the renderer from `out/`, the local-runtime utility process reaches the
   `modules-loaded` bootstrap stage, and mcode-tools initializes its launchers
   and auth-lease endpoint in the isolated data directory.
   This run was performed for 3.1.6. For 3.1.10 the same check is deferred to
   the packaging run of the `Desktop release` workflow: the update was verified
   by compile equivalence and the contract checks below, not by booting a
   packaged build locally.
   Two defects were found and fixed during the 3.1.6 verification:
   - `public/**` must ship at the app root: the main process reads the
     prompt-config key carriers from `public/assets/img/*.png`
     (`main/config/prompt-config-key.ts`), so the directory is a runtime
     dependency and not only renderer input.
   - Vendored manifests must not keep a `files` field: package managers filter
     `file:` copies by it, and better-sqlite3's `files` omits its prebuilt
     `build/` directory, which silently dropped the native module.
3. **Contract checks.** `check:source` scans this tree; the exact internal
   string exemptions are declared in
   `scripts/lib/published-client-exceptions.mjs` and documented in
   `docs/desktop-client.md`.

## Known deviations

1. **Export-order-only diffs** — nine of the twenty files listed above; 10
   lines total. The other eleven carry this distribution's offline-mode,
   update-channel and renderer-incident-log patches by design. Since 3.1.15 two
   of them are a *merge* rather than a replacement: upstream added SSE
   stream-ownership tracking to `ipc/proxy.ipc.ts` and refactored
   `getUpdateServerUrl` in `modules/updater/config.ts`, so the patch is
   re-inserted on top of the shipped shape. `tools/restore/apply-local-patches.mjs`
   covers neither file — a future upstream refactor of these two needs the same
   manual merge. `modules/updater/state.ts` carries an upstream-only change
   (internal builds install on quit) and is deliberately left as shipped.
2. **Erased type annotations.** The shipped build erased all TypeScript types.
   The recovered sources compile to the same JavaScript but do not satisfy a
   full type check (`pnpm typecheck:strict` reports ≈5.3k diagnostics, dominated
   by object-literal widening and optional-parameter arity that the original
   annotations used to describe). `pnpm build` and `pnpm check` (syntax/emit)
   are the supported checks; re-adding annotations is follow-up work.
3. **`@mavis/electron-runtime-fetch-devtools` is absent.** The shipped client
   also lacks this package (it is a development helper; the loader wraps the
   `require` in a `try/catch` that logs a warning). The restored build behaves
   identically: the extension is skipped with a logged warning.
4. **Development lanes.** Only the shipped prod/zh `.env` lane exists in the
   installation; `pnpm start` runs the packaged lane (no dev server). The
   renderer's dev-server mode (`NODE_ENV=development`) would require the
   upstream UI sources, which are not part of this distribution.
5. **Packaging configuration is reconstructed.** electron-builder options
   (NSIS script wiring, `asarUnpack` list, `extraResources` mapping, updater
   publish URL) were rebuilt from the installed layout and the shipped NSIS
   scripts. The `asarUnpack` list covers the shipped `app.asar.unpacked` set
   and is a superset of it: whole packages are unpacked rather than the
   per-file subset the installation ships, and the one place where the choice
   is load-bearing is repeated on its own (`@mavis/local-runtime-v2`'s PTC
   worker, which resolves itself against `app.asar.unpacked` and therefore
   cannot stay inside the archive). The installer artifact name uses
   electron-builder's default. Upstream splits installers per architecture as of
   3.1.15 (`MiniMax Code Setup <ver>-x64.exe`); this distribution builds one x64
   NSIS package.
6. **Vendor manifest rewrites** — see below.
7. **One vendored runtime file carries a deliberate local patch** — the fixed
   three-second retry cadence in `@mavis/agent-core`'s `llm-retry.js`; see
   "Local modifications to vendored snapshots".
8. **`resources/resources/**` ships build resources at runtime.** The shipped
   installation contains the NSIS/DMG assets inside `resources/resources/`; the
   reconstruction preserves that layout.
9. **Update checks follow this repository's releases.** The shipped client reads
   the upstream CDN feed (`…/minimax-agent-prod/release`). This distribution
   publishes its installers as GitHub releases (`desktop-v*`), so
   `main/modules/updater/release-feed.ts` resolves the newest such release from
   the repository's release feed and points `electron-updater` at that release's
   `latest.yml` before every check; `main/ipc/updater.ipc.ts` waits for the
   resolution and reports a failure instead of falling back to the CDN. The
   repository and tag prefix live in `main/modules/updater/release-channel.json`,
   and the `Desktop release` workflow refuses to publish from any other
   repository. Release notes are published from `apps/electron/CHANGELOG.md`.
10. **Bundled entry points since 3.1.26.** The official 3.1.26, 3.1.29 and 3.1.30 clients set
    `package.json main` to `dist/main/bundle/index.cjs` (an esbuild bundle with
    `bundle/module-locations.json`) and ship a prebuilt utility ESM bundle
    under `dist/main/modules/local-runtime/utility/bundle/**`. Those are build
    outputs, not sources, so the recovery does not carry them: the restored
    tree keeps the per-file tsc build with `main = dist/main/index.js`. At
    runtime `resolveUtilityRuntimeEntryPath()` prefers the bundle only inside an
    `.asar` path and falls back to the tsc entry when the bundle directory is
    absent.

## Vendor manifest rewrites

`vendor/**` package manifests are rewritten by the restore pipeline so the
snapshot resolves locally and contains no development-only metadata:

- `scripts`, `devDependencies`, `publishConfig`, `resolutions`, `pnpm` fields
  are removed (the shipped `publishConfig` entries point at an internal npm
  mirror).
- `types` entries (and `types` conditions in `exports`) are removed: the
  shipped manifests point them at `src/**`, which the runtime snapshot
  intentionally does not carry.
- Dependencies on other vendored packages are rewritten to `file:` paths;
  `workspace:` specifiers are resolved the same way.

No runtime JavaScript of a vendored package is modified, with one deliberate
exception documented below.

## Local modifications to vendored snapshots

| File | Change | Reason |
| --- | --- | --- |
| `vendor/@mavis/agent-core/dist/pi-turn-runner/llm-retry.js` | Provider errors retry without a practical limit (`2_147_483_647` attempts — the largest serialisable integer, since the retry-event contract requires a non-negative integer) on the fixed `baseDelayMs` cadence (3 s), with no backoff, no jitter and no wall-clock budget. A server-directed `Retry-After` header still wins, but never below the 3 s cadence: a gateway answering `Retry-After: 0` used to turn the loop into a busy spin. The retry decision is the same for every provider, not only BYOK: the strict classification keeps its precise transient reason (timeout, network, 429, overload, 5xx, empty response), and a failure it would fail closed on — an upstream fault no signal matched — is retried too. Task-level outcomes stay terminal: a wrong credential (`auth`), an exhausted usage plan (`usage_limit`), exhausted credits (`credits_exhausted`), deterministic request rejections (413 / oversized body, context overflow, image limit, HTTP 400 `invalid_request_error`) and provider safety refusals. The `done`-event commit shortcut is dropped so a stream that ends without visible output is still validated through `stream.result()`. Reasoning deltas are no longer a commit boundary either: the caller discards them when an attempt is retried, so counting them as committed pushed a failed request out of the retry loop and into the resume path with an empty prefix. A response that dies *after* output was already streamed is resumed instead of failing: the wrapper re-issues the call with the truncated text plus a continue directive and appends the continuation in a single delta (a second `start`/`textStart` would collide with the open content block); a continuation that produces a tool call aborts the resume (re-surfacing the provider's original error, not the wrapper's own reason), and a failure with no visible text yet is simply retried with the unchanged request instead of being "continued". Every retry decision is appended to `~/.minimax/v2/observability/llm-retry-trace.jsonl` (one line per logical call and per attempt) because the shipped runtime records none of it. | Unstable upstreams must recover without user intervention; mirrors the same change in `packages/agent-core/src/pi-turn-runner/llm-retry.ts` so the desktop runtime and the CLI behave identically. The terminal carve-outs matter more under the unbounded budget: retrying a bad key or an empty account can never succeed, it only hides the actionable error. |
| `vendor/@mavis/shared/dist/llm-error-classifier.js` | `ERR_INCOMPLETE_CHUNKED_ENCODING`, `ERR_EMPTY_RESPONSE` and `ERR_QUIC_PROTOCOL_ERROR` join the transient-network marker set, and 5xx responses plus empty provider responses classify as retryable (`server_error` / `empty_response`). Deterministic-rejection signals (`image_limit`, `invalid_request`, `request_too_large`, `context_overflow`) and the exported `isLLMDeterministicRequestRejection` are backported. | A dropped or truncated response body is the classic flaky-upstream shape, and an HTTP/3 failure below the request layer (a proxy or middlebox mangling QUIC) is the same transient transport shape — the resend renegotiates over TCP; mirrors `packages/shared/src/llm-error-classifier.ts`. |
| `out/_next/static/chunks/*.js` (renderer string table) | The retry banner copy shows a finite nominal cap: `({{attempt}}/{{total}})` becomes `({{attempt}}/10000000)`, in both the English and the Chinese tables. | The renderer is a prebuilt artifact, so the budget is presented by rewriting its plain strings. This is **copy only**: the retry policy stays unbounded (`2_147_483_647` attempts), and the banner never stops at 10,000,000 — the number is a human-readable display cap chosen over the raw `2147483647`. Re-vendoring ships `{{total}}`, an older patched tree may carry `∞`, and a converged tree carries the number; the patch accepts all three input forms. The TUI uses `formatRetryBudget()` from `@mavis/shared/llm-retry-event` and still reads `∞`. |

The two vendored snapshots are otherwise byte-identical to the shipped build,
and the renderer differs only in those four retry strings (the `llm_retry`
banner copy in the English and Chinese string tables). Each code patch is a
few lines marked with a `Local patch:` comment. None of this is hand-edited:
`tools/restore/apply-local-patches.mjs` re-applies everything after every
re-vendoring, works on an already-patched tree, and asserts each anchor — a
shipped refactor of the retry loop, the classifier or the retry copy fails
loudly instead of silently restoring the shipped behaviour.

3.1.12 refactored the retry engine, so the patch set was re-anchored against the
new implementation instead of being dropped: the upstream reply guard now owns
the empty-reply retry (`guard.emptyRetry` / `emptyFailure`), which supersedes the
old "drop the `done` shortcut" patch; reasoning never commits because
`commitsOutput` ignores thinking deltas and blocks; and the resume wrapper is
applied to the `commit()` stream (the single point every committed attempt
returns through). That wrapper must expose exactly one consumer and a `result()`
that only reports the outcome: the engine asks for the result as soon as it
attaches settlement bookkeeping, so a `result()` that drains the stream hides
every delta from the caller (the turn shows nothing and its timer never stops).
The trace file and the classifier patches are unchanged.

**These retry enhancements are currently disabled.** On the offline verification
host (a Windows box with no default gateway and an internal model gateway) a turn
that reached the commit boundary never finished with them applied — the assistant
text rendered, the provider sent `done`, and the turn then stayed open with no
error. The same build with the shipped retry engine and only the offline-mode
patches completes normally, so
`tools/restore/apply-local-patches.mjs` now applies nothing unless
`MAVIS_RETRY_ENHANCEMENTS=1` is set. Re-enable one piece at a time (policy,
classifier, reasoning rule, resume, settlement bound) with an offline run in
between; the anchors are still asserted so a shipped refactor fails loudly.

## Offline mode

`modules/connectivity/offline-mode.ts` (added by this distribution) decides
"offline" once per process with a short `net.fetch` probe to the OAuth host and
then lets the main process (a) answer `STORAGE_GET_USER` with a complete user,
(b) answer failing account/config/bootstrap proxy calls with a neutral `200`, and
(c) keep the login window, the onboarding flow and the identity projection from
blocking the main surface.

The offline answers must **not** invent a new identity. The renderer captures the
account identity at startup and rejects a `getCurrentUser` answer whose
`realUserID` differs (`Account identity changed during startup`), which sets
`authInitFailed` and shows the account-unavailable card. `buildOfflineUser`
therefore reuses the identity the store already holds — wired through
`configureOfflineIdentity(getUserInfo)` in `ipc/storage.ipc.ts` — and only falls
back to the `offline-local` sentinel when the profile never held an account.
Verified against a profile that had been signed in before going offline: the main
surface renders, while the same profile hit the account card before the fix.

## Renderer incident logging

`lifecycle/renderer-incident-controller.ts` reports a renderer death to telemetry
only: `report()` calls `observe()` / `observeHandling()` and never writes a log
line, so `main-*.log` stays silent when a renderer crashes or is killed. This
distribution adds `logIncident()`, called from the `render-process-gone` and
`unresponsive` listeners, which writes one `error` line with the window id,
`reason` and `exitCode` before recovery runs (plus a `<kind>-unattached` line
when the incident arrives after the window was detached). `dependencies.logger`
exposes only `error`, hence `error` rather than `warn`. Without it the only trace of an
OOM is a crashpad dump, and a `reason=oom` on a machine with free memory cannot
be told apart from a crash after the fact.

This is a local addition to recovered source: a re-restore overwrites the file,
so the line has to be re-applied. It changes no behaviour — the recovery flow is
untouched and the write is wrapped in `try/catch` so diagnostics can never block
recovery.

## Dependency closure

Third-party dependencies are installed from npm at the exact versions the
shipped client resolved for its direct dependencies, and `package.json`
(`pnpm.overrides`) pins the rest of the closure. 3.1.10 declares no direct
`@opentelemetry/*` dependency any more; the two packages stay in the closure
(and in `pnpm.overrides`, `api` 1.9.0 / `semantic-conventions` 1.44.0) because
`@mistralai/mistralai`, `drizzle-orm` and the nested `@earendil-works/pi-ai`
copy require them. The v1 local runtime is gone as well: `@mavis/local-runtime`
no longer exists in the shipped `node_modules`, so `vendor/**` carries only
`@mavis/local-runtime-v2`. 3.1.26 adds one third-party package that is not
vendored — `@tencent-connect/qqbot-nodejs@1.1.0`, declared by the vendored
`@mavis/local-runtime-v2` for its QQ channel transport and resolved from npm.
3.1.29 adds the vendored `@mavis/compute-connector@0.1.0` (49 packages vendored)
and two direct dependencies, `@esbuild/win32-x64@0.25.12` and `yaml@2.9.0`.
3.1.30 keeps the same dependency set, closure and lockfile.

The policy for that pinning:

- Single-version packages are pinned to the shipped version.
- Packages missing from a fresh resolution are added back at the shipped
  version.
- Multi-version packages are **not** force-pinned: the shipped tree itself
  keeps several copies of them (pnpm nests per range), and forcing one version
  breaks consumers (for example `readable-stream` 4 has no `passthrough`
  subpath that `lazystream` requires, and `chalk` 5 is ESM-only while
  electron-builder needs the CommonJS API). The same applies to the
  development toolchain: `chalk`, `builder-util-runtime` and the scoped
  overrides whose parent exists at several versions are deliberately left to
  pnpm's per-range resolution.

A comparison against the shipped `node_modules` (`tools/restore/README.md`
describes the procedure) shows the same version *sets* for the pinned packages;
the remaining differences are hoisting positions (which copy sits at the top of
`node_modules`) and a small set of multi-version packages where a fresh
resolution legitimately picks a different copy than the original lockfile did.
Both trees satisfy every dependency range.

## Packaging notes

- `.env.local` is written by `scripts/package.mjs` for the duration of the
  packaging run (from `env/prod-zh.env`) and removed afterwards: the
  repository never stores a `.env*` file, and the packaged app still finds its
  environment file at the app root.
- `asarUnpack` covers the installed `app.asar.unpacked` set (whole packages, a
  superset of the shipped per-file selection, plus the PTC worker files whose
  module URL is rewritten to the unpacked path); `npmRebuild` is disabled
  because the native modules are the shipped Electron 42 binaries.
- `resources/` is used both as electron-builder's `buildResources` directory
  and as the `extraResources` source, which reproduces the installed
  `resources/resources/**` layout.
- 3.1.29's installer scripts call `MavisInstallerTrace`, a macro the upstream
  build defines in its patched app-builder-lib template (which this
  distribution does not carry). `resources/installer-diagnostics.nsh` now
  defines the macro on top of `MavisInstallerLog`, so the stock template
  compiles the NSIS installer. 3.1.30 ships the same installer scripts.

## Repository integration notes

- The package is intentionally **not** a member of the pnpm workspace: its
  first-party dependencies are a different, separately shipped revision than
  the `packages/**` sources in this repository. Install it standalone with
  `pnpm install --ignore-workspace`.
- It is intentionally **not** listed in `release/extraction.json`
  (`packageRoots`): it is an application, not a library consumed by the
  standalone CLI bundle, and its build pipeline is `tsc` + electron-builder
  rather than the workspace pipeline.
- `apps/electron/dist/**` and `apps/electron/node_modules/**` are build outputs
  and are never committed.
