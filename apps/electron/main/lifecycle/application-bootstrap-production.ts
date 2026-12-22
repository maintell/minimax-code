import { CAPTURE_SHUTDOWN_TIMEOUT_MS } from "../modules/screenshot/capture-contract";
import { disposePptPreviewRenderHost } from "../modules/document-preview/generation-preview/render-host";
import { mkdirSync, writeFileSync, renameSync, readFileSync, unlinkSync } from "node:fs";
import { readdir, lstat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { screen, powerMonitor, net, app, crashReporter, ipcMain, BrowserWindow, session } from "electron";
import { autoUpdater } from "electron-updater";
import { buildEnv, LOCALE, isDev, isTest, isStaging, isInternalBuild, isInsideBuild } from "../config";
import { isPackagedLaunchSmokeEnabled, getPackagedLaunchSmokeStatusFile } from "../config/packaged-launch-smoke";
import { DOMAIN_URL, IPC_CHANNELS } from "../config/constants";
import { setupAllIPC, initDesktopSettings, cleanupDesktopSettings, startHotUpdateAutoCheck, stopHotUpdateAutoCheck } from "../ipc";
import { cleanupPPTPreviewCache } from "../ipc/pptPreview.ipc";
import { abortRendererProxyStreams, handleCloudProtocolJsonRequest } from "../ipc/proxy.ipc";
import { resetMacWindowButtonVisibility } from "../windows/window-button-visibility";
import { flushBrowserTelemetryOnQuit } from "../modules/browser/browser-telemetry-runtime";
import { getTokens, clearTokens, getDesktopConfig, replaceSharedUserInfo } from "../ipc/storage.ipc";
import { createDesktopAccountIdentitySource } from "../modules/auth/account-identity";
import { notifyConfigIssuesWithRetry } from "../modules/config-issues";
import { flushDockFileQueue, setupDockFileOpenHandler } from "../modules/dock";
import { setupDeepLink } from "../modules/deeplink";
import { clearGpuSentinel } from "../modules/gpu-guard";
import { getGenUiCrashContext, isGenUiExportCaptureWindow } from "../modules/gen-ui-sandbox";
import { handleLocalRuntimeRequest, getLocalRuntimeFailReason, configureLocalRuntimeAuthRecovery, stopLocalRuntime, prepareLocalRuntime } from "../modules/local-runtime";
import { recoverSharedRuntimeProjection, refreshSharedRuntimeProjection, watchSharedRuntimeProjection } from "../modules/auth/runtime-projection";
import { scheduleComputerUseDaemonReclaim } from "../modules/local-runtime/computer-use";
import { resolveLocalRuntimeDataDir } from "../modules/local-runtime/data-dir";
import { resolveRuntimeTransportMode } from "../modules/local-runtime/utility/transport-mode";
import { createDesktopAuthSession } from "../modules/auth";
import { recordAuthRefreshPowerEvent } from "../modules/auth/refresh-environment";
import { createMainOwnedWorkspaceAuthority } from "../modules/document-preview/workspace-authority";
import { createMainOwnedAssetAuthority } from "../modules/document-preview/asset-authority";
import { createRuntimeFetchDevToolsInitializer } from "../modules/runtime-fetch-devtools";
import { initializeMcodeToolsIntegration, disposeMcodeToolsIntegration } from "../modules/mcode-tools";
import { getActiveComputeConnectorWorkCount } from "../modules/compute-connector/ipc";
import { disconnectRemoteControlBridgeBeforeQuit } from "../modules/remote-control-bridge/ipc";
import { markElectronObservabilityExpectedRendererExit, enqueueElectronObservabilityEvent, getElectronObservabilityAppInstanceId, setElectronObservabilityShuttingDown, clearElectronObservabilityExpectedRendererExit, setupElectronObservabilityOutbox, installElectronObservabilityProbes } from "../modules/observability/outbox";
import { closeDesktopMetrics } from "../modules/observability/desktop-metrics";
import { recordElectronStartupMainMilestone } from "../modules/observability/startup-performance";
import { stopMainMemoryLogging, startMainMemoryLogging } from "../modules/observability/main-memory-logger";
import { stopPowerSaveBlocker } from "../modules/power";
import { registerProtocolScheme, setupDocumentPreviewProtocolHandler, setupProtocolHandler } from "../modules/protocol";
import { disposeCaptureSession } from "../modules/screenshot/capture-session";
import { getTerminalManager } from "../modules/terminal";
import { resolveNormalUpdatePlan, resolveExplicitInstallPlan } from "../ipc/updater.ipc";
import { bringToFront } from "../utils";
import { showRendererIncidentDialog } from "../utils/renderer-incident-dialog";
import * as logger_1 from "../utils/logger";
import { windowManager } from "../windows";
import { configureInitialAuthResolver, resolveSharedOAuthAuthState } from "../windows/initial-auth";
import { setPrimaryRendererIncidentHandler } from "../windows/archonChatWindow";
import { closeAllSessionWindows, setSessionRendererIncidentHandler } from "../windows/sessionWindows";
import { requestRendererRelaunch, createActivateHandlerRegistrar, bootstrapApplication } from "./application-bootstrap";
import { CrashEvidence } from "./crash-evidence";
import { FORCED_RELOAD_PROCESS_EXIT_GRACE_MS, RendererIncidentController } from "./renderer-incident-controller";
import { createElectronTerminalActionAdapters } from "./quit-coordinator";
import { createElectronLifecycleTelemetry } from "./telemetry";
import { createPowerResumeHealthCoordinator } from "./resume-health-check";
import { invalidateWorkspaceGitSnapshotsAfterResume } from "./workspace-git-resume";
import { reconcileQuotaAutoResumePlansAfterResume } from "./quota-auto-resume-wake";
import { confirmQuitWithRunningTasks } from "./quit-confirmation";
function logLifecycleError(message, error) {
    logger_1.default.error(error === undefined ? message : `${message}: ${String(error)}`);
}
function logLifecycleWarning(message, error) {
    logger_1.default.warn(error === undefined ? message : `${message}: ${String(error)}`);
}
function logPowerBreadcrumb(message) {
    try {
        logger_1.default.info(message);
    }
    catch {
        // Diagnostic breadcrumbs must not disrupt Electron power event delivery.
    }
}
function logDisplayInformation() {
    try {
        const primaryDisplay = screen.getPrimaryDisplay();
        const { width, height } = primaryDisplay.size;
        const allDisplays = screen.getAllDisplays();
        logger_1.default.info(`[Electron] Display: ${width}x${height} @${primaryDisplay.scaleFactor}x` +
            (allDisplays.length > 1 ? ` (${allDisplays.length} displays)` : ''));
    }
    catch (error) {
        logger_1.default.warn(`[Electron] Failed to get display info: ${String(error)}`);
    }
}
function createPowerResumeRecovery(controller, observeResumeHealth) {
    return () => {
        const resumeHealth = createPowerResumeHealthCoordinator({
            getWindow: () => windowManager.getWindow(),
            getSystemIdleState: () => powerMonitor.getSystemIdleState(60),
            onHealthy: () => logger_1.default.info('[Power] Renderer responded after resume'),
            onFailure: (window, message) => {
                logger_1.default.warn(message);
                const isArchonWindow = windowManager.getWindowByType('archon') === window;
                if (isArchonWindow) {
                    void controller.reportResumeFailure(window);
                }
                else if (isWindowAlive(window)) {
                    window.webContents.reload();
                }
            },
            observe: observeResumeHealth,
            now: () => Date.now(),
            setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
            clearTimeout: (timer) => clearTimeout(timer),
        });
        powerMonitor.on('lock-screen', () => {
            recordAuthRefreshPowerEvent('lock-screen');
            logPowerBreadcrumb('[Power] Screen locked');
            resumeHealth.onLockScreen();
        });
        powerMonitor.on('unlock-screen', () => {
            recordAuthRefreshPowerEvent('unlock-screen');
            logPowerBreadcrumb('[Power] Screen unlocked');
            resumeHealth.onUnlockScreen();
        });
        powerMonitor.on('suspend', () => {
            recordAuthRefreshPowerEvent('suspend');
            logPowerBreadcrumb('[Power] System suspended');
            resumeHealth.onSuspend();
        });
        powerMonitor.on('resume', () => {
            recordAuthRefreshPowerEvent('resume');
            logger_1.default.info('[Power] System resumed from sleep');
            void invalidateWorkspaceGitSnapshotsAfterResume(handleLocalRuntimeRequest).catch((error) => {
                logLifecycleWarning('[Power] Failed to invalidate Workspace Git snapshots', error);
            });
            // A suspended process does not advance its timers, so the Runtime
            // recomputes every stored Token Plan auto-resume plan against the clock.
            void reconcileQuotaAutoResumePlansAfterResume(handleLocalRuntimeRequest).catch((error) => {
                logLifecycleWarning('[Power] Failed to reconcile Token Plan auto-resume plans', error);
            });
            resumeHealth.onResume();
        });
    };
}
function isWindowAlive(window) {
    const browserWindow = window;
    return !browserWindow.isDestroyed() && !browserWindow.webContents.isDestroyed();
}
function forceCrashRenderer(window) {
    const browserWindow = window;
    if (!isWindowAlive(window))
        return;
    markElectronObservabilityExpectedRendererExit(window.id, Date.now() + FORCED_RELOAD_PROCESS_EXIT_GRACE_MS);
    browserWindow.webContents.forcefullyCrashRenderer();
}
function writeInternalSmokeStatus(statusFile, payload) {
    mkdirSync(dirname(statusFile), { recursive: true, mode: 0o700 });
    const tempPath = `${statusFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tempPath, statusFile);
}
async function recordInternalSmokeRuntimeStatus(statusFile, ready) {
    if (!ready) {
        writeInternalSmokeStatus(statusFile, {
            ok: false,
            error: `prepareLocalRuntime failed: ${JSON.stringify(getLocalRuntimeFailReason() ?? null)}`,
        });
        return;
    }
    try {
        const response = await handleLocalRuntimeRequest(new Request('http://127.0.0.1/mavis/health'));
        const body = await response.json().catch(() => null);
        writeInternalSmokeStatus(statusFile, {
            ok: response.ok,
            status: response.status,
            body,
            ...(response.ok ? {} : { error: `/mavis/health returned HTTP ${response.status}` }),
        });
    }
    catch (error) {
        writeInternalSmokeStatus(statusFile, {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        });
    }
}
function normalizeDesktopAuthBuildEnv(value) {
    if (value === 'test' || value === 'staging' || value === 'prod')
        return value;
    return 'dev';
}
function createProductionComposition(options = {}) {
    const sharedAuthSession = createDesktopAuthSession({
        dataDir: resolveLocalRuntimeDataDir(),
        buildEnv: normalizeDesktopAuthBuildEnv(buildEnv),
        region: LOCALE === 'zh' ? 'cn' : 'en',
        endpointEnvironment: process.env,
        legacySource: {
            readAccessToken: () => getTokens().accessToken,
            clearAccessToken: clearTokens,
        },
        identitySource: createDesktopAccountIdentitySource({
            origin: DOMAIN_URL,
            language: LOCALE === 'zh' ? 'zh' : 'en',
            fetchImpl: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
            routingHeaders: () => {
                const lane = isDev || isTest || isStaging ? getDesktopConfig().swimLaneName?.trim() : undefined;
                return lane ? { lane, bedrock_lane: lane, 'bedrock-lane': lane } : {};
            },
            apply: (identity) => replaceSharedUserInfo({
                userID: identity.userID,
                realUserID: identity.realUserID,
                userMail: identity.userEmail,
                userName: identity.userName,
                subUserName: identity.subUserName,
            }),
        }),
    });
    configureInitialAuthResolver(() => resolveSharedOAuthAuthState(sharedAuthSession));
    configureLocalRuntimeAuthRecovery((rejectedAccessToken, loginEpoch) => recoverSharedRuntimeProjection(sharedAuthSession, rejectedAccessToken, loginEpoch));
    const runtimeTransportMode = resolveRuntimeTransportMode({
        argv: process.argv,
        env: process.env,
        buildEnv: buildEnv,
        isInternalBuild: isInternalBuild,
        isInsideBuild: isInsideBuild,
        warn: (message) => logger_1.default.warn(message),
    });
    const documentPreviewLogger = (0, logger_1.getCategoryLogger)('document-preview');
    const documentPreviewWorkspaceAuthority = createMainOwnedWorkspaceAuthority();
    const documentPreviewAssetAuthority = createMainOwnedAssetAuthority({
        logger: documentPreviewLogger,
    });
    const terminalActions = createElectronTerminalActionAdapters({ app: app, autoUpdater: autoUpdater });
    const lifecycleTelemetry = createElectronLifecycleTelemetry({
        enqueue: enqueueElectronObservabilityEvent,
    }, { info: (fields, message) => logger_1.default.info({ msg: message, ...fields }) });
    const crashEvidence = new CrashEvidence({
        crashReporter: crashReporter,
        isAppReady: () => app.isReady(),
        getCrashDumpsDirectory: () => app.getPath('crashDumps'),
        getSessionMarkerFilePath: () => join(app.getPath('userData'), 'crash-evidence-session.json'),
        appInstanceId: getElectronObservabilityAppInstanceId(),
        appVersion: app.getVersion(),
        now: () => Date.now(),
        enqueue: enqueueElectronObservabilityEvent,
        fileSystem: {
            readDirectory: (directoryPath) => readdir(directoryPath, { withFileTypes: true }),
            lstat: lstat,
            unlink: unlink,
            readTextFileSync: (filePath) => readFileSync(filePath, 'utf8'),
            writeTextFileSync: (filePath, contents) => writeFileSync(filePath, contents, 'utf8'),
            deleteFileSync: unlinkSync,
        },
        logger: {
            info: (data) => logger_1.default.info(data),
            warn: (data) => logger_1.default.warn(data),
        },
    });
    return {
        app: {
            on: ((eventName, listener) => app.on(eventName, listener)),
            whenReady: () => app.whenReady(),
        },
        ipcMain: {
            on: (channel, listener) => ipcMain.on(channel, (event, ...args) => listener(event, ...args)),
        },
        kernelDependencies: {
            logger: {
                error: logLifecycleError,
                warn: logLifecycleWarning,
            },
            now: () => Date.now(),
            setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
            clearTimeout: (timer) => clearTimeout(timer),
        },
        quitDependencies: {
            app: terminalActions.app,
            window: {
                hasLivePrimary: () => {
                    const window = windowManager.getWindowByType('archon');
                    return !!window && !window.isDestroyed();
                },
                setAppQuitting: (value) => {
                    setElectronObservabilityShuttingDown(value);
                    // The session marker must go before any teardown: death after this
                    // point is shutdown noise, not an unclean session.
                    if (value)
                        crashEvidence.recordQuitStarted();
                    windowManager.setAppQuitting(value);
                },
                setForceQuit: (value) => windowManager.setForceQuit(value),
                closePrimary: () => {
                    // Session windows close first so none outlives the primary window
                    // (Session window drafts are in memory only and are not saved).
                    closeAllSessionWindows();
                    const window = windowManager.getWindowByType('archon');
                    if (window && !window.isDestroyed())
                        window.close();
                },
                destroyAll: () => {
                    for (const window of BrowserWindow.getAllWindows()) {
                        try {
                            if (!window.isDestroyed())
                                window.destroy();
                        }
                        catch (error) {
                            logLifecycleError('Failed to destroy a window during update shutdown', error);
                        }
                    }
                },
            },
            prepareWindowClose: { run: disposeCaptureSession, timeoutMs: CAPTURE_SHUTDOWN_TIMEOUT_MS },
            beforeQuit: () => {
                stopMainMemoryLogging();
                clearGpuSentinel();
            },
            confirmNormalQuit: () => confirmQuitWithRunningTasks(windowManager.getWindowByType('archon'), {
                getActiveConnectorWorkCount: getActiveComputeConnectorWorkCount,
            }),
            focusNormalQuitConfirmation: () => {
                const window = windowManager.getWindowByType('archon');
                if (!window || window.isDestroyed())
                    return;
                if (window.isMinimized())
                    window.restore();
                window.show();
                window.focus();
            },
            updater: {
                resolveNormalPlan: resolveNormalUpdatePlan,
                resolveExplicitInstallPlan: resolveExplicitInstallPlan,
                quitAndInstall: terminalActions.updater.quitAndInstall,
            },
            logger: {
                info: (fields, message) => logger_1.default.info({ msg: message, ...fields }),
                error: logLifecycleError,
                warn: logLifecycleWarning,
            },
            timers: {
                setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
                clearTimeout: (timer) => clearTimeout(timer),
            },
            flushLogs: logger_1.flushLogs,
            now: () => Date.now(),
            appInstanceId: getElectronObservabilityAppInstanceId(),
            observeShutdown: lifecycleTelemetry.observeShutdown,
            observeInstallerHandoff: lifecycleTelemetry.observeInstallerHandoff,
        },
        createLifecycleDependencies: ({ quitCoordinator }) => {
            const packagedLaunchSmoke = isPackagedLaunchSmokeEnabled();
            const smokeStatusFile = getPackagedLaunchSmokeStatusFile();
            const incidentController = new RendererIncidentController({
                now: () => Date.now(),
                isShuttingDown: () => windowManager.isAppQuitting(),
                isWindowAlive,
                releaseRendererResources: (window) => {
                    const browserWindow = window;
                    abortRendererProxyStreams(browserWindow.webContents);
                    resetMacWindowButtonVisibility(browserWindow);
                },
                observeIncident: (incident) => {
                    logger_1.default.error({
                        msg: '[RendererIncidentController] Primary renderer incident',
                        ...incident,
                    });
                },
                observeIncidentHandling: lifecycleTelemetry.observeRendererIncident,
                observeRecoveryResult: lifecycleTelemetry.observeRecoveryResult,
                reload: (window) => {
                    const browserWindow = window;
                    if (isWindowAlive(window))
                        browserWindow.webContents.reload();
                },
                forceCrash: forceCrashRenderer,
                clearExpectedExit: (window) => clearElectronObservabilityExpectedRendererExit(window.id),
                showDialog: (request) => showRendererIncidentDialog({
                    parentWindow: request.window,
                    detail: [
                        `kind=${request.incident.kind}`,
                        `reason=${request.incident.reason}`,
                        request.incident.exitCode === undefined
                            ? undefined
                            : `exitCode=${request.incident.exitCode}`,
                    ]
                        .filter(Boolean)
                        .join('\n'),
                    onReload: request.onReload,
                    onRestart: request.onRestart,
                    findLatestCrashDump: () => crashEvidence.findLatestCrashDumpForIncident(request.incident.occurredAtMs),
                }),
                requestRelaunch: () => requestRendererRelaunch(quitCoordinator, 'renderer-incident-recovery'),
                logger: {
                    error: logLifecycleError,
                },
            });
            const registerActivateHandler = createActivateHandlerRegistrar(app, () => {
                if (BrowserWindow.getAllWindows().length === 0) {
                    void windowManager.createInitialWindow().then(() => flushDockFileQueue());
                }
                else {
                    bringToFront();
                    flushDockFileQueue();
                }
            });
            const isAutoUpdateCheckDisabled = () => Boolean(isInternalBuild) && (getDesktopConfig?.())?.disableAutoUpdateCheck === true;
            return {
                isDev: isDev,
                isTest: isTest,
                isStaging: isStaging,
                isInternalBuild: isInternalBuild,
                warmupLocalRuntimeWhenSignedOut: packagedLaunchSmoke,
                disableHotUpdateAutoCheck: packagedLaunchSmoke,
                runtimeTransportMode,
                registerProtocolScheme: registerProtocolScheme,
                setupDeepLink: options.singleInstanceLockAlreadyAcquired
                    ? () => setupDeepLink(true)
                    : setupDeepLink,
                setupDockFileOpenHandler: () => setupDockFileOpenHandler(() => windowManager.getWindowByType('archon')),
                setupObservabilityOutbox: setupElectronObservabilityOutbox,
                installObservabilityProbes: () => installElectronObservabilityProbes({
                    onSystemSessionEnd: (evidence) => crashEvidence.recordSystemSessionEnd(evidence),
                    getGenUiCrashContext: getGenUiCrashContext,
                    isGenUiExportCaptureWindow: isGenUiExportCaptureWindow,
                }),
                setupNativeCrashEvidence: () => crashEvidence.startCrashEvidence(),
                stopPowerSaveBlocker: stopPowerSaveBlocker,
                setupPowerResumeRecovery: createPowerResumeRecovery(incidentController, (observation) => lifecycleTelemetry.observeResumeHealth(observation)),
                setupRendererIncidentRecovery: () => {
                    setPrimaryRendererIncidentHandler((window) => incidentController.attach(window));
                    setSessionRendererIncidentHandler((window) => incidentController.attach(window));
                    const existingWindow = windowManager.getWindowByType('archon');
                    if (existingWindow)
                        incidentController.attach(existingWindow);
                },
                cleanupOldLogs: logger_1.cleanupOldLogs,
                setupDocumentPreviewProtocolHandler: setupDocumentPreviewProtocolHandler,
                disposeDocumentPreview: disposePptPreviewRenderHost,
                setupProtocolHandler: () => setupProtocolHandler({
                    ...(runtimeTransportMode === 'protocol'
                        ? { cloudJsonFetch: handleCloudProtocolJsonRequest }
                        : {}),
                }),
                setupAllIPC: () => setupAllIPC({
                    requestQuit: (intent) => quitCoordinator.requestQuit(intent),
                    isAutoUpdateCheckDisabled,
                    runtimeTransportMode,
                    appVersion: app.getVersion(),
                    resolveTrustedWorkspace: documentPreviewWorkspaceAuthority.resolveTrustedWorkspace,
                    resolveTrustedWorkspaceCapability: documentPreviewWorkspaceAuthority.resolveTrustedWorkspaceCapability,
                    onDocumentPreviewSenderDestroyed: documentPreviewWorkspaceAuthority.releaseSender,
                    resolveTrustedAsset: documentPreviewAssetAuthority.resolve,
                    releaseTrustedAssetSender: documentPreviewAssetAuthority.releaseSender,
                    documentPreviewLogger,
                    sharedAuthSession,
                }),
                recordStartupMainMilestone: recordElectronStartupMainMilestone,
                disconnectRemoteControlBridgeBeforeQuit: disconnectRemoteControlBridgeBeforeQuit,
                cleanupPPTPreviewCache: cleanupPPTPreviewCache,
                flushBrowserTelemetryBeforeQuit: flushBrowserTelemetryOnQuit,
                stopLocalRuntime: async () => {
                    // App shutdown owns a global cutoff and may proceed while the old
                    // Utility remains quarantined. Data-dir relocation consumes the
                    // structured stop result directly and has stricter semantics.
                    try {
                        await stopLocalRuntime({ forceKillComputerUseOnTimeout: true });
                    }
                    finally {
                        // Send the last supervisor and UI points once the runtime has stopped.
                        await closeDesktopMetrics();
                    }
                },
                flushMainProcessLogs: logger_1.flushLogs,
                initializeMcodeToolsIntegration: () => initializeMcodeToolsIntegration({ sharedAuthSession }),
                disposeMcodeToolsIntegration: disposeMcodeToolsIntegration,
                syncStoredLocalRuntimeAuthContext: () => refreshSharedRuntimeProjection(sharedAuthSession, {
                    allowAnonymous: true,
                }).then((lease) => Boolean(lease)),
                onAuthBootstrapFailed: (error) => logger_1.default.warn('[Auth] Startup auth projection unavailable; continuing to the window', error),
                watchSharedRuntimeAuthProjection: () => watchSharedRuntimeProjection(sharedAuthSession),
                prepareLocalRuntime: prepareLocalRuntime,
                onLocalRuntimeWarmupFailed: () => logger_1.default.warn('[LocalRuntime] Warmup after logged-in startup failed'),
                onLocalRuntimeWarmupSettled: smokeStatusFile
                    ? (ready) => {
                        void recordInternalSmokeRuntimeStatus(smokeStatusFile, ready);
                    }
                    : undefined,
                disposeScreenshots: disposeCaptureSession,
                initRuntimeFetchDevTools: createRuntimeFetchDevToolsInitializer(session, {
                    warn: logLifecycleWarning,
                }),
                createInitialWindow: async () => {
                    await windowManager.createInitialWindow();
                    scheduleComputerUseDaemonReclaim();
                },
                flushDockFileQueue: () => {
                    flushDockFileQueue();
                },
                notifyConfigIssues: () => notifyConfigIssuesWithRetry(),
                onConfigIssuesNoticeFailed: (error) => logger_1.default.warn('[ConfigIssues] Notice failed', error),
                registerActivateHandler,
                initDesktopSettings: () => initDesktopSettings({ requestQuit: (intent) => quitCoordinator.requestQuit(intent) }),
                cleanupDesktopSettings: cleanupDesktopSettings,
                startHotUpdateAutoCheck: () => startHotUpdateAutoCheck({
                    isAutoUpdateCheckDisabled,
                }),
                stopHotUpdateAutoCheck: stopHotUpdateAutoCheck,
                disposeTerminalSessions: () => getTerminalManager().disposeAll(),
            };
        },
        onReady: () => {
            recordElectronStartupMainMilestone('app_ready');
            // Heap/RSS breadcrumb for the whole session; stopped on before-quit.
            startMainMemoryLogging();
            logDisplayInformation();
            app.once('browser-window-created', (_event, window) => {
                window.once('ready-to-show', () => clearGpuSentinel());
            });
        },
        onBringToFront: () => {
            logger_1.default.info('[App] bring-to-front: renderer requested');
            bringToFront({ createIfNotExists: false });
        },
        observeStartup: lifecycleTelemetry.observeStartup,
    };
}
export function bootstrapElectronApplication(options = {}) {
    return bootstrapApplication(createProductionComposition(options), {
        confirmQuitChannel: IPC_CHANNELS.APP_CONFIRM_QUIT,
        bringToFrontChannel: IPC_CHANNELS.APP_BRING_TO_FRONT,
    });
}
