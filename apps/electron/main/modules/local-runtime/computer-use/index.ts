import { CuaDesktopOverlay } from "./cua-overlay";
import { parseCuaOverlayTarget } from "./cua-overlay-target";
import { CuaWindowHandoff } from "./cua-window-handoff";
import { setCuaShadowBridge, clearCuaPreviewTargets, endCuaShadowCards, releaseCuaPreviewTarget, updateCuaShadowState, publishCuaPreviewTarget, publishCuaPreviewFrame } from "./cua-preview";
import { randomUUID } from "node:crypto";
/**
 * Main-process facade for the isolated CUA utility process.
 *
 * This module owns only Computer Use concerns: the CUA child lifecycle,
 * control/runtime MessagePorts and the lease release signal.
 * The ordinary local-runtime utility remains responsible for its own process
 * and receives a narrow channel callback from this facade.
 */
import path from "node:path";
import { createCuaOutputBuffer } from "./cua-output-buffer";
import { isDev } from "../../../config";
import { getCategoryLogger } from "../../../utils/logger";
const logger = getCategoryLogger('main', 'computer-use');
import { setComputerUseActive } from "../../power";
import { onComputerUseForegroundOverlayChanged, setComputerUseForegroundOverlayEnabled, isComputerUseForegroundOverlayEnabled } from "../../desktop-computer-use-overlay";
import { readCuaDisplays } from "./cua-displays";
import { CUA_LANGUAGE_ENV, cuaUtilityReadyTimeoutMs, resolveShadowDesktopSize } from "./shadow-desktop-policy";
import { restoreShadowDesktopRegistry, announceShadowDesktopSetup } from "./shadow-desktop-setup";
let cuaStartPromise = null;
let cuaRuntimePort = null;
let cuaControlPort = null;
let cuaChild = null;
let cuaGeneration = 0;
let cuaActiveRequestCount = 0;
let shadowTelemetrySink;
const CUA_SHADOW_REQUEST_TIMEOUT_MS = 5000;
const shadowRequests = new Map();
function settleShadowRequests(generation) {
    for (const [id, pending] of shadowRequests) {
        if (generation !== undefined && pending.generation !== generation)
            continue;
        clearTimeout(pending.timer);
        shadowRequests.delete(id);
        pending.reject(new Error('computer_utility_unavailable'));
    }
}
/**
 * Shadow desktop frames and user handoff, answered by the CUA utility's shared client. The
 * session travels along: the utility checks it against the desktop's owner when it runs.
 */
function requestCuaShadow(action, sessionId, maxEdge) {
    const port = cuaControlPort;
    const generation = cuaGeneration;
    if (!port || !cuaChild)
        return Promise.resolve(null);
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            shadowRequests.delete(requestId);
            reject(new Error('computer_shadow_request_timeout'));
        }, CUA_SHADOW_REQUEST_TIMEOUT_MS);
        shadowRequests.set(requestId, { generation, resolve, reject, timer });
        try {
            port.postMessage({
                type: 'cua-shadow-request',
                generation,
                requestId,
                action,
                ...(sessionId === undefined ? {} : { sessionId }),
                ...(maxEdge === undefined ? {} : { maxEdge }),
            });
        }
        catch (error) {
            clearTimeout(timer);
            shadowRequests.delete(requestId);
            reject(error instanceof Error ? error : new Error(String(error)));
        }
    });
}
if (process.platform === 'win32')
    setCuaShadowBridge({
        frame: (sessionId, maxEdge) => requestCuaShadow('frame', sessionId, maxEdge),
        takeover: (sessionId) => requestCuaShadow('takeover', sessionId),
        release: (sessionId) => requestCuaShadow('release', sessionId),
        rearm: () => requestCuaShadow('rearm'),
        hold: (sessionId) => requestCuaShadow('hold', sessionId),
        fallbackReason: () => requestCuaShadow('fallback-reason'),
    });
