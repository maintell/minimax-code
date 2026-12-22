import { getDesktopStorageCleanup } from "../../storage-cleanup-electron";
import { resolveUtilityRuntimeEntryPath } from "./bundle-entry-path";
/**
 * Utility-process runtime wiring for Electron main.
 *
 * Bridges the always-on utility-process runtime into the existing local-runtime
 * module surface:
 * - `ensureUtilityRuntimeStarted` / `stopUtilityRuntime` own the singleton
 *   `LocalRuntimeUtilityProcessManager`.
 * - `fetchViaUtilityRuntime` gives each main-process consumer its own lazy
 *   MessagePort into the utility so app:// protocol traffic and Remote
 *   Control cannot head-of-line block each other. The protocol handler keeps
 *   serving element-src binaries
 *   (plane B) and any stray API calls during the transition. This is a
 *   TRANSITIONAL forward: the endgame per proposal §2.2 (B1) is main
 *   reading assets from disk directly; renderer JS traffic already rides
 *   its own direct port and never passes through here.
 * - `connectRendererToUtilityRuntime` hands a fresh MessagePort pair to a
 *   renderer (invoked from the RUNTIME_TRANSPORT_REQUEST_PORT IPC handler).
 * - On unexpected utility exit the manager refork kicks in and
 *   RUNTIME_TRANSPORT_LOST is broadcast so renderers fail in-flight
 *   streams and re-request ports.
 */
import { getConfig } from "@mavis/config";
import { DEFAULT_COLLECTION_POLICY } from "@mavis/shared/collection-policy";
import { readDevRuntimeRevision } from "./dev-runtime-reload.js";
import logger from "../../../utils/logger";
import { recordAuthRefreshExecutionGap } from "../../auth/refresh-environment";
import { managedMiniAppAttentionSnapshot, subscribeManagedMiniAppAttention, setManagedMiniAppAttentionFlush, destroyAllManagedMiniAppTabs, reloadManagedMiniAppDevicePermissions } from "../../browser/embedded-browser-manager";
import { MiniAppAttentionReporter } from "../../browser/miniapp-attention";
import { publishMiniAppPermissionsChange } from "../../browser/miniapp-permission-changes";
import { enqueueElectronObservabilityEvent, isElectronObservabilityShuttingDown, getElectronObservabilityAppInstanceId } from "../../observability/outbox";
import { MINIAPP_CREATION_STATE_EVENT, miniAppCreationOutboxPayload } from "../../observability/miniapp-creation";
import { sanitizeBackgroundDesktopRuntimePayload, BACKGROUND_DESKTOP_RUNTIME_EVENT } from "../../observability/background-desktop";
import { recordElectronStartupRuntimeReady } from "../../observability/startup-performance";
import { setLocalWorkActive } from "../../power";
import { pluginAppearanceStartupGate } from "../../plugin-appearance/startup-fault";
import { resolveLocalRuntimeDataDir } from "../data-dir";
import { notifyDataDirRuntimeReady, notifyDataDirRuntimeTerminalFailure, notifyDataDirRuntimeStartAttempt } from "../data-dir-relocation-guard";
import { prepareLocalRuntimeNativeSqliteEnv } from "../native-sqlite-env";
import { resolveLocalRuntimeLaunchPlan } from "../test-data-isolation";
import { resetUtilityRuntimeStartBlockForTests, isUtilityRuntimeStartBlocked } from "../runtime-start-guard";
export { blockUtilityRuntimeStart, isUtilityRuntimeStartBlocked } from "../runtime-start-guard";

