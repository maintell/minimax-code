import { UtilityStorageCleanupClient } from "./storage-cleanup-broker";
import { UtilityPptPreviewQueryServer } from "./ppt-preview-query-broker";
import { UtilityPluginAppearanceServer } from "./plugin-appearance-broker";
import { UtilityPptPreviewRenderClient } from "./ppt-preview-render-broker";
/**
 * Local-runtime utility process entry.
 *
 * Forked by `LocalRuntimeUtilityProcessManager` (utilityProcess.fork) for
 * every Electron local-runtime lifecycle. Keeps itself deliberately thin:
 * all lifecycle logic lives in the unit-tested `utility-server.ts`, all
 * request/stream framing in the runtime package's transport host. This file
 * only binds real process globals and boots the runtime.
 *
 * Environment expectations (injected by the manager via fork env — the
 * utility process has no Electron `app` API):
 * - `MAVIS_SQLITE3_MODULE_PATH` / `NODE_PATH`: native better-sqlite3
 *   resolution, precomputed in main (native-sqlite-env).
 * - `MAVIS_REGION` / `MAVIS_BUILD_ENV` / proxy / CA vars: main's
 *   bootstrapManagedRuntimeEnv output is inherited through the fork env.
 *
 * DNS result order is per-process libuv state (NOT env), so ipv4first must
 * be re-applied here — fork children do not inherit it (proposal §2.6).
 *
 * Electron-only Browser and diagnostics capabilities stay in main and are
 * reached through request-id brokers on the parent control channel.
 */
import dns from "dns";
import { getHeapStatistics } from "node:v8";
import { setConfigIssueReporter } from "@mavis/config";
import { DEFAULT_COLLECTION_POLICY } from "@mavis/shared/collection-policy";
import { resolveProductBuildIdentity } from "@mavis/shared/product-build-identity";
import { resolveLocalRuntimeV2DirectoryContract } from "../v2-paths";
import { loadWeChatRuntimeSdk } from "../wechat-sdk-wire";
import { startLocalRuntimeUtilityServer } from "./utility-server";
import { UtilityBrowserBrokerClient } from "./browser-broker";
import { UtilityDiagnosticsBrokerClient } from "./diagnostics-broker";
import { UtilityAuthRecoveryBrokerClient } from "./auth-recovery-broker";
import { UtilityNetworkProbeBrokerClient } from "./network-probe-broker";
import { UtilityRemoteSessionBrokerClient } from "./remote-session-broker";
import { UtilitySshPeerBrokerClient } from "./ssh-peer-broker";
import { UtilityMiniAppBrokerServer } from "./miniapp-broker";
import { UtilityMiniAppSurfaceClient } from "./miniapp-surface-broker";
import { UtilityMiniAppToolBroker } from "./miniapp-tool-broker";
import { watchDevRuntimeRevision } from "./dev-runtime-reload.js";
import { createUtilityProxyFetch } from "./proxy-fetch";
import { resolveElectronNetFetch } from "../electron-net-fetch";
import { resolveElectronDeviceOnline } from "./device-online";
import { createNetworkServiceAwareFetch, isRuntimeNetworkServiceGoneMessage } from "./network-service-fetch";
import { UtilityRuntimeMemoryMonitor } from "./runtime-memory-monitor";
import { importBundledEsm } from "./bundled-esm-imports";
import { createReconnectingComputerUseClient, UtilityComputerUseBrokerClient } from "./computer-use-broker";
/**
 * Reports a bootstrap milestone to main's stall watchdog.
 *
 * Deliberately independent of the utility server and of the module-scope
 * `parentPort` binding below: the first stage must be sendable before any
 * lifecycle wiring exists. Failures are swallowed — a bootstrap must never
 * die because its liveness ping could not be delivered.
 */