const windowHandoff = new CuaWindowHandoff(async () => {
    const { getMainWindow } = await import('../../../windows/mainWindow');
    return getMainWindow();
}, undefined, (error) => logger.warn('computer_use_window_handoff_failed', { errorMessage: String(error) }));
const desktopOverlay = new CuaDesktopOverlay((turn) => windowHandoff.stop(turn, async () => {
    const { sessionId, turnId } = turn;
    const { handleLocalRuntimeRequest } = await import('..');
    const response = await handleLocalRuntimeRequest(new Request(`http://127.0.0.1/minimax-desktop/api/v1/session/${encodeURIComponent(sessionId)}/abort`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...(turnId ? { turn_id: turnId } : {}), reason: 'user_stop' }),
        signal: AbortSignal.timeout(10000),
    }));
    if (!response.ok || (await response.json()).success !== true)
        throw new Error('computer_conversation_abort_failed');
}));
onComputerUseForegroundOverlayChanged((enabled) => {
    if (!enabled) {
        windowHandoff.clear();
        desktopOverlay.clear();
    }
});
const drainingCuaChildren = new Set();
let forceKilledCuaChildren = new WeakSet();
export function resetComputerUseRuntimeForTests() {
    clearCuaUtilityState();
    drainingCuaChildren.clear();
    forceKilledCuaChildren = new WeakSet();
    cuaStartPromise = null;
    cuaGeneration = 0;
    shadowTelemetrySink = undefined;
    setComputerUseForegroundOverlayEnabled(true);
}
export function releaseComputerUseLease(sessionId) {
    cuaChild?.postMessage({ type: 'cua-release', ...(sessionId ? { sessionId } : {}) });
}
/**
 * Returns a one-shot channel for local-runtime-v2. The runtime port is
 * consumed by the handoff; when local-runtime is already ready, a fresh pair
 * is created over the persistent CUA control port.
 */
export function takeComputerUseChannel() {
    const port = cuaRuntimePort ??
        (cuaControlPort ? createCuaRuntimeChannel(cuaControlPort, cuaGeneration) : null);
    cuaRuntimePort = null;
    return port ? { port, transfer: port, generation: cuaGeneration } : undefined;
}
export function attachPendingComputerUseChannel(host) {
    const channel = cuaRuntimePort;
    if (!channel)
        return true;
    if (!host.canAcceptRuntimeChannel())
        return true;
    logger.info(`[CuaUtility] handing off runtime channel generation=${cuaGeneration}`);
    cuaRuntimePort = null;
    if (!host.connectRuntimeChannel({ transfer: channel, generation: cuaGeneration })) {
        channel.close();
        // A failed hand-off must invalidate the live child/control markers as
        // well; otherwise subsequent activations would use an unavailable client.
        clearCuaUtilityState();
        return false;
    }
    logger.info(`[CuaUtility] runtime channel handed off generation=${cuaGeneration}`);
    return true;
}
/** Lazily starts the sibling CUA utility after an explicit Computer Use opt-in. */
export async function ensureComputerUseUtilityStarted(host) {
    if (host.onShadowTelemetry)
        shadowTelemetrySink = host.onShadowTelemetry;
    try {
        await ensureCuaUtilityStarted(host.isEnglishLocale?.() ?? true);
        if (cuaRuntimePort &&
            host.canAcceptRuntimeChannel() &&
            !attachPendingComputerUseChannel(host)) {
            return false;
        }
        return true;
    }
    catch (error) {
        logger.warn(`[CuaUtility] startup unavailable; continuing without Computer Use: ${error instanceof Error ? error.message : String(error)}`);
        clearCuaUtilityState();
        return false;
    }
}
/** Upper bound for a quit/stop to let the bridge release its desktop lock. */
const CUA_SHUTDOWN_WAIT_MS = 5000;
/** Bounded wait after force-killing a stuck CUA utility so app.asar handles release before NSIS handoff. */
const CUA_KILL_CONFIRM_TIMEOUT_MS = 1500;
/**
 * Asks the bridge to drain and waits a bounded time for it to exit, so a normal quit
 * releases the desktop lock before the host process ends. Non-quit stops keep a slow
 * drain running; app-quit stops opt into `forceKillOnTimeout` so an update installer
 * does not hit a locked app.asar.
 */