import { LocalRuntimeUtilityProcessManager } from "./utility-process-manager";
import { releaseComputerUseLease, resetComputerUseRuntimeForTests, takeComputerUseChannel, ensureComputerUseUtilityStarted as computerUseEnsureComputerUseUtilityStarted, attachPendingComputerUseChannel, stopComputerUseUtility } from "../computer-use";
export { releaseComputerUseLease };
import { createExecutionContinuity } from "./execution-continuity";
import { RUNTIME_TRANSPORT_LOST_CHANNEL } from "./control";
import { serveUtilityPlaneBRequest } from "./plane-b";
import { importRuntimeTransportModule } from "./runtime-transport-module.js";
import { resolveUtilityProxyEnv } from "./proxy-env";
import { SupervisorMetricsObserver } from "./supervisor-metrics";
import { UtilityRuntimeObserver } from "./utility-runtime-observer";
import { configureUtilityRuntimeDiagnosticsLogger, utilityRuntimeDiagnostics } from "./utility-runtime-diagnostics";
import { DEFAULT_RUNTIME_MEMORY_MONITOR_INTERVAL_MS, MIN_RUNTIME_MEMORY_MONITOR_INTERVAL_MS, MAX_RUNTIME_MEMORY_MONITOR_INTERVAL_MS } from "./runtime-memory-monitor-contract";
let hooks = null;
let routingContext;
configureUtilityRuntimeDiagnosticsLogger(logger);
// Main's Mini App tab report, coalesced over bursts of changes. A runtime that is not ready skips
// it and receives the full snapshot when it becomes ready.
const miniAppAttentionReporter = new MiniAppAttentionReporter(managedMiniAppAttentionSnapshot, reportMiniAppAttention);
subscribeManagedMiniAppAttention(() => miniAppAttentionReporter.changed());
// A Mini App page about to load is reported at once, so the runtime knows its calls come from a page.
setManagedMiniAppAttentionFlush(() => miniAppAttentionReporter.flushNow());
/** Runtime observations are queued only for the account Main is signed in as right now. */
function isSignedInAs(ownerUserId) {
    const auth = hooks?.getAuthContext();
    return (!!auth && typeof auth === 'object' && 'realUserID' in auth && auth.realUserID === ownerUserId);
}
function recordBackgroundDesktopTelemetry(telemetry) {
    try {
        const auth = hooks?.getAuthContext();
        const ownerUserId = auth &&
            typeof auth === 'object' &&
            'realUserID' in auth &&
            typeof auth.realUserID === 'string'
            ? auth.realUserID
            : undefined;
        if (!ownerUserId || !telemetry || typeof telemetry !== 'object' || Array.isArray(telemetry))
            return;
        const payload = sanitizeBackgroundDesktopRuntimePayload({
            ...telemetry,
            owner_user_id: ownerUserId,
        });
        if (Object.keys(payload).length === 0)
            return;
        enqueueElectronObservabilityEvent(BACKGROUND_DESKTOP_RUNTIME_EVENT, payload);
    }
    catch {
        // Telemetry must remain fail-open.
    }
}
export function registerUtilityRuntimeMainHooks(next) {
    hooks = next;
}
export function resetUtilityRuntimeForTests() {
    manager = null;
    resetComputerUseRuntimeForTests();
    executionContinuityController?.dispose();
    executionContinuityController = null;
    mainFetchPromises.clear();
    mainLinkGenerations.clear();
    mainLinkSequence += 1;
    runtimeFailReason = null;
    runtimeNotificationQueue = Promise.resolve();
    resetUtilityRuntimeStartBlockForTests();
    autoStartHeldUntilExplicitStart = false;
    routingContext = undefined;
    runtimeMemoryRecording = false;
    runtimeMemoryIntervalMs = DEFAULT_RUNTIME_MEMORY_MONITOR_INTERVAL_MS;
    runtimeMemorySamples = [];
    runtimeHeapSamplingStartedAtMs = null;
    lastRuntimeHeapProfile = null;
    utilityRuntimeDiagnostics.reset();
}
let stopGeneration = 0;
let autoStartHeldUntilExplicitStart = false;
let manager = null;
function canAutoStartUtilityRuntime() {
    return (!autoStartHeldUntilExplicitStart &&
        !isUtilityRuntimeStartBlocked() &&
        !isElectronObservabilityShuttingDown());
}
let executionContinuityController = null;
const DEFAULT_TRANSPORT_CONSUMER = 'default';
const mainFetchPromises = new Map();
const mainLinkGenerations = new Map();
let mainLinkSequence = 0;
let runtimeFailReason = null;
let runtimeNotificationQueue = Promise.resolve();
const MAX_RUNTIME_MEMORY_SAMPLES = 1200;
let runtimeMemoryRecording = false;
let runtimeMemoryIntervalMs = DEFAULT_RUNTIME_MEMORY_MONITOR_INTERVAL_MS;
let runtimeMemorySamples = [];
let runtimeHeapSamplingStartedAtMs = null;
let lastRuntimeHeapProfile = null;
let runtimeTransportModulePromise = null;
function appendRuntimeMemorySample(sample) {
    const { type: _type, ...persisted } = sample;
    runtimeMemorySamples.push(persisted);
    if (runtimeMemorySamples.length > MAX_RUNTIME_MEMORY_SAMPLES) {
        runtimeMemorySamples = runtimeMemorySamples.slice(-MAX_RUNTIME_MEMORY_SAMPLES);
    }
}
function rememberRuntimeHeapProfile(profile) {
    const summary = {
        profilePath: profile.profilePath,
        sampleCount: profile.sampleCount,
        sampledBytes: profile.sampledBytes,
        startedAtMs: profile.startedAtMs,
        stoppedAtMs: profile.stoppedAtMs,
    };
    lastRuntimeHeapProfile = summary;
    return summary;
}
/**
 * Lazy dynamic import for `@mavis/shared/runtime-transport`: `@mavis/shared`
 * is ESM-only while Electron main is compiled to CommonJS, so a static value
 * import would become `require(...)` and crash at main-process module load.
 */
function loadRuntimeTransportModule() {
    if (!runtimeTransportModulePromise) {
        const pending = importRuntimeTransportModule().catch((error) => {
            if (runtimeTransportModulePromise === pending)
                runtimeTransportModulePromise = null;
            throw error;
        });
        runtimeTransportModulePromise = pending;
    }
    return runtimeTransportModulePromise;
}
/**
 * Serializes renderer lifecycle pushes in manager callback order. Manager
 * callbacks are synchronous, but delivery paths cross lazy async module
 * boundaries; without one queue a terminal failure can overtake runtime-lost.
 */
function enqueueRuntimeNotification(label, send) {
    runtimeNotificationQueue = runtimeNotificationQueue.then(send).catch(() => {
        logger.error(`[UtilityRuntime] ${label} broadcast failed`);
    });
}
function broadcastRuntimeLost(info) {
    mainFetchPromises.clear();
    mainLinkGenerations.clear();
    mainLinkSequence += 1;
    // Lazy electron import: a static one would throw at module load in
    // binary-less environments (CI unit runners) via electron/index.js.
    enqueueRuntimeNotification('runtime-lost', async () => {
        const { BrowserWindow } = await import('electron');
        for (const window of BrowserWindow.getAllWindows()) {
            try {
                window.webContents.send(RUNTIME_TRANSPORT_LOST_CHANNEL, info);
            }
            catch {
                logger.warn('[UtilityRuntime] runtime-lost broadcast failed');
            }
        }
    });
}
/**
 * Pushes a terminal supervisor verdict to every open window. The startup path
 * sends RUNTIME_FAILED once from window creation; a mid-session latch
 * (crash-loop breaker) happens long after that, so without this push the
 * renderer would only ever see a generic transport-lost and keep polling a
 * runtime that is not coming back.
 */