function reportBootstrapProgress(stage) {
    try {
        const port = process.parentPort;
        if (!port)
            return;
        const message = { type: 'runtime-bootstrap-progress', stage };
        port.postMessage(message);
    }
    catch {
        // Best-effort: main falls back to a single no-progress window.
    }
}
// First executable statement of the child: proves the fork produced a running
// Node context before any heavy module work begins.
reportBootstrapProgress('node-entry');
// This process has no UI: leave a trace in main's log (via stderr) when
// config.yaml fell back to defaults. Kinds and sections only, never values.
setConfigIssueReporter((issues) => {
    console.warn(`[config] config.yaml fell back to defaults: ${issues
        .map((issue) => (issue.section ? `${issue.kind}:${issue.section}` : issue.kind))
        .join(', ')}`);
});
const useVitestImport = process.env.VITEST === 'true';
const EVAL_REPORTER_REQUEST_TIMEOUT_MS = 3500;
const EVAL_REPORTER_FLUSH_TIMEOUT_MS = 4000;
/** `config.yaml` 缺省即开启,与 `@mavis/config` 的 dataContribution 默认值一致。 */
const DATA_CONTRIBUTION_DEFAULT_ENABLED = true;
/**
 * 读取 "数据用于优化体验" 开关,永不抛错。
 *
 * 走 `runtime.getDefaultLocalRuntimeConfig`(即 `@mavis/config` 的 `getConfig`,
 * 带进程内缓存)而不是静态 import,是为了跟 utility 进程既有的动态模块加载保持一致。
 * 上报是 best-effort:任何读取异常都回落到默认值,绝不让遥测把异常抛回运行时。
 */
function readUtilityDataContributionEnabled(runtime) {
    try {
        const value = runtime.getDefaultLocalRuntimeConfig()?.dataContribution?.enabled;
        return typeof value === 'boolean' ? value : DATA_CONTRIBUTION_DEFAULT_ENABLED;
    }
    catch {
        return DATA_CONTRIBUTION_DEFAULT_ENABLED;
    }
}
/** Chromium's online state for the offline wait; logs once when it is unavailable. */
function electronDeviceOnlineOption() {
    let isDeviceOnline;
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        isDeviceOnline = process.versions.electron
            ? resolveElectronDeviceOnline(require('electron'))
            : undefined;
    }
    catch {
        isDeviceOnline = undefined;
    }
    if (!isDeviceOnline) {
        warn('Chromium online state unavailable; offline detection uses network interfaces only');
        return {};
    }
    return { isDeviceOnline };
}
function importEsm(specifier) {
    const bundled = importBundledEsm(specifier);
    if (bundled)
        return bundled;
    if (useVitestImport) {
        return import(specifier);
    }
    // eslint-disable-next-line no-new-func -- Preserve native dynamic import in the CJS utility bundle.
    const dynamicImport = new Function('specifier', 'return import(specifier)');
    return dynamicImport(specifier);
}
async function prepareRuntime(init, brokers, transferredPorts) {
    // Per-process libuv state; must run in THIS process (see header).
    try {
        dns.setDefaultResultOrder('ipv4first');
    }
    catch {
        // Best-effort: older Node builds without the API just keep defaults.
    }
    const proxyFetch = createUtilityFetchAdapter();
    try {
        return await prepareRuntimeWithProxyFetch(init, brokers, proxyFetch, transferredPorts);
    }
    catch (error) {
        try {
            await proxyFetch?.close();
        }
        catch {
            warn('utility proxy dispatcher close after prepare failure failed');
        }
        // The failure diagnostic itself is emitted by the utility server's
        // init handler (always on, sanitized) — see utility-server.ts.
        throw error;
    }
}
let networkServiceGone = false;
let networkServiceAwareFetch = null;
function createUtilityFetchAdapter() {
    const electronFetch = resolveElectronNetFetch(reportElectronNetFetchDiagnostic);
    if (electronFetch) {
        networkServiceAwareFetch = createNetworkServiceAwareFetch(electronFetch, () => createUtilityProxyFetch(process.env, warn), { onFallbackUnhealthy: reportNetworkFallbackUnhealthy });
        if (networkServiceGone && networkServiceAwareFetch.fallbackToNodeFetch()) {
            warn('network service gone before prepare; runtime fetch switched to Node fetch');
        }
        return networkServiceAwareFetch;
    }
    return createUtilityProxyFetch(process.env, warn);
}
/** Asks Main to refork onto Electron `net` once Node fetch keeps failing. */
function reportNetworkFallbackUnhealthy(origin) {
    warn('runtime fetch keeps failing on Node fetch after network service restart');
    try {
        const message = {
            type: 'runtime-network-fallback-unhealthy',
            origin,
        };
        process.parentPort?.postMessage(message);
    }
    catch {
        // Recovery is best-effort; the request outcome is already decided.
    }
}
/**
 * The Network Service restarted under this utility; Electron `net` here may be
 * bound to the dead NetworkContext, so later runtime requests use Node fetch.
 */