function waitForDrainingCuaChildren(targets, timeoutMs) {
    const alive = targets.filter((candidate) => drainingCuaChildren.has(candidate));
    if (alive.length === 0)
        return Promise.resolve(true);
    return new Promise((resolve) => {
        let settled = false;
        const listeners = new Map();
        const cleanup = (outcome) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            for (const [candidate, onExit] of listeners) {
                candidate.removeListener('exit', onExit);
                candidate.removeListener('error', onExit);
            }
            listeners.clear();
            resolve(outcome);
        };
        const timer = setTimeout(() => cleanup(false), timeoutMs);
        const checkDone = () => {
            if (alive.every((candidate) => !drainingCuaChildren.has(candidate))) {
                cleanup(true);
            }
        };
        for (const candidate of alive) {
            const onExit = () => {
                drainingCuaChildren.delete(candidate);
                checkDone();
            };
            listeners.set(candidate, onExit);
            candidate.once('exit', onExit);
            candidate.once('error', onExit);
        }
        checkDone();
    });
}
export async function stopComputerUseUtility(options) {
    const detachedNow = clearCuaUtilityState();
    const candidates = options?.forceKillOnTimeout
        ? [...drainingCuaChildren].filter((candidate) => !forceKilledCuaChildren.has(candidate))
        : detachedNow
            ? [detachedNow]
            : [];
    if (candidates.length === 0)
        return;
    // Give newly detached children their graceful drain window; children already
    // left draining by an earlier non-quit stop (logout / data-dir relocation)
    // have already consumed their graceful window and can be killed immediately on quit.
    const needsGracefulWait = detachedNow !== null || !options?.forceKillOnTimeout;
    if (needsGracefulWait) {
        const exited = await waitForDrainingCuaChildren(candidates, CUA_SHUTDOWN_WAIT_MS);
        if (exited)
            return;
    }
    if (!options?.forceKillOnTimeout) {
        logger.warn(`[CuaUtility] shutdown still draining after ${CUA_SHUTDOWN_WAIT_MS}ms; continuing host stop`);
        return;
    }
    const remaining = candidates.filter((candidate) => drainingCuaChildren.has(candidate));
    if (remaining.length === 0)
        return;
    logger.warn(`[CuaUtility] shutdown still draining; force-killing ${remaining.length} utility process(es)`);
    const killedExit = waitForDrainingCuaChildren(remaining, CUA_KILL_CONFIRM_TIMEOUT_MS);
    for (const candidate of remaining) {
        forceKilledCuaChildren.add(candidate);
        try {
            candidate.kill?.();
        }
        catch {
            logger.warn('[CuaUtility] kill of utility process failed');
        }
    }
    const confirmed = await killedExit;
    if (!confirmed) {
        logger.warn(`[CuaUtility] utility process exit still unconfirmed ${CUA_KILL_CONFIRM_TIMEOUT_MS}ms after kill`);
    }
}
/** Keeps startup reclaim off the first-window critical path. */
const CUA_STARTUP_RECLAIM_DELAY_MS = 5000;
let cuaStartupReclaimScheduled = false;
/**
 * Reclaims profile daemons left by hosts that exited without stopping them, so a user who
 * never opens Computer Use again still gets them cleaned up. On Windows it also restores the
 * startup programs a background desktop host left switched off. Runs once, in the background.
 */
export function scheduleComputerUseDaemonReclaim() {
    if (cuaStartupReclaimScheduled)
        return;
    cuaStartupReclaimScheduled = true;
    const dataDir = process.env.MINIMAX_DATA_DIR;
    if (!dataDir || !path.isAbsolute(dataDir))
        return;
    setTimeout(() => {
        void restoreShadowDesktopRegistry();
        void import('@mavis/computer-use').then(({ reclaimProfileDaemons }) => reclaimProfileDaemons(dataDir))
            .then((summary) => {
            if (summary.stopped || summary.removed || summary.failed)
                logger.info('[CuaUtility] startup daemon reclaim', { ...summary });
        })
            .catch((error) => logger.warn('[CuaUtility] startup daemon reclaim failed', {
            errorCode: error.code ?? 'unknown',
        }));
    }, CUA_STARTUP_RECLAIM_DELAY_MS).unref();
}
/**
 * Presentation owned by a utility generation. Both the deliberate stop and an
 * unexpected child exit go through here, so neither leaves a live shadow card.
 */