function broadcastRuntimeFailed(failReason) {
    if (!hooks) {
        // Only reachable when this module is driven directly (unit tests); in the
        // app the local-runtime module registers hooks at import time. Log rather
        // than drop silently — an unreported terminal verdict is the exact
        // failure mode the crash-loop breaker exists to eliminate.
        logger.error(`[UtilityRuntime] terminal verdict not broadcast (no main hooks): ${failReason.message}`);
        return;
    }
    const registeredHooks = hooks;
    enqueueRuntimeNotification('runtime-failed', () => registeredHooks.broadcastRuntimeFailed(failReason));
}
function failureTypeForReasonCode(reasonCode) {
    if (reasonCode === 'crash_loop')
        return 'runtime_crash_loop';
    if (reasonCode === 'memory_pressure' ||
        reasonCode === 'runtime_unresponsive' ||
        reasonCode === 'oom') {
        return 'runtime_recovery_failed';
    }
    return 'startup_error';
}
let networkServiceGoneListenerInstalled = false;
/**
 * Forwards Network Service exits to the utility runtime. After Chromium
 * restarts the Network Service, the utility's Electron `net` factory can stay
 * bound to the dead context, so the runtime switches to Node fetch.
 */
function installNetworkServiceGoneListener() {
    if (networkServiceGoneListenerInstalled)
        return;
    networkServiceGoneListenerInstalled = true;
    void import('electron').then(({ app }) => {
        app.on('child-process-gone', (_event, details) => {
            if (details.type !== 'Utility' || details.serviceName !== 'network.mojom.NetworkService') {
                return;
            }
            logger.warn(`[UtilityRuntime] network service gone (reason=${details.reason}); notifying runtime`);
            manager?.notifyNetworkServiceGone();
        });
    })
        .catch(() => {
        logger.warn('[UtilityRuntime] network service listener install failed');
    });
}
const NETWORK_PROBE_TIMEOUT_MS = 5000;
/**
 * Whether Main's own Electron `net` (the restarted Network Service, current
 * system proxy) gets any HTTP response from `origin`. Lets the manager tell a
 * stale utility fallback apart from a machine that is actually offline.
 */