function handleNetworkServiceGone(message) {
    if (!isRuntimeNetworkServiceGoneMessage(message))
        return false;
    networkServiceGone = true;
    if (!networkServiceAwareFetch) {
        warn('network service gone before prepare; runtime fetch will use Node fetch');
    }
    else if (networkServiceAwareFetch.fallbackToNodeFetch()) {
        warn('network service gone; runtime fetch switched to Node fetch');
    }
    return true;
}
async function prepareRuntimeWithProxyFetch(init, brokers, proxyFetch, transferredPorts) {
    if (init.locale === 'en' || init.locale === 'zh') {
        process.env.MAVIS_ELECTRON_LOCALE = init.locale;
    }
    // The dominant cold-start cost: two dynamic ESM graphs plus the native
    // better-sqlite3 binding they pull in (slow disks and Windows AV scanning
    // land here). A single 'modules-loaded' ping made this whole segment a black
    // box, so each import reports its OWN completion.
    //
    // Promise.all is kept deliberately: the two graphs load concurrently and
    // sequentializing them to get ordered reporting would serialize exactly the
    // disk I/O that is slow on the machines this watchdog exists for. The price
    // is that completion order is nondeterministic, so these substages are
    // reported per-import rather than as a linear sequence, and main treats any
    // first-seen substage as forward progress (control.ts shares their rank).
    const [runtime, common] = await Promise.all([
        importEsm('@mavis/local-runtime-v2').then((module) => {
            reportBootstrapProgress('modules-runtime-v2-done');
            return module;
        }),
        importEsm('@mavis/local-runtime-v2/logging').then((module) => {
            reportBootstrapProgress('modules-common-done');
            return module;
        }),
    ]);
    // Terminal marker for the phase: keeps the ordering contract with
    // 'sqlite-ready' and stays meaningful for an old main that knows only the
    // three original stages.
    reportBootstrapProgress('modules-loaded');
    runtime.resetDefaultLocalRuntimeConfig?.();
    const runtimeMode = runtime.resolveLocalRuntimeMode();
    const runtimeLogsDir = resolveLocalRuntimeV2DirectoryContract(init.dataDir).logs;
    // 打包版的 runtime 日志只写日志文件，每行当场写进去，崩溃也不丢；写文件失败的那一行才打到终端，
    // 由 main 记下来。开发时照旧全部打到终端：和 main 一样按 NEXT_PUBLIC_BUILD_ENV 判断，
    // 开发时 main 本来就不写日志文件，只往终端打。
    const loggerOptions = {
        diskOnly: !resolveProductBuildIdentity({ buildEnv: process.env.NEXT_PUBLIC_BUILD_ENV }).isDev,
    };
    try {
        common.configureLocalRuntimeLogging({
            dir: runtimeLogsDir,
            onError: (err) => warn('runtime disk logger write failed', diskLogErrorFields(err)),
            loggerOptions,
        });
        common.configureImLogger({
            dir: runtimeLogsDir,
            onError: (err) => warn('IM disk logger write failed', diskLogErrorFields(err)),
            loggerOptions,
        });
    }
    catch {
        warn('utility disk logger configuration failed');
    }
    let authContext = (init.authContext ?? null);
    let routingContext = init.routingContext;
    let contextWindowUsageEnabled = init.contextWindowUsageEnabled !== false;
    let runawayGuardConfig = init.runawayGuardConfig ?? {};
    let accountHoldPolicy = init.accountHoldPolicy ?? {};
    let promptSuggestionPolicy = init.promptSuggestionPolicy ?? {};
    let genUiPolicy = init.genUiPolicy ?? {};
    let advisorPolicy = init.advisorPolicy ?? {};
    // No policy from main yet: Runtime's config boundary holds the missing policy of the package it
    // resolves as, so inside, public prod and `productionParity` fail closed.
    let bunnyPolicy = init.bunnyPolicy;
    let toolResultCompactionConfig = init.toolResultCompactionConfig ?? {};
    let bunnyContextConfig = init.bunnyContextConfig ?? {};
    // Main only ever sends a complete, validated policy. An older main that sends
    // none leaves the built-in policy in force — never an empty one.
    let collectionPolicy = init.collectionPolicy ?? DEFAULT_COLLECTION_POLICY;
    // The iLink WeChat SDK uses electron's `net` module, which IS available
    // in utility processes (proposal §2.7) — same dynamic-import isolation
    // and stub fallback as the in-process path.
    let wechatRuntimeSdk;
    try {
        wechatRuntimeSdk = await loadWeChatRuntimeSdk(importEsm);
    }
    catch {
        warn('WeChat iLink SDK unavailable, falling back to stub');
    }
    let activeComputerUseClient = runtime.createUnavailableComputerUseClient();
    const computerUseClient = createReconnectingComputerUseClient(brokers.computerUse, () => activeComputerUseClient);
    const computerPort = transferredPorts?.[0];
    if (computerPort && init.computerUseGeneration) {
        common.logger.info({ generation: init.computerUseGeneration, source: 'runtime-init' }, 'Computer Use channel attached during runtime init');
        activeComputerUseClient = runtime.createComputerUsePortClient({
            port: computerPort,
            generation: init.computerUseGeneration,
            logger: common.logger,
            onClose: () => brokers.computerUse.markUnavailable(),
        });
        brokers.computerUse.markReady();
    }
    const host = await runtime.createLocalRuntimeHost({
        dataDir: init.dataDir,
        onDatabaseMigration: (event) => {
            try {
                const message = {
                    type: 'runtime-database-migration',
                    event,
                };
                process.parentPort?.postMessage(message);
            }
            catch {
                // Telemetry cannot block or fail database migration.
            }
        },
        runtimeMode,
        capabilities: { electronHost: true, asr: true },
        runtimeOwnerKind: 'electron',
        appVersion: init.appVersion,
        workspaceEvalTurnCaptures: init.workspaceEvalTurnCaptures === true,
        runtimeStartupToken: init.runtimeStartupToken,
        startupExecutionPolicy: init.startupExecutionPolicy ?? 'enabled',
        computerUseClient,
        configGetter: () => ({ ...runtime.getDefaultLocalRuntimeConfig(), dataDir: init.dataDir }),
        authContextGetter: () => authContext,
        authContextInvalidator: async (rejectedAccessToken, loginEpoch) => {
            if (!rejectedAccessToken)
                return;
            try {
                const recovered = (await brokers.auth.recover(rejectedAccessToken, loginEpoch));
                // A newer login/logout notification may arrive while the reply is in transit.
                if (!loginEpoch ||
                    authContext?.loginEpoch !== loginEpoch ||
                    recovered?.loginEpoch !== loginEpoch)
                    return;
                authContext = recovered;
            }
            catch {
                warn('Desktop auth recovery broker request failed');
            }
        },
        ...(init.promptConfigKey ? { promptConfigKey: Uint8Array.from(init.promptConfigKey) } : {}),
        routingContextGetter: () => routingContext,
        skillRegistryDiagnostics: brokers.reportSkillRegistryDiagnostic,
        isContextWindowUsageEnabled: () => contextWindowUsageEnabled,
        getRunawayGuardConfig: () => runawayGuardConfig,
        getAccountHoldPolicy: () => accountHoldPolicy,
        getPromptSuggestionPolicy: () => promptSuggestionPolicy,
        getGenUiPolicy: () => genUiPolicy,
        getAdvisorPolicy: () => advisorPolicy,
        ...electronDeviceOnlineOption(),
        ...(brokers.networkProbe
            ? (() => {
                const probeClient = brokers.networkProbe;
                return {
                    probeHostReachable: (origin, signal) => probeClient.probe(origin, signal),
                };
            })()
            : {}),
        getBunnyPolicy: () => bunnyPolicy,
        getToolResultCompactionConfig: () => toolResultCompactionConfig,
        getBunnyContextConfig: () => bunnyContextConfig,
        getCollectionPolicy: () => collectionPolicy,
        createWorkspaceIndexingObservationSink: () => {
            const ownerUserId = authContext?.realUserID;
            if (!ownerUserId)
                return undefined;
            return (event) => brokers.reportWorkspaceIndexingObservation({
                type: 'runtime-workspace-indexing-observation',
                ownerUserId,
                event,
            });
        },
        // The record's account is the owner; Main drops the event unless it is still signed in.
        createMiniAppCreationObservationSink: (ownerUserId) => (event) => brokers.reportMiniAppCreationObservation({
            type: 'runtime-miniapp-creation-observation',
            ownerUserId,
            event,
        }),
        onPowerDemandChanged: brokers.reportPowerDemand,
        onAgentShellDiscoveryChanged: brokers.reportAgentShellDiscovery,
        ...(brokers.storageCleanup ? { storageCleanupHost: brokers.storageCleanup } : {}),
        ...(proxyFetch ? { fetchImpl: proxyFetch.fetch } : {}),
        ...(init.evalCapture
            ? {
                evalCapture: {
                    // 每次求值,读 `config.yaml` 的 `dataContribution.enabled`(默认开启)。
                    // 设置面板改完开关后 configUpdater 会就地 resetConfig(),同在 utility
                    // 进程的上报链路下一次求值即可看到新值,无需重启运行时。
                    enabled: () => readUtilityDataContributionEnabled(runtime),
                    endpoint: init.evalCapture.endpoint,
                    requestTimeoutMs: EVAL_REPORTER_REQUEST_TIMEOUT_MS,
                    getAccessToken: () => authContext?.accessToken,
                    getMetaInfo: (workspaceDir, onObservation) => runtime.collectEvalMetaInfo({
                        runtime: 'desktop',
                        runtimeVersion: init.appVersion,
                        workspaceDir,
                        policy: collectionPolicy,
                        ...(onObservation ? { onObservation } : {}),
                    }),
                    clio: {
                        // Separate from raw Eval capture, but shares the user-facing
                        // `dataContribution.enabled` consent switch: durable QA records
                        // are produced only while the build-level Session Clio switch is
                        // on AND the user keeps "数据用于优化体验" enabled. Re-evaluated on
                        // every call so a settings change applies without a runtime
                        // restart, and turning it off also stops queued outbox uploads.
                        enabled: () => init.evalCapture?.sessionClioEnabled === true &&
                            readUtilityDataContributionEnabled(runtime),
                        // Uploads stay off until desktop auth has actually settled, so a
                        // pending or logged-out window queues records instead of dropping
                        // them or shipping them under the wrong identity.
                        isReady: () => authContext?.authState !== 'pending' && authContext?.authState !== 'logged_out',
                    },
                    ...(proxyFetch ? { fetchImpl: proxyFetch.fetch } : {}),
                },
            }
            : {}),
        telemetry: (event) => {
            const fields = {
                runtime: event.runtime,
                sessionId: event.sessionId,
                ...(event.turnId ? { turnId: event.turnId } : {}),
                phase: event.phase,
                ...(event.message ? { reason: event.message } : {}),
            };
            if (event.phase === 'failure') {
                common.logger.error(fields, 'utility runtime turn failed');
            }
            else if (event.phase === 'disabled') {
                common.logger.warn(fields, 'utility runtime turn disabled');
            }
            else {
                common.logger.info(fields, 'utility runtime turn lifecycle');
            }
        },
        mcpLogger: {
            info: (message, fields) => common.logger.info({ ...(fields ?? {}) }, `utility MCP: ${message}`),
            warn: (message, fields) => common.logger.warn({ ...(fields ?? {}) }, `utility MCP: ${message}`),
            error: (message, fields) => common.logger.error({ ...(fields ?? {}) }, `utility MCP: ${message}`),
        },
        ...(brokers.pptPreview
            ? {
                pptPreviewRenderHost: {
                    prepare: (input, signal) => brokers.pptPreview.port.execute(input.sessionId, { ...input }, signal),
                },
            }
            : {}),
        ...(init.hostCapabilities.browser ? { browserAdapter: brokers.browser.adapter } : {}),
        ...(init.hostCapabilities.diagnostics
            ? { hostDiagnosticsProvider: brokers.diagnostics.provider }
            : {}),
        ...(init.hostCapabilities.miniAppSurface
            ? {
                miniAppSurface: {
                    ...brokers.miniAppSurface.port,
                    requestToolApproval: brokers.miniAppTool.requestApproval,
                },
            }
            : {}),
        remoteSessionHost: brokers.remoteSession.host,
        peerRuntimeHost: brokers.sshPeer.host,
        enableLiveMcp: true,
        ...(wechatRuntimeSdk ? { wechatRuntimeSdk } : {}),
    });
    // The host owns SQLite: opening the dataDir, running migrations and starting
    // background infra all completed by the time this resolves.
    reportBootstrapProgress('sqlite-ready');
    await host.apiHost.ensureBuiltinAgents();
    brokers.pptQueries.bind(host.application?.pptPreview);
    brokers.pluginAppearance.bind(host.application?.pluginAppearance);
    brokers.miniApp.bind(host.application?.miniApps, host.application?.miniAppAgent);
    brokers.miniAppTool.bind(host.application?.miniAppTools);
    // Released with this host at shutdown, so a closing runtime posts no stale change.
    const unsubscribeMiniAppPermissions = host.application?.miniApps?.subscribePermissions((change) => brokers.reportMiniAppPermissionsChanged({
        type: 'runtime-miniapp-permissions-changed',
        ...(change.pluginId !== undefined ? { pluginId: change.pluginId } : {}),
    }));
    let stopReloadWatch;
    return {
        startDevReloadWatch: () => {
            stopReloadWatch = watchDevRuntimeRevision(() => host.cliService?.tryBeginProcessDrainIfIdle().accepted === true, brokers.requestDevReload, (code) => warn('[dev-runtime] Cannot read the build revision. Retrying.', { code }));
        },
        handleRequest: (request) => host.apiHost.handleRequest(request),
        createTransportHost: runtime.createRuntimeTransportHost,
        createStreamCoordinator: runtime.createRuntimeTransportStreamCoordinator,
        collectSessionReport: async (sessionId, scope) => {
            const diagnostics = host.application?.diagnostics;
            if (scope === 'bunny') {
                if (!diagnostics?.collectBunnyFeedbackReport) {
                    throw new Error('bunny_feedback_capability_unavailable');
                }
                return (await diagnostics.collectBunnyFeedbackReport(sessionId));
            }
            if (!diagnostics?.collectSessionReport) {
                throw new Error('session_report_capability_unavailable');
            }
            return diagnostics.collectSessionReport(sessionId);
        },
        captureWorkspaceSnapshot: async (sessionId, outputDir) => ({
            ...(await host.apiHost.captureWorkspaceFeedbackSnapshot(sessionId, outputDir)),
        }),
        setAuthContext: async (next) => {
            const changed = JSON.stringify(authContext) !== JSON.stringify(next ?? null);
            authContext = (next ?? null);
            if (!changed)
                return;
            await host.notifyAuthContextChanged?.(authContext?.authState);
            if (authContext?.authState === 'pending')
                return;
            try {
                await host.apiHost.retryBuiltinGreetings();
            }
            catch {
                warn('builtin greeting retry after auth rotation failed');
            }
        },
        setRoutingContext: (next) => {
            routingContext = next;
            host.notifyRoutingContextChanged?.();
        },
        setContextWindowUsageEnabled: (enabled) => {
            contextWindowUsageEnabled = enabled;
        },
        setLocale: (locale) => {
            process.env.MAVIS_ELECTRON_LOCALE = locale;
        },
        setComputerUsePort: (port, generation) => {
            common.logger.info({ generation, source: 'runtime-computer-use-connect' }, 'Computer Use channel attached to ready runtime');
            activeComputerUseClient = runtime.createComputerUsePortClient({
                port,
                generation,
                logger: common.logger,
                onClose: () => brokers.computerUse.markUnavailable(),
            });
            brokers.computerUse.markReady();
        },
        setRunawayGuardConfig: (config) => {
            runawayGuardConfig = config;
        },
        setAccountHoldPolicy: (policy) => {
            accountHoldPolicy = policy;
        },
        setPromptSuggestionPolicy: (policy) => {
            promptSuggestionPolicy = policy;
        },
        setGenUiPolicy: (policy) => {
            genUiPolicy = policy;
        },
        setAdvisorPolicy: (policy) => {
            advisorPolicy = policy;
        },
        setBunnyPolicy: (policy) => {
            bunnyPolicy = policy;
        },
        setToolResultCompactionConfig: (config) => {
            toolResultCompactionConfig = config;
        },
        setBunnyContextConfig: (config) => {
            bunnyContextConfig = config;
        },
        setCollectionPolicy: (policy) => {
            collectionPolicy = policy;
            host.apiHost.workspaceIndexingRemoteWorker.notifyCollectionPolicyChanged();
        },
        shutdown: async () => {
            stopReloadWatch?.();
            brokers.auth.close();
            brokers.networkProbe?.close();
            brokers.browser.close();
            brokers.pptPreview?.close();
            brokers.pptQueries.close();
            brokers.pluginAppearance.close();
            brokers.diagnostics.close();
            brokers.remoteSession.close();
            brokers.sshPeer.close();
            brokers.miniApp.close();
            brokers.miniAppSurface.close();
            brokers.miniAppTool.close();
            unsubscribeMiniAppPermissions?.();
            let shutdownFailure;
            try {
                try {
                    await host.apiHost.shutdownChannelSubsystem?.();
                }
                catch {
                    warn('channel subsystem shutdown failed');
                }
                try {
                    // Local Runtime V2 owns PluginSystem through RuntimeServices; its
                    // unified apiHost.close() drains services before closing the v1 host.
                    await host.apiHost.close?.();
                }
                catch (error) {
                    shutdownFailure = error;
                    warn('runtime API host close failed');
                }
                try {
                    await host.evalReporterFactory?.flush(EVAL_REPORTER_FLUSH_TIMEOUT_MS);
                }
                catch {
                    warn('eval reporter flush failed');
                }
                try {
                    await proxyFetch?.close();
                }
                catch {
                    warn('utility proxy dispatcher close failed');
                }
            }
            finally {
                await Promise.allSettled([common.flushLocalRuntimeLogging(), common.flushImLogger()]);
                await Promise.allSettled([common.shutdownLocalRuntimeLogging(), common.shutdownImLogger()]);
            }
            if (shutdownFailure)
                throw shutdownFailure;
        },
    };
}
function reportElectronNetFetchDiagnostic(diagnostic) {
    warn('electron net.fetch response header rejected', diagnostic);
}
function warn(message, fields) {
    if (fields)
        console.warn(`[LocalRuntimeUtility] ${message}`, fields);
    else
        console.warn(`[LocalRuntimeUtility] ${message}`);
}
/** 写日志文件失败时带上的字段：错误码和系统调用，取不到的就不带；不带文件路径。 */
function diskLogErrorFields(err) {
    const { code, syscall } = err;
    const fields = {
        ...(typeof code === 'string' ? { code } : {}),
        ...(typeof syscall === 'string' ? { syscall } : {}),
    };
    return Object.keys(fields).length > 0 ? fields : undefined;
}
const parentPort = process.parentPort;
if (parentPort) {
    const storageCleanup = new UtilityStorageCleanupClient((message) => parentPort.postMessage(message));
    const auth = new UtilityAuthRecoveryBrokerClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const networkProbe = new UtilityNetworkProbeBrokerClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const pptPreview = new UtilityPptPreviewRenderClient((message) => parentPort.postMessage(message));
    const pptQueries = new UtilityPptPreviewQueryServer((message) => parentPort.postMessage(message));
    const pluginAppearance = new UtilityPluginAppearanceServer((message) => parentPort.postMessage(message));
    const browser = new UtilityBrowserBrokerClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const diagnostics = new UtilityDiagnosticsBrokerClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const miniApp = new UtilityMiniAppBrokerServer({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const miniAppSurface = new UtilityMiniAppSurfaceClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const miniAppTool = new UtilityMiniAppToolBroker({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const memoryMonitor = new UtilityRuntimeMemoryMonitor({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const computerUse = new UtilityComputerUseBrokerClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const remoteSession = new UtilityRemoteSessionBrokerClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    const sshPeer = new UtilitySshPeerBrokerClient({
        postMessage: (message) => parentPort.postMessage(message),
    });
    startLocalRuntimeUtilityServer({
        parentPort,
        prepareRuntime: async (init, ports) => {
            memoryMonitor.setOutputDirectory(resolveLocalRuntimeV2DirectoryContract(init.dataDir).diagnostics);
            const surface = await prepareRuntime(init, {
                auth,
                networkProbe,
                browser,
                storageCleanup,
                pptPreview,
                pptQueries,
                pluginAppearance,
                diagnostics,
                computerUse,
                remoteSession,
                sshPeer,
                reportSkillRegistryDiagnostic: (event) => {
                    try {
                        const message = {
                            type: 'runtime-skill-registry-diagnostic',
                            event,
                        };
                        parentPort.postMessage(message);
                    }
                    catch {
                        // Diagnostics must never affect Skill registry behavior.
                    }
                },
                miniApp,
                miniAppSurface,
                miniAppTool,
                reportWorkspaceIndexingObservation: (message) => {
                    try {
                        parentPort.postMessage(message);
                    }
                    catch {
                        // Product observation must not affect capture or search.
                    }
                },
                reportMiniAppCreationObservation: (message) => {
                    try {
                        parentPort.postMessage(message);
                    }
                    catch {
                        // Product observation must not affect creation records.
                    }
                },
                reportMiniAppPermissionsChanged: (message) => {
                    try {
                        parentPort.postMessage(message);
                    }
                    catch {
                        // A lost notice only delays the Host's next read of the list.
                    }
                },
                requestDevReload: () => parentPort.postMessage({ type: 'runtime-dev-reload-ready' }),
                reportPowerDemand: (active) => {
                    try {
                        const message = { type: 'runtime-power-demand', active };
                        parentPort.postMessage(message);
                    }
                    catch {
                        // Power policy must not affect Turn or Scheduler behavior.
                    }
                },
                reportAgentShellDiscovery: (active) => {
                    try {
                        const message = {
                            type: 'runtime-agent-shell-discovery',
                            active,
                        };
                        parentPort.postMessage(message);
                    }
                    catch {
                        // Diagnostics for a later recovery must not affect shell discovery.
                    }
                },
            }, ports);
            return {
                ...surface,
                shutdown: async () => {
                    // Main stops accepting cleanup requests before asking this Runtime to drain.
                    storageCleanup.close();
                    memoryMonitor.dispose();
                    await surface.shutdown();
                },
            };
        },
        onSshPeerPortConnect: (message, port) => sshPeer.handleConnectPort(message, port),
        handleMainMessage: (message) => storageCleanup.handleMessage(message) ||
            auth.handleMessage(message) ||
            networkProbe.handleMessage(message) ||
            pptPreview.handleMessage(message) ||
            pptQueries.handleMessage(message) ||
            pluginAppearance.handleMessage(message) ||
            browser.handleMessage(message) ||
            diagnostics.handleMessage(message) ||
            computerUse.handleMessage(message) ||
            remoteSession.handleMessage(message) ||
            sshPeer.handleMessage(message) ||
            miniApp.handleMessage(message) ||
            miniAppSurface.handleMessage(message) ||
            miniAppTool.handleMessage(message) ||
            memoryMonitor.handleMessage(message) ||
            handleNetworkServiceGone(message),
        exit: (code) => process.exit(code),
        sampleHealth: () => {
            const memory = process.memoryUsage();
            let cpu = { user: 0, system: 0 };
            try {
                cpu = process.cpuUsage();
            }
            catch {
                // Optional diagnostics must not suppress the existing health heartbeat.
            }
            return {
                timestampMs: Date.now(),
                heapUsedBytes: memory.heapUsed,
                heapTotalBytes: memory.heapTotal,
                heapSizeLimitBytes: getHeapStatistics().heap_size_limit,
                rssBytes: memory.rss,
                externalBytes: memory.external,
                arrayBuffersBytes: memory.arrayBuffers,
                cpuUserMicros: cpu.user,
                cpuSystemMicros: cpu.system,
            };
        },
        flushLogs: async () => {
            // The dynamic import is cached after the first call; before the
            // runtime ever loaded the module, both flush functions are safe
            // no-ops (disk transports not configured yet).
            const common = await importEsm('@mavis/local-runtime-v2/logging');
            await Promise.allSettled([common.flushLocalRuntimeLogging(), common.flushImLogger()]);
        },
        log: (message, fields) => {
            if (fields)
                console.warn(`[LocalRuntimeUtility] ${message}`, fields);
            else
                console.warn(`[LocalRuntimeUtility] ${message}`);
        },
    });
}