function resetCuaPresentation() {
    windowHandoff.clear();
    clearCuaPreviewTargets();
    endCuaShadowCards();
    desktopOverlay.clear();
    updateCuaActivity(0);
}
function clearCuaUtilityState() {
    resetCuaPresentation();
    cuaRuntimePort?.close();
    cuaRuntimePort = null;
    const child = cuaChild;
    cuaChild = null;
    if (child)
        drainingCuaChildren.add(child);
    try {
        // The bridge retains its owned daemon and desktop lock until native work drains.
        cuaControlPort?.postMessage({ type: 'cua-shutdown' });
    }
    catch {
        logger.warn('[CuaUtility] shutdown delivery failed; native completion is unconfirmed');
    }
    cuaControlPort?.close();
    cuaControlPort = null;
    settleShadowRequests();
    return child;
}
async function ensureCuaUtilityStarted(english) {
    // `cuaRuntimePort` is transferred to local-runtime once that process is
    // ready, so the child and control port are the live lifecycle markers.
    if (cuaStartPromise) {
        if (isDev)
            logger.info('[CuaUtility] joining in-flight startup');
        return cuaStartPromise;
    }
    if (cuaChild && cuaControlPort) {
        if (isDev)
            logger.info(`[CuaUtility] already running generation=${cuaGeneration} pid=${cuaChild.pid ?? 'unknown'}`);
        return;
    }
    cuaStartPromise = (async () => {
        const electron = await import('electron');
        const channel = new electron.MessageChannelMain();
        const generation = ++cuaGeneration;
        const child = electron.utilityProcess.fork(path.join(__dirname, 'cua-entry.js'), [], {
            serviceName: 'mavis-cua',
            // This child is a protocol/presentation bridge; the branded App owns native UI work.
            env: {
                ...process.env,
                MAVIS_CUA_GENERATION: String(generation),
                MAVIS_CUA_DIAGNOSTICS: isDev ? '1' : '0',
                // Names the background desktop window and its scheduled tasks in the UI language.
                [CUA_LANGUAGE_ENV]: english ? 'en' : 'zh',
            },
            stdio: 'pipe',
        });
        let childPid = child.pid;
        child.once('spawn', () => {
            childPid = child.pid;
        });
        cuaChild = child;
        cuaControlPort = channel.port2;
        logger.info(`[CuaUtility] forked generation=${generation} pid=${child.pid ?? 'unknown'}`);
        // Utility logs are newline-delimited structured records. Electron's
        // `data` events are arbitrary chunks (and may split UTF-8 sequences or a
        // single JSON record), so buffering by chunk loses the actual startup
        // error and can make the failure look like a generic `Error`. Keep the
        // pipes drained continuously while preserving complete lines.
        const attachOutputLogger = (stream, level) => {
            if (!stream)
                return () => undefined;
            const output = createCuaOutputBuffer((line) => logger[level]('utility_output', {
                stream: level === 'info' ? 'stdout' : 'stderr',
                output: line,
            }));
            stream.on('data', (chunk) => output.write(chunk));
            return () => output.end();
        };
        const flushStdout = attachOutputLogger(child.stdout, 'info');
        const flushStderr = attachOutputLogger(child.stderr, 'warn');
        let outputFlushed = false;
        const flushOutput = () => {
            if (outputFlushed)
                return;
            outputFlushed = true;
            flushStdout();
            flushStderr();
        };
        channel.port2.on('message', ({ data }) => {
            const message = data;
            if (message?.type === 'cua-shadow-response' &&
                message.generation === generation &&
                typeof message.requestId === 'string') {
                const pending = shadowRequests.get(message.requestId);
                if (!pending || pending.generation !== generation)
                    return;
                shadowRequests.delete(message.requestId);
                clearTimeout(pending.timer);
                const reply = message;
                if (typeof reply.error === 'string')
                    pending.reject(new Error(reply.error));
                else
                    pending.resolve(reply.result ?? null);
                return;
            }
            if (!['cua-displays-request', 'cua-permission-required'].includes(message?.type ?? '') ||
                message?.generation !== generation ||
                cuaChild !== child)
                return;
            if (message.type === 'cua-permission-required') {
                clearCuaPreviewTargets();
                for (const window of electron.BrowserWindow.getAllWindows()) {
                    if (!window.isDestroyed())
                        window.webContents.send('cu:permission:required');
                }
                return;
            }
            const requestId = message.requestId;
            if (typeof requestId !== 'string')
                return;
            let response;
            try {
                response = { result: readCuaDisplays(electron.screen) };
            }
            catch {
                response = { error: 'computer_display_read_failed' };
            }
            channel.port2.postMessage({
                type: 'cua-displays-response',
                generation,
                requestId,
                ...response,
            });
        });
        channel.port2.start();
        const clearCuaState = (detail) => {
            logger.warn(`[CuaUtility] child lifecycle ended generation=${generation} pid=${childPid ?? 'unknown'}`, {
                exitCode: typeof detail === 'number' ? detail : undefined,
                error: detail instanceof Error ? detail.message : undefined,
            });
            drainingCuaChildren.delete(child);
            flushOutput();
            if (cuaChild !== child)
                return;
            resetCuaPresentation();
            cuaRuntimePort?.close();
            cuaRuntimePort = null;
            cuaControlPort?.close();
            cuaControlPort = null;
            cuaChild = null;
            settleShadowRequests(generation);
            logger.warn('[CuaUtility] utility exited; next computer-use activation will restart it');
        };
        child.once('exit', clearCuaState);
        child.once('error', clearCuaState);
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                flushOutput();
                clearCuaUtilityState();
                reject(new Error('computer_utility_start_timeout'));
            }, cuaUtilityReadyTimeoutMs());
            child.once('error', (error) => {
                clearTimeout(timer);
                reject(error);
            });
            child.once('exit', () => {
                clearTimeout(timer);
                reject(new Error('computer_utility_exited_before_ready'));
            });
            child.on('message', (message) => {
                const controlMessage = message;
                if (!controlMessage || controlMessage.generation !== generation)
                    return;
                if (controlMessage.type === 'cua-shadow-telemetry') {
                    try {
                        shadowTelemetrySink?.(controlMessage.telemetry);
                    }
                    catch {
                        /* Telemetry must never disrupt CUA control messages. */
                    }
                    return;
                }
                if (cuaChild !== child)
                    return;
                if ((controlMessage.type === 'cua-operation' ||
                    controlMessage.type === 'cua-operation-finished') &&
                    typeof controlMessage.sessionId === 'string' &&
                    typeof controlMessage.requestId === 'string') {
                    const turn = {
                        sessionId: controlMessage.sessionId,
                        turnId: controlMessage.turnId,
                    };
                    if (controlMessage.type === 'cua-operation-finished') {
                        desktopOverlay.finish(turn, controlMessage.requestId);
                    }
                    else if (isComputerUseForegroundOverlayEnabled()) {
                        desktopOverlay.show(turn, controlMessage.requestId, parseCuaOverlayTarget(controlMessage.overlayTarget));
                        void windowHandoff.begin(turn);
                    }
                    return;
                }
                if (controlMessage.type === 'cua-released') {
                    releaseCuaPreviewTarget(controlMessage.sessionId, controlMessage.turnId);
                    windowHandoff.release(controlMessage.sessionId, controlMessage.turnId);
                    desktopOverlay.clear(controlMessage.sessionId, controlMessage.turnId);
                    return;
                }
                if (controlMessage.type === 'cua-shadow-state') {
                    updateCuaShadowState(controlMessage.state);
                    return;
                }
                if (controlMessage.type === 'cua-preview-target' && controlMessage.target) {
                    publishCuaPreviewTarget(controlMessage.target);
                    return;
                }
                if (controlMessage.type === 'cua-preview-frame' && controlMessage.frame) {
                    publishCuaPreviewFrame(controlMessage.frame);
                    return;
                }
                if (controlMessage.type === 'cua-activity') {
                    const count = controlMessage.activeRequestCount;
                    if (Number.isSafeInteger(count) && Number(count) >= 0)
                        updateCuaActivity(Number(count));
                    return;
                }
                if (controlMessage.type === 'cua-ready') {
                    clearTimeout(timer);
                    resolve();
                }
            });
        });
        let shadowSize;
        if (process.platform === 'win32') {
            try {
                shadowSize = resolveShadowDesktopSize(electron.screen.getPrimaryDisplay());
            }
            catch {
                shadowSize = undefined;
            }
        }
        try {
            child.postMessage({ type: 'cua-connect', generation, ...(shadowSize ? { shadowSize } : {}) }, [channel.port1]);
        }
        catch (error) {
            flushOutput();
            clearCuaUtilityState();
            throw error;
        }
        await ready;
        cuaRuntimePort = createCuaRuntimeChannel(channel.port2, generation, electron);
        void announceShadowDesktopSetup((support) => {
            for (const window of electron.BrowserWindow.getAllWindows()) {
                if (!window.isDestroyed())
                    window.webContents.send('cu:preview:shadow-setup', support);
            }
        }).catch(() => undefined);
    })().finally(() => {
        cuaStartPromise = null;
    });
    return cuaStartPromise;
}
function updateCuaActivity(activeRequestCount) {
    desktopOverlay.noteDriverActivity(activeRequestCount > 0);
    if (cuaActiveRequestCount === activeRequestCount)
        return;
    cuaActiveRequestCount = activeRequestCount;
    setComputerUseActive(activeRequestCount > 0);
}
function createCuaRuntimeChannel(controlPort, generation, electronModule) {
    const electron = electronModule ??
        require('electron');
    const runtimeChannel = new electron.MessageChannelMain();
    controlPort.postMessage({ type: 'cua-runtime-connect', generation }, [runtimeChannel.port1]);
    return runtimeChannel.port2;
}