async function probeNetworkReachableViaMainNet(origin) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), NETWORK_PROBE_TIMEOUT_MS);
    try {
        const { net } = await import('electron');
        const response = await net.fetch(origin, { method: 'HEAD', signal: controller.signal });
        void response.body?.cancel().catch(() => undefined);
        return true;
    }
    catch {
        return false;
    }
    finally {
        clearTimeout(timer);
    }
}
function getManager() {
    if (manager)
        return manager;
    installNetworkServiceGoneListener();
    const launchPlan = resolveLocalRuntimeLaunchPlan(process.env.NEXT_PUBLIC_BUILD_ENV, process.env.MAVIS_LOCAL_RUNTIME_ISOLATION);
    const runtimeObserver = new UtilityRuntimeObserver({
        emit: enqueueElectronObservabilityEvent,
        isQuitInProgress: isElectronObservabilityShuttingDown,
    });
    const supervisorMetrics = new SupervisorMetricsObserver({
        isQuitInProgress: isElectronObservabilityShuttingDown,
    });
    const lifecycleObserver = {
        observe: (event) => {
            runtimeObserver.observe(event);
            supervisorMetrics.observe(event);
        },
    };
    if (!executionContinuityController) {
        executionContinuityController = createExecutionContinuity();
        // Read-only breadcrumb for OAuth refresh summaries; listener errors are
        // already isolated by the continuity controller.
        executionContinuityController.continuity.onGap((observation) => recordAuthRefreshExecutionGap(observation.executionGapMs));
    }
    const entryPath = resolveUtilityRuntimeEntryPath();
    manager = new LocalRuntimeUtilityProcessManager({
        ...(entryPath ? { entryPath } : {}),
        bootstrapTimeoutMs: launchPlan.utilityBootstrapTimeoutMs,
        ...(isUtilityRuntimeHealthRecoveryDisabled() ? { runtimeHealthTimeoutMs: false } : {}),
        executionContinuity: executionContinuityController.continuity,
        resolveDataDir: resolveLocalRuntimeDataDir,
        buildEnv: async () => {
            await hooks?.prepareForkEnv();
            try {
                prepareLocalRuntimeNativeSqliteEnv();
            }
            catch {
                logger.warn('[UtilityRuntime] native sqlite env prepare failed');
            }
            // Managed-env / sqlite mutations above land on process.env (merged by
            // the manager); the proxy env is fork-specific (§2.6): OS/PAC proxy
            // resolved once through Chromium, loopback pinned into NO_PROXY.
            const proxyEnv = resolveUtilityProxyEnv(undefined, process.env, (message) => logger.warn(`[UtilityRuntime] ${message}`));
            let mcodeToolsHostBinDir;
            try {
                mcodeToolsHostBinDir = hooks?.getMcodeToolsHostBinDir?.();
            }
            catch {
                logger.warn('[UtilityRuntime] mcode-tools host bin dir unavailable');
            }
            // Always set the key: an inherited value from another App must never reach this Runtime.
            const revisionFile = hooks?.getDevReloadFile?.();
            return {
                ...proxyEnv,
                MAVIS_MCODE_TOOLS_HOST_BIN_DIR: mcodeToolsHostBinDir,
                MAVIS_DEV_RUNTIME_REVISION_FILE: revisionFile,
                MAVIS_DEV_RUNTIME_LOADED_REVISION: revisionFile && readDevRuntimeRevision(revisionFile),
            };
        },
        getAuthContext: () => hooks?.getAuthContext(),
        recoverAuthContext: (rejectedAccessToken, loginEpoch) => hooks?.recoverAuthContext?.(rejectedAccessToken, loginEpoch),
        getPromptConfigKey: () => hooks?.getPromptConfigKey?.(),
        getRoutingContext: () => routingContext,
        getContextWindowUsageEnabled: () => hooks?.getContextWindowUsageEnabled?.() === true,
        getLocale: () => hooks?.getLocale?.(),
        getComputerUseChannel: takeComputerUseChannel,
        ensureComputerUseReady: () => computerUseEnsureComputerUseUtilityStarted({
            canAcceptRuntimeChannel: () => manager?.canAcceptComputerUseChannel() ?? false,
            connectRuntimeChannel: (channel) => manager?.connectComputerUseChannel(channel) ?? false,
            isEnglishLocale: () => hooks?.isEnglishLocale?.() ?? true,
            onShadowTelemetry: recordBackgroundDesktopTelemetry,
        }),
        getRunawayGuardConfig: () => hooks?.getRunawayGuardConfig?.() ?? {},
        getAccountHoldPolicy: () => hooks?.getAccountHoldPolicy?.() ?? {},
        getPromptSuggestionPolicy: () => hooks?.getPromptSuggestionPolicy?.() ?? {},
        getGenUiPolicy: () => hooks?.getGenUiPolicy?.() ?? {},
        getAdvisorPolicy: () => hooks?.getAdvisorPolicy?.() ?? {},
        getBunnyPolicy: () => hooks?.getBunnyPolicy?.(),
        getToolResultCompactionConfig: () => hooks?.getToolResultCompactionConfig?.() ?? {},
        getBunnyContextConfig: () => hooks?.getBunnyContextConfig?.() ?? {},
        getCollectionPolicy: () => hooks?.getCollectionPolicy?.() ?? DEFAULT_COLLECTION_POLICY,
        getStartupExecutionPolicy: () => hooks?.getStartupExecutionPolicy?.(),
        getAppVersion: () => hooks?.getAppVersion() ?? 'unknown',
        appInstanceId: getElectronObservabilityAppInstanceId(),
        resolveIsEnglishLocale: () => hooks?.isEnglishLocale?.() ?? true,
        getEvalCaptureConfig: () => hooks?.getEvalCaptureConfig(),
        getWorkspaceEvalTurnCaptures: () => hooks?.workspaceEvalTurnCaptures === true,
        getBrowserAdapter: () => hooks?.getBrowserAdapter(),
        ...(hooks?.openMiniAppSurface ? { openMiniAppSurface: hooks.openMiniAppSurface } : {}),
        ...(hooks?.closeMiniAppSurface ? { closeMiniAppSurface: hooks.closeMiniAppSurface } : {}),
        ...(hooks?.sleepMiniAppSurface ? { sleepMiniAppSurface: hooks.sleepMiniAppSurface } : {}),
        ...(hooks?.requestMiniAppToolApproval
            ? { requestMiniAppToolApproval: hooks.requestMiniAppToolApproval }
            : {}),
        isMiniAppSurfaceEnabled: () => getConfig().beta.filePanelBrowser === true,
        onMiniAppGenerationLost: () => {
            destroyAllManagedMiniAppTabs();
        },
        getHostDiagnosticsProvider: () => hooks?.getHostDiagnosticsProvider(),
        onRuntimeMemorySample: appendRuntimeMemorySample,
        onRuntimeHealthSample: (sample) => utilityRuntimeDiagnostics.recordHealth(sample),
        onSkillRegistryDiagnostic: (diagnostic) => utilityRuntimeDiagnostics.recordSkillRegistryDiagnostic(diagnostic),
        onWorkspaceIndexingObservation: ({ ownerUserId, event }) => {
            if (!isSignedInAs(ownerUserId))
                return;
            enqueueElectronObservabilityEvent('workspace_indexing.state', {
                ...event,
                owner_user_id: ownerUserId,
            });
        },
        onMiniAppCreationObservation: ({ ownerUserId, event }) => {
            if (!isSignedInAs(ownerUserId))
                return;
            enqueueElectronObservabilityEvent(MINIAPP_CREATION_STATE_EVENT, miniAppCreationOutboxPayload(event, ownerUserId));
        },
        onMiniAppPermissionsChanged: ({ pluginId }) => {
            // Without a plugin id the signed-in account changed: every cached device answer may be stale.
            if (pluginId === undefined)
                void reloadManagedMiniAppDevicePermissions();
            publishMiniAppPermissionsChange(pluginId === undefined ? {} : { pluginId });
        },
        onRuntimePowerDemand: setLocalWorkActive,
        storageCleanup: getDesktopStorageCleanup(),
        beforeLaunch: () => pluginAppearanceStartupGate(),
        probeNetworkReachable: probeNetworkReachableViaMainNet,
        onDevReloadReady: () => {
            if (!hooks?.getDevReloadFile?.() || !manager)
                return;
            const generation = stopGeneration;
            const stopped = manager.stop();
            void stopped
                .then(async (result) => {
                if (result.status !== 'exited' ||
                    generation !== stopGeneration ||
                    !canAutoStartUtilityRuntime())
                    return;
                if (await ensureUtilityRuntimeStarted()) {
                    await hooks?.onDevRuntimeReloaded?.();
                    logger.info('[dev-runtime] Reload complete.');
                }
                else {
                    logger.warn('[dev-runtime] Reload failed.');
                }
            })
                .catch(() => logger.warn('[dev-runtime] Reload failed.'));
        },
        onRuntimeReady: () => {
            runtimeFailReason = null;
            const registeredHooks = hooks;
            if (registeredHooks?.broadcastRuntimeReady) {
                enqueueRuntimeNotification('runtime-ready', () => registeredHooks.broadcastRuntimeReady?.());
            }
            notifyDataDirRuntimeReady();
            // CUA may finish first while local-runtime is still starting. Reconcile
            // the pending transferred port as soon as the runtime publishes ready;
            // otherwise the CUA activation would report success but leave v2 on the
            // unavailable client until a later activation.
            attachPendingComputerUseChannel({
                canAcceptRuntimeChannel: () => manager?.canAcceptComputerUseChannel() ?? false,
                connectRuntimeChannel: (channel) => manager?.connectComputerUseChannel(channel) ?? false,
            });
            if (runtimeMemoryRecording) {
                void manager
                    ?.configureRuntimeMemoryMonitoring(true, runtimeMemoryIntervalMs)
                    .catch(() => logger.warn('[UtilityRuntime] memory monitor resume failed'));
            }
            recordElectronStartupRuntimeReady();
            // A new runtime knows nothing about the tabs Main holds; give it the full picture.
            miniAppAttentionReporter.flush();
        },
        onRuntimeFailed: ({ message, terminal, reasonCode }) => {
            runtimeFailReason = message;
            // A terminal verdict must reach windows that are already open; the
            // once-per-window startup push cannot see a mid-session latch.
            if (terminal) {
                notifyDataDirRuntimeTerminalFailure(reasonCode);
                broadcastRuntimeFailed({
                    type: failureTypeForReasonCode(reasonCode),
                    message,
                });
            }
        },
        onRuntimeLost: (info) => {
            runtimeHeapSamplingStartedAtMs = null;
            broadcastRuntimeLost(info);
            utilityRuntimeDiagnostics.writeSnapshot('runtime_lost');
        },
        onRuntimeStopped: () => {
            runtimeHeapSamplingStartedAtMs = null;
            broadcastRuntimeLost({ code: 0 });
        },
        lifecycleObserver,
        logger: logger,
    });
    return manager;
}
const UTILITY_RUNTIME_HEALTH_RECOVERY_KILL_SWITCH = 'MAVIS_ELECTRON_DISABLE_UTILITY_HEALTH_RECOVERY';
/** Emergency rollback only: `1` disables post-ready no-health recycling. */
export function isUtilityRuntimeHealthRecoveryDisabled(env = process.env) {
    return env[UTILITY_RUNTIME_HEALTH_RECOVERY_KILL_SWITCH] === '1';
}
export async function ensureUtilityRuntimeStarted(options = {}) {
    if (isUtilityRuntimeStartBlocked())
        return false;
    autoStartHeldUntilExplicitStart = false;
    notifyDataDirRuntimeStartAttempt();
    return getManager().ensureStarted(options);
}
/** Lazily starts the sibling CUA utility after a conversation explicitly opts
 * into Computer Use. Failure is soft: local-runtime-v2 remains healthy. */
export async function ensureComputerUseUtilityStarted() {
    if (isUtilityRuntimeStartBlocked())
        return false;
    return computerUseEnsureComputerUseUtilityStarted({
        canAcceptRuntimeChannel: () => getManager().canAcceptComputerUseChannel(),
        connectRuntimeChannel: (channel) => getManager().connectComputerUseChannel(channel),
        isEnglishLocale: () => hooks?.isEnglishLocale?.() ?? true,
        onShadowTelemetry: recordBackgroundDesktopTelemetry,
    });
}
export async function proposeUtilityPptEdits(input, signal) {
    if (isUtilityRuntimeStartBlocked())
        throw new Error('proposal_failed');
    return getManager().proposePptEdits(input, signal);
}
export async function hasUtilityUserPptxReference(sessionId, filePath) {
    if (isUtilityRuntimeStartBlocked())
        return false;
    return getManager().hasUserPptxReference(sessionId, filePath);
}
export async function listUtilityPptArtifacts(sessionId) {
    if (isUtilityRuntimeStartBlocked())
        throw new Error('PPT preview runtime unavailable');
    return getManager().listPptArtifacts(sessionId);
}
/**
 * The installed plugins' appearance (themes, fonts, page slots, settings), disabled plugins
 * included, from the ready local runtime. Starts the runtime when it is not running; rejects
 * when it cannot start. There is no push channel: call again after the runtime is ready and
 * after plugin install, enable, disable, uninstall or update, and compare `revision`.
 */
export async function requestUtilityAppearanceList(signal) {
    if (isUtilityRuntimeStartBlocked())
        throw new Error('Plugin appearance runtime unavailable');
    return getManager().requestAppearanceList(signal);
}
export async function requestUtilityMiniApp(method, pluginId, signal) {
    assertMiniAppRuntimeStartable();
    return getManager().requestMiniApp(method, pluginId, signal);
}
export async function setUtilityMiniAppPermission(input) {
    assertMiniAppRuntimeStartable();
    return getManager().setMiniAppPermission(input);
}
export async function submitUtilityMiniAppPermissions(input) {
    assertMiniAppRuntimeStartable();
    return getManager().submitMiniAppPermissions(input);
}
export async function setUtilityMiniAppAutostart(input) {
    assertMiniAppRuntimeStartable();
    return getManager().setMiniAppAutostart(input);
}
/**
 * Never starts the runtime and never rejects: a failure is logged, and a report lost to a restart
 * is replaced by the full snapshot sent on the next ready. Settles once the runtime acknowledged.
 */
async function reportMiniAppAttention(snapshot) {
    try {
        await manager?.reportMiniAppAttention(snapshot);
    }
    catch {
        logger.warn('[UtilityRuntime] Mini App attention report failed');
    }
}
export async function runUtilityMiniAppAgent(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().runMiniAppAgent(input, options);
}
export async function sessionRunUtilityMiniAppAgent(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().sessionRunMiniAppAgent(input, options);
}
export async function replyUtilityMiniAppAgent(input) {
    assertMiniAppRuntimeStartable();
    return getManager().replyMiniAppAgent(input);
}
export async function openUtilityMiniAppAgent(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().openMiniAppAgent(input, options);
}
export async function modelsUtilityMiniAppAgent(input) {
    assertMiniAppRuntimeStartable();
    return getManager().modelsMiniAppAgent(input);
}
export async function agentsUtilityMiniAppAgent(input) {
    assertMiniAppRuntimeStartable();
    return getManager().agentsMiniAppAgent(input);
}
/** Page-path `tool.request`; `pluginId` was resolved by Main from the sending tab. */
export async function requestUtilityMiniAppTools(input) {
    assertMiniAppRuntimeStartable();
    return getManager().requestMiniAppTools(input);
}
export async function createUtilityMiniAppAgent(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().createMiniAppAgent(input, options);
}
/** Host side panel now shows `sessionId`, so its asks can wait for an answer there. */
export async function panelOpenedUtilityMiniAppAgent(input) {
    assertMiniAppRuntimeStartable();
    return getManager().reportMiniAppAgentPanel('agent.panelOpened', input);
}
/** Host side panel no longer shows `sessionId`. */
export async function panelClosedUtilityMiniAppAgent(input) {
    assertMiniAppRuntimeStartable();
    return getManager().reportMiniAppAgentPanel('agent.panelClosed', input);
}
export async function answerUtilityMiniAppAgent(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().answerMiniAppAgent(input, options);
}
/** Page-path observer; settles when the subscription ends. */
export async function observeUtilityMiniAppAgent(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().observeMiniAppAgent(input, options);
}
export async function listUtilityMiniAppAgentSessions(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().listMiniAppAgentSessions(input, options);
}
export async function getUtilityMiniAppAgentSession(input, options) {
    assertMiniAppRuntimeStartable();
    return getManager().getMiniAppAgentSession(input, options);
}
function assertMiniAppRuntimeStartable() {
    if (isUtilityRuntimeStartBlocked()) {
        throw Object.assign(new Error('Mini App runtime is unavailable'), {
            code: 'runtime_unavailable',
        });
    }
}
export function isUtilityRuntimeReady() {
    return manager?.isReady() ?? false;
}
export function getUtilityRuntimeStartupToken() {
    return manager?.getStartupToken() ?? null;
}
export function getUtilityRuntimeProcessId() {
    return manager?.getProcessId() ?? null;
}
export function getUtilityRuntimeMemoryMonitorState() {
    return {
        ready: manager?.isReady() ?? false,
        recording: runtimeMemoryRecording,
        intervalMs: runtimeMemoryIntervalMs,
        processId: manager?.getProcessId() ?? null,
        startupToken: manager?.getStartupToken() ?? null,
        heapSamplingStartedAtMs: runtimeHeapSamplingStartedAtMs,
        lastProfile: lastRuntimeHeapProfile ? { ...lastRuntimeHeapProfile } : null,
        samples: runtimeMemorySamples.map((sample) => ({ ...sample })),
    };
}
export async function setUtilityRuntimeMemoryRecording(enabled, intervalMs = DEFAULT_RUNTIME_MEMORY_MONITOR_INTERVAL_MS) {
    if (!Number.isSafeInteger(intervalMs) ||
        intervalMs < MIN_RUNTIME_MEMORY_MONITOR_INTERVAL_MS ||
        intervalMs > MAX_RUNTIME_MEMORY_MONITOR_INTERVAL_MS) {
        throw new Error('invalid local runtime memory monitor interval');
    }
    runtimeMemoryIntervalMs = intervalMs;
    if (enabled) {
        const ready = await ensureUtilityRuntimeStarted();
        if (!ready)
            throw new Error('local runtime is not ready');
        await getManager().configureRuntimeMemoryMonitoring(true, intervalMs);
        runtimeMemoryRecording = true;
    }
    else {
        runtimeMemoryRecording = false;
        if (manager?.isReady()) {
            await manager.configureRuntimeMemoryMonitoring(false, intervalMs);
        }
    }
    return getUtilityRuntimeMemoryMonitorState();
}
export function clearUtilityRuntimeMemorySamples() {
    runtimeMemorySamples = [];
    return getUtilityRuntimeMemoryMonitorState();
}
export async function startUtilityRuntimeHeapSampling() {
    const ready = await ensureUtilityRuntimeStarted();
    if (!ready)
        throw new Error('local runtime is not ready');
    const started = await getManager().startRuntimeHeapSampling();
    runtimeHeapSamplingStartedAtMs = started.startedAtMs;
    return getUtilityRuntimeMemoryMonitorState();
}
export async function stopUtilityRuntimeHeapSampling() {
    if (!manager?.isReady())
        throw new Error('local runtime is not ready');
    const stopped = await manager.stopRuntimeHeapSampling();
    runtimeHeapSamplingStartedAtMs = null;
    rememberRuntimeHeapProfile(stopped);
    return getUtilityRuntimeMemoryMonitorState();
}
export function getUtilityRuntimeFailReason() {
    // A latched terminal failure outranks the transient message variable:
    // stopUtilityRuntime() clears the latter, but a latched manager is still
    // not coming back — losing the reason would leave the UI loading forever.
    return manager?.getTerminalFailure()?.message ?? runtimeFailReason;
}
/**
 * Structured terminal verdict (crash-loop breaker, init-failure latch), or
 * null while the runtime is not terminally failed. Unlike the string fail
 * reason this survives stop()/start cycles for as long as the latch does.
 */
export function getUtilityRuntimeTerminalFailure() {
    return manager?.getTerminalFailure() ?? null;
}
export async function setUtilityRuntimeAuthContext(authContext) {
    await manager?.setAuthContext(authContext);
}
/** Updates the main-owned managed-backend routing snapshot and live utility. */
export function setUtilityRuntimeRoutingContext(next) {
    routingContext = next;
    manager?.setRoutingContext(next);
}
export function setUtilityRuntimeContextWindowUsageEnabled(enabled) {
    manager?.setContextWindowUsageEnabled(enabled);
}
export function setUtilityRuntimeLocale(locale) {
    manager?.setLocale(locale);
}
export function setUtilityRuntimeRunawayGuardConfig(config) {
    manager?.setRunawayGuardConfig(config);
}
export function setUtilityRuntimeAccountHoldPolicy(policy) {
    manager?.setAccountHoldPolicy(policy);
}
export function setUtilityRuntimePromptSuggestionPolicy(policy) {
    manager?.setPromptSuggestionPolicy(policy);
}
export function setUtilityRuntimeGenUiPolicy(policy) {
    manager?.setGenUiPolicy(policy);
}
export function setUtilityRuntimeAdvisorPolicy(policy) {
    manager?.setAdvisorPolicy(policy);
}
export function setUtilityRuntimeBunnyPolicy(policy) {
    return manager?.setBunnyPolicy(policy) ?? Promise.resolve(false);
}
export function setUtilityRuntimeToolResultCompactionConfig(config) {
    manager?.setToolResultCompactionConfig(config);
}
export function setUtilityRuntimeBunnyContextConfig(config) {
    manager?.setBunnyContextConfig(config);
}
/** Publishes the main-owned effective collection policy to the live utility. */
export function setUtilityRuntimeCollectionPolicy(policy) {
    manager?.setCollectionPolicy(policy);
}
/**
 * Flushes the utility-owned disk log transports before a feedback upload
 * reads the log directory. Resolves `false` when no utility runtime is
 * running (nothing to flush) or the flush ACK misses its deadline; the
 * upload proceeds either way.
 */
export async function flushUtilityRuntimeLogs() {
    if (!manager)
        return false;
    return manager.flushLogs();
}
export async function collectUtilityRuntimeSessionReport(sessionId) {
    if (!manager)
        throw new Error('session_report_runtime_unavailable');
    return manager.collectSessionReport(sessionId);
}
/** Bunny's recent Sessions and state, keyed by its current main Session. */
export async function collectUtilityRuntimeBunnyFeedbackReport(mainSessionId) {
    if (!manager)
        throw new Error('session_report_runtime_unavailable');
    return manager.collectSessionReport(mainSessionId, 'bunny');
}
/** Internal-build feedback: the utility writes the Session's Workspace snapshot into `outputDir`. */
export async function captureUtilityRuntimeWorkspaceSnapshot(sessionId, outputDir) {
    if (!manager)
        throw new Error('workspace_snapshot_runtime_unavailable');
    return manager.captureWorkspaceSnapshot(sessionId, outputDir);
}
export async function stopUtilityRuntime(options) {
    const cuaOptions = options?.forceKillComputerUseOnTimeout ? { forceKillOnTimeout: true } : undefined;
    if (options?.holdUntilExplicitStart) {
        autoStartHeldUntilExplicitStart = true;
    }
    stopGeneration += 1;
    if (!manager) {
        await stopComputerUseUtilitySafely(cuaOptions);
        runtimeFailReason = null;
        runtimeHeapSamplingStartedAtMs = null;
        return { status: 'exited' };
    }
    // Computer Use drains alongside the runtime so a slow runtime stop does not consume the
    // quit budget the bridge needs to stop its native daemon.
    const computerUseStopped = stopComputerUseUtilitySafely(cuaOptions);
    try {
        return await manager.stop();
    }
    finally {
        await computerUseStopped;
        // The draining runtime may have requested Computer Use again; stop that generation too.
        await stopComputerUseUtilitySafely(cuaOptions);
        await runtimeNotificationQueue;
        runtimeFailReason = null;
        runtimeHeapSamplingStartedAtMs = null;
    }
}
/** A Computer Use stop failure is logged and never changes the runtime stop result. */
function stopComputerUseUtilitySafely(options) {
    return (options ? stopComputerUseUtility(options) : stopComputerUseUtility()).catch((error) => {
        logger.warn(`[UtilityRuntime] computer use stop failed: ${error instanceof Error ? error.name : 'unknown'}`);
    });
}
/**
 * Renderer port hand-off: returns whether a MessagePort pair was delivered.
 * The renderer resolves its `requestPort()` bridge call against this result
 * and then waits for the port on RUNTIME_TRANSPORT_PORT_CHANNEL.
 * `terminal: true` tells the renderer the runtime is latched failed and
 * reconnect polling is pointless (RUNTIME_FAILED owns the user-facing UX).
 */
export async function connectRendererToUtilityRuntime(target) {
    if (!canAutoStartUtilityRuntime()) {
        return { enabled: true, connected: false };
    }
    const currentManager = getManager();
    const connected = await currentManager.connectRenderer(target, {
        canStart: canAutoStartUtilityRuntime,
    });
    if (connected)
        return { enabled: true, connected: true };
    if (currentManager.getTerminalFailure() !== null) {
        return { enabled: true, connected: false, terminal: true };
    }
    return { enabled: true, connected: false };
}
export function disconnectRendererFromUtilityRuntime(rendererId, reason) {
    if (!manager)
        return;
    logger.info(`[UtilityRuntime] renderer ${rendererId} disconnected (${reason})`);
    manager.disconnectRenderer(rendererId);
}
/**
 * Main's own transport connection into the utility runtime. Used by the
 * app:// protocol handler while plane-B disk serving (§2.2 B1) is pending,
 * so previews/avatars keep working in utility mode. Rebuilt after a crash
 * refork (the broadcast handler drops the stale fetch).
 */
export async function fetchViaUtilityRuntime(request, consumer = DEFAULT_TRANSPORT_CONSUMER) {
    if (!canAutoStartUtilityRuntime()) {
        return new Response(JSON.stringify({ error: 'local_runtime_unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    // Plane B (§2.2 B1): element-src binaries are read from disk in main —
    // no byte ferrying out of the utility process for <img>/<video> loads.
    try {
        const planeB = await serveUtilityPlaneBRequest(request.method, new URL(request.url));
        if (planeB)
            return planeB;
    }
    catch {
        logger.warn('[UtilityRuntime] plane-B disk serve failed');
    }
    if (!canAutoStartUtilityRuntime()) {
        return new Response(JSON.stringify({ error: 'local_runtime_unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    notifyDataDirRuntimeStartAttempt();
    const ready = await getManager().ensureStarted({ canStart: canAutoStartUtilityRuntime });
    if (!ready) {
        return new Response(JSON.stringify({ error: 'local_runtime_unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    // Single-flight link creation per consumer: concurrent requests from one
    // owner share a connection, while unrelated long-lived streams cannot
    // head-of-line block another owner's command traffic.
    let activePromise = mainFetchPromises.get(consumer);
    if (!activePromise) {
        const pending = createMainTransportFetch(consumer).catch((error) => {
            if (mainFetchPromises.get(consumer) === pending)
                mainFetchPromises.delete(consumer);
            throw error;
        });
        activePromise = pending;
        mainFetchPromises.set(consumer, activePromise);
    }
    const mainFetch = await activePromise;
    if (!mainFetch) {
        if (mainFetchPromises.get(consumer) === activePromise) {
            mainFetchPromises.delete(consumer);
        }
        return new Response(JSON.stringify({ error: 'local_runtime_unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    return mainFetch(request);
}
async function createMainTransportFetch(consumer) {
    const [{ createRuntimeTransportFetch }, link] = await Promise.all([
        loadRuntimeTransportModule(),
        createMainTransportLink(consumer),
    ]);
    if (!link)
        return null;
    return createRuntimeTransportFetch({ link });
}
async function createMainTransportLink(consumer) {
    // Dynamic import keeps `MessageChannelMain` construction inside a function
    // for testability; `electron` itself is already a static dependency.
    const [{ MessageChannelMain }, { isRuntimeTransportServerFrame }] = await Promise.all([
        import('electron'),
        loadRuntimeTransportModule(),
    ]);
    const activeManager = getManager();
    const { port1, port2 } = new MessageChannelMain();
    // Generation stamp: a stale port's late close event must not tear down a
    // freshly rebuilt connection.
    const generation = ++mainLinkSequence;
    mainLinkGenerations.set(consumer, generation);
    const frameListeners = new Set();
    const lostListeners = new Set();
    port2.on('message', (event) => {
        if (!isRuntimeTransportServerFrame(event.data))
            return;
        for (const listener of [...frameListeners])
            listener(event.data);
    });
    port2.on('close', () => {
        if (mainLinkGenerations.get(consumer) === generation) {
            mainFetchPromises.delete(consumer);
            mainLinkGenerations.delete(consumer);
        }
        for (const listener of [...lostListeners]) {
            listener({ message: 'runtime transport port closed' });
        }
    });
    port2.start();
    const delivered = activeManager.deliverPortToUtility(port1);
    if (!delivered) {
        port2.close();
        return null;
    }
    return {
        post: (frame) => port2.postMessage(frame),
        subscribe: (listener) => {
            frameListeners.add(listener);
            return () => frameListeners.delete(listener);
        },
        subscribeLost: (listener) => {
            lostListeners.add(listener);
            return () => lostListeners.delete(listener);
        },
    };
}
