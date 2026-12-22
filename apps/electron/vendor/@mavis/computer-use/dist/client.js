import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { discoverComponent, } from './component.js';
import { createCuaDriverRuntime, CuaLocalAbortError, } from './cua-driver-runtime.js';
import { createCuaStructuredLogger, cuaForegroundChange, } from './cua-logging.js';
import { callCuaToolWithDeliveryMode, mapRequestToCuaTool, normalizeCuaResult } from './mapping.js';
import { observeLaunchedWindows } from './cua-launch-observation.js';
import { DAEMON_STOP_TIMEOUT_MS, reclaimProfileDaemons, startOwnedDaemon, stopOrphanDaemon, requestComponentPermissions, } from './daemon.js';
import { isMacosDirectCaptureProbeSupported } from './os-support.js';
import { acquireDesktopLock, desktopLockRoot, processAlive, } from './desktop-lock.js';
import { detectShadowLaunchConflict, openShadowSession, probeShadowCapture, reclaimShadowRegistry, shadowAuthError, shadowFallbackReason, shadowLaunchedProcess, ShadowDesktopUnavailable, ShadowHostError, verifyShadowDriverSession, waitProcessExit, } from './shadow-desktop/index.js';
import { isHostDesktopAllowedForSessionSync, readHostDesktopChoiceSync, readUseHostDesktopSync, } from './shadow-desktop/host-desktop-preference.js';
import { ComputerUseError, record, structured, } from './contracts.js';
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const APP_LAUNCH_CALL_TIMEOUT_MS = 60_000;
export const MAX_VERIFY_CALL_TIMEOUT_MS = 120_000;
export const ABORT_DRAIN_TIMEOUT_MS = 5_000;
const PERMISSION_CHECK_TIMEOUT_MS = 10_000;
const END_SESSION_TIMEOUT_MS = 5_000;
const SHADOW_IDLE_TIMEOUT_MS = 10 * 60_000;
// While a takeover prompt waits for the user (for example a sign-in), idle logoff waits this long.
const SHADOW_HOLD_TIMEOUT_MS = 30 * 60_000;
const SHADOW_DRIVER_EXIT_TIMEOUT_MS = 10_000;
// Bounded wait for a crashing/exiting shadow driver whose private pipe already vanished.
const SHADOW_DRIVER_EXIT_GRACE_MS = 2_000;
// Child-session logon + WinVerifyTrust + first CreateProcessW of the 34 MB driver can exceed 15s.
const SHADOW_DRIVER_START_TIMEOUT_MS = 35_000;
/**
 * Stop failures after which the retired PID is still known to be the driver: its private control
 * pipe exists but does not answer, or it accepted the PID-bound shutdown after a metadata check
 * and kept running. Any other failure on a live pipe (a metadata/PID mismatch or protocol error)
 * proves nothing about who owns that PID now, so it is never killed.
 */
const SHADOW_DRIVER_KILLABLE_STOP_FAILURES = new Set([
    'computer_channel_timeout',
    'computer_stop_unconfirmed',
]);
/**
 * Stop failures where the private pipe is already gone or closed without a response: the driver
 * is either finishing its exit/WER dump, hung after closing its pipe, or already gone with its
 * PID reused.
 */
const SHADOW_DRIVER_GONE_STOP_FAILURES = new Set([
    'ENOENT',
    'ECONNREFUSED',
    'EPIPE',
    'ECONNRESET',
    'computer_channel_closed',
]);
// The host reconnects on its own; report a lost desktop only after this long.
const SHADOW_RECONNECT_GRACE_MS = 30_000;
// Default for direct callers. Desktop passes its own budget (shadow-desktop-policy.ts) that, with
// the cleanup below and the host driver start, stays inside the CUA utility's ready deadline, so a
// slow child session falls back instead of failing startup.
const SHADOW_ADMISSION_BUDGET_MS = 20_000;
// After a failed admission: the child session logoff that ends the driver and its confirmed exit.
const SHADOW_ADMISSION_CLEANUP_MS = 10_000;
// Below the main process's 5s shadow request timeout.
const SHADOW_TAKEOVER_DRAIN_MS = 3_000;
// Fast retries after a transient fallback, then a longer cooldown so the process never locks out.
const SHADOW_RETRY_LIMIT = 2;
const SHADOW_RETRY_COOLDOWN_MS = 60_000;
const SHADOW_EXTENDED_RETRY_COOLDOWN_MS = 15 * 60_000;
/**
 * The machine or package cannot run the shadow desktop; retrying only delays the host fallback.
 * A pending sign-in lasts until the user signs out of Windows, which also ends this process.
 * Each has its own words: the model is told that trying again will not help, so the words must
 * not read like a failure of this one start.
 */
const SHADOW_PERMANENT_WORDS = {
    shadow_unsupported: 'this computer cannot run the background desktop',
    shadow_unsupported_edition: 'this edition of Windows (such as Home) has no background desktop',
    shadow_policy_blocked: "the organization's policy turns off Remote Desktop on this computer",
    shadow_not_enabled: 'the background desktop is not turned on on this computer',
    shadow_relogon_required: 'the background desktop was just turned on and takes effect after the user signs out of Windows or restarts the computer',
    shadow_host_missing: 'the background desktop component is missing from this app',
    shadow_host_untrusted: 'the background desktop component in this app failed its signature check',
    shadow_host_invalid: 'the installed background desktop component is damaged or incomplete',
    shadow_identity_mismatch: 'the background desktop failed a safety check when it started',
    shadow_driver_untrusted: 'the Computer Use component failed its signature check on the background desktop',
    shadow_credentials_required: "Windows needs the user's account password to sign in to the background desktop",
    shadow_credentials_rejected: 'Windows rejected the saved password for the background desktop, and the saved password was cleared',
};
// Read from the words above, so a new permanent reason cannot go without them.
const SHADOW_PERMANENT_REASONS = new Set(Object.keys(SHADOW_PERMANENT_WORDS));
// The user can change these: turn it on, sign out once it is on, or save sign-in credentials.
const SHADOW_SETUP_REASONS = new Set([
    'shadow_not_enabled',
    'shadow_relogon_required',
    'shadow_credentials_required',
    'shadow_credentials_rejected',
]);
// Cheap preflight reasons re-checked before refusing; credential changes rearm explicitly.
const SHADOW_PREFLIGHT_RECHECK_REASONS = new Set(['shadow_not_enabled', 'shadow_relogon_required']);
// Reasons lifted when the user enables child sessions or saves background-desktop credentials.
const SHADOW_REARMABLE_REASONS = new Set([
    'shadow_not_enabled',
    'shadow_credentials_required',
    'shadow_credentials_rejected',
    'shadow_connect_timeout',
]);
/**
 * Plain words for the model; it explains the reason to the user in their own language. The only
 * copy: a result on the user's own desktop carries them to the runtime as
 * `hostDesktopFallbackWords`, so a new reason needs words only here.
 */
const SHADOW_FALLBACK_WORDS = {
    ...SHADOW_PERMANENT_WORDS,
    shadow_child_session_foreign: 'another program is already using the background desktop',
    shadow_busy: 'the background desktop is busy',
    shadow_connect_timeout: 'connecting to the background desktop timed out',
};
function shadowFallbackWords(reason) {
    return SHADOW_FALLBACK_WORDS[reason] ?? 'the background desktop could not start this time';
}
const HOST_DESKTOP_SETTING = '"Use my desktop when the background desktop isn\'t available" (Chinese UI: "后台桌面不可用时，直接用我的桌面") in Settings > Computer Use (Chinese UI: "设置 → 电脑操控")';
/** Computer Use does not touch the user's own desktop once the user turned the setting off. */
function hostDesktopNotAllowedMessage(reason) {
    const plain = shadowFallbackWords(reason);
    const next = reason === 'shadow_not_enabled'
        ? // The user can fix this one: the Desktop card turns it on or allows their own desktop.
            `Stop using Computer Use for this task. Tell the user in plain words that the background desktop is not turned on on this computer, end your reply with <genui-computer-desktop-setup /> on its own line and wait: it lets them turn it on or let you use their own desktop (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
        : reason === 'shadow_relogon_required'
            ? `Stop using Computer Use for this task. Tell the user in plain words that the background desktop takes effect after they sign out of Windows or restart the computer, end your reply with <genui-computer-desktop-setup /> on its own line and wait: it lets them use their own desktop until then (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
            : reason === 'shadow_credentials_required'
                ? `Stop using Computer Use for this task. Tell the user in plain words that Windows needs their account password (not their Windows Hello PIN) to sign in to the background desktop, end your reply with <genui-computer-desktop-setup reason="credentials_required" /> on its own line and wait: it lets them save their Windows password or use their own desktop (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
                : reason === 'shadow_credentials_rejected'
                    ? `Stop using Computer Use for this task. Tell the user in plain words that Windows rejected the saved username or password for the background desktop (it was cleared and will not be retried automatically, to avoid locking their account; note that it needs the account password, not a Windows Hello PIN, and on a Microsoft account PC with "Only allow Windows Hello sign-in for Microsoft accounts on this device" turned on in Windows Settings > Accounts > Sign-in options they must turn that off and unlock once with their password first). End your reply with <genui-computer-desktop-setup reason="credentials_rejected" /> on its own line and wait: it lets them enter the password again or use their own desktop (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
                    : reason === 'shadow_policy_blocked'
                        ? `Stop using Computer Use for this task. Tell the user in plain words that their organization's policy turns off Remote Desktop on this computer, so there is no background desktop and only their IT administrator can change that. End your reply with <genui-computer-desktop-setup /> on its own line and wait: it lets them use their own desktop (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
                        : SHADOW_PERMANENT_REASONS.has(reason)
                            ? // Trying again never brings this background desktop back; only the setting lets it run.
                                `Stop using Computer Use for this task. Tell the user in plain words that trying again will not help: Computer Use can continue only on their own desktop, after they turn on ${HOST_DESKTOP_SETTING}.`
                            : `Stop using Computer Use for this task. Tell the user the reason in plain words: they can try again later, or turn on ${HOST_DESKTOP_SETTING}.`;
    return [
        `The background desktop cannot be used: ${plain} (code ${reason}). The user has turned off Computer Use on their own desktop, so nothing ran.`,
        next,
    ].join(' ');
}
/**
 * The user never chose whether Computer Use may use their own desktop. Only a conversation the
 * user is watching asks, once, with the setup card; everything else runs on the user's desktop.
 */
function hostDesktopSetupMessage(reason) {
    const plain = shadowFallbackWords(reason);
    const next = reason === 'shadow_relogon_required'
        ? `Stop using Computer Use for this task. Tell the user in plain words that the background desktop takes effect after they sign out of Windows or restart the computer, end your reply with <genui-computer-desktop-setup /> on its own line and wait: it lets them use their own desktop for this conversation until then (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
        : reason === 'shadow_credentials_required'
            ? `Stop using Computer Use for this task. Tell the user in plain words that Windows needs their account password (not their Windows Hello PIN) to sign in to the background desktop, end your reply with <genui-computer-desktop-setup reason="credentials_required" /> on its own line and wait: it lets them save their Windows password, or choose "Later" to let you use their own desktop (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
            : reason === 'shadow_credentials_rejected'
                ? `Stop using Computer Use for this task. Tell the user in plain words that Windows rejected the saved username or password for the background desktop (it was cleared and will not be retried automatically, to avoid locking their account; note that it needs the account password, not a Windows Hello PIN, and on a Microsoft account PC with "Only allow Windows Hello sign-in for Microsoft accounts on this device" turned on in Windows Settings > Accounts > Sign-in options they must turn that off and unlock once with their password first). End your reply with <genui-computer-desktop-setup reason="credentials_rejected" /> on its own line and wait: it lets them enter the password again, or choose "Later" to let you use their own desktop (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`
                : `Stop using Computer Use for this task. Tell the user in plain words that the background desktop is not turned on on this computer, end your reply with <genui-computer-desktop-setup /> on its own line and wait: it lets them turn it on, or choose "Later" to let you use their own desktop (also ${HOST_DESKTOP_SETTING}). Try again after they choose.`;
    return [
        `The background desktop cannot be used: ${plain} (code ${reason}). The user has not chosen yet whether Computer Use may run on their own desktop, so nothing ran.`,
        next,
    ].join(' ');
}
/** Waits for `work` at most `ms`; whatever is left of it keeps running in the background. */
async function within(work, ms) {
    let timer;
    await Promise.race([
        work.then(() => undefined, () => undefined),
        new Promise((resolve) => {
            timer = setTimeout(resolve, ms);
        }),
    ]);
    clearTimeout(timer);
}
/**
 * The in-process driver's drain proof, bounded like the standalone daemon's stop. On timeout the
 * native shutdown keeps running; the runtime memoizes it, so a later retry awaits the same call.
 */
async function shutdownEmbeddedRuntime(retired) {
    let timer;
    try {
        await Promise.race([
            retired.shutdown(),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new ComputerUseError('computer_stop_unconfirmed', 'In-process driver shutdown is unconfirmed; desktop lock is retained.', 'unknown')), DAEMON_STOP_TIMEOUT_MS);
            }),
        ]);
    }
    finally {
        clearTimeout(timer);
    }
}
/** A stable code for logs: never the message, which may carry AX content or typed text. */
function resolveCallTimeoutMs(request, overrideMs) {
    if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
        return Math.ceil(overrideMs);
    }
    if (request.kind === 'app_launch')
        return APP_LAUNCH_CALL_TIMEOUT_MS;
    if (request.kind === 'verify_state') {
        const raw = request.payload.timeout_ms;
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
            return Math.min(MAX_VERIFY_CALL_TIMEOUT_MS, Math.max(DEFAULT_CALL_TIMEOUT_MS, Math.ceil(raw) + 10_000));
        }
    }
    return DEFAULT_CALL_TIMEOUT_MS;
}
async function withDriverDeadline(work, timeoutMs, onTimeout) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    });
    void work.catch(() => undefined);
    try {
        return await Promise.race([work, timeout]);
    }
    finally {
        clearTimeout(timer);
    }
}
function cuaErrorCode(error) {
    if (error instanceof ComputerUseError)
        return error.code;
    const code = error?.code;
    if (typeof code === 'string' && code)
        return code;
    return error instanceof Error ? error.name : 'unknown';
}
/** Call only after Runtime checks plugin, Skill, explicit selection and tool policy. */
export function createComputerUseClient(options) {
    if (!path.isAbsolute(options.dataDir) || !options.ownerId.trim()) {
        throw new ComputerUseError('computer_owner_required', 'An absolute profile dataDir and nonempty ownerId are required.');
    }
    const logger = options.logger ?? createCuaStructuredLogger();
    const resolveComponent = options.resolveComponent ?? (() => discoverComponent(options));
    let component;
    let daemon;
    let runtime;
    let starting;
    let closing;
    let closed = false;
    let poisoned = false;
    let forceRetire = false;
    let lease;
    let operation;
    let cleaning;
    let generation = 0;
    let reclaimed = false;
    // Set after reclaiming a lock from an exited owner whose last native action is unknown.
    let observationRequired = false;
    let admissionRevision = 0;
    const endedTurns = new Set();
    // No eviction: dropping an accepted ID would turn a later replay into a new input.
    const acceptedRequestIds = new Set();
    const observedSessions = new Set();
    // [sessionId, reason] already told why Computer Use runs on the user's own desktop, so each
    // conversation hears each reason once.
    const toldFallbacks = new Set();
    const shadowOptions = process.platform === 'win32' ? options.shadowDesktop : undefined;
    // The desktop the current daemon controls. Without shadowDesktop it is always 'host'.
    let target = 'host';
    let fallbackReason;
    // Underlying failure reason of the latest shadow attempt, kept across rearm() so an in-flight
    // or mid-session call still checks host-desktop refusal and explains why it used the host.
    let lastShadowFailureReason;
    let shadowRetries = 0;
    let shadowFailedAt = 0;
    // Incremented whenever the user updates shadow setup/credentials so an older in-flight
    // connect or reconnect failure does not permanently lock out the new credentials.
    let rearmRevision = 0;
    // A counted retry waits for the next runtime start to try the shadow desktop.
    let shadowRetryQueued = false;
    // Spans connection generations: a poisoned driver is replaced inside the same child session.
    let shadowSession;
    let shadowRegistryChecked = false;
    let shadowIdleTimer;
    let shadowRetiring;
    // The user controls the shadow desktop through the host's takeover window.
    let shadowTakenOver = false;
    // Input is already refused while a takeover waits for native input to drain.
    let shadowTakeoverPending = false;
    let shadowWatched;
    const shadowSessionAuthReasons = new WeakMap();
    // Presentation only: who last controlled the shadow desktop and what became of it.
    let shadowOwner;
    let shadowIdleAt;
    // Unix ms: the idle logoff never fires before this while a takeover prompt waits.
    let shadowHoldUntil = 0;
    let shadowReconnecting = false;
    let shadowReconnectFailed = false;
    let shadowReconnectTimer;
    let shadowEnded;
    let shadowPublished;
    const shadowTelemetryRecords = new WeakMap();
    function emitShadowTelemetry(event) {
        if (!options.onShadowTelemetry)
            return;
        notify(() => options.onShadowTelemetry?.(event));
    }
    function emitShadowEnd(session, endReason) {
        const entry = session ? shadowTelemetryRecords.get(session) : undefined;
        if (!entry || entry.endReported)
            return;
        entry.endReported = true;
        if (!entry.lastSessionId)
            return;
        emitShadowTelemetry({
            stage: 'end',
            sessionId: entry.lastSessionId,
            resultType: endReason === 'idle_logoff' || endReason === 'app_quit' ? '1' : '0',
            endReason,
            durationMs: Math.max(0, Date.now() - entry.connectedAt),
            takeoverCount: entry.takeoverCount,
        });
    }
    function publishShadowState() {
        if (!shadowOwner || !options.onShadowState)
            return;
        const state = shadowEnded
            ? { phase: shadowEnded, sessionId: shadowOwner }
            : shadowReconnectFailed
                ? { phase: 'disconnected', sessionId: shadowOwner }
                : shadowReconnecting
                    ? { phase: 'reconnecting', sessionId: shadowOwner }
                    : shadowTakenOver
                        ? { phase: 'takeover', sessionId: shadowOwner }
                        : shadowIdleAt
                            ? { phase: 'idle', sessionId: shadowOwner, idleLogoffAt: shadowIdleAt }
                            : { phase: 'active', sessionId: shadowOwner };
        const key = JSON.stringify(state);
        if (key === shadowPublished)
            return;
        shadowPublished = key;
        notify(() => options.onShadowState?.(state));
    }
    function setShadowReconnecting(value) {
        if (shadowReconnectTimer)
            clearTimeout(shadowReconnectTimer);
        shadowReconnectTimer = undefined;
        shadowReconnecting = value;
        shadowReconnectFailed = false;
        if (value) {
            shadowReconnectTimer = setTimeout(() => {
                shadowReconnectTimer = undefined;
                shadowReconnectFailed = true;
                publishShadowState();
            }, SHADOW_RECONNECT_GRACE_MS);
            shadowReconnectTimer.unref?.();
        }
        publishShadowState();
    }
    function open() {
        if (closed)
            throw new ComputerUseError('computer_closed', 'This Computer Use client is closed.');
    }
    /** Marks the connection for replacement; the first cause per connection goes to the log. */
    function poison(cause, error, context = {}) {
        const { force, ...logFields } = context;
        if (force)
            forceRetire = true;
        if (!poisoned)
            logger.warn('driver_poisoned', {
                ...logFields,
                cause,
                target,
                generation,
                ...(error === undefined ? {} : { errorCode: cuaErrorCode(error) }),
            });
        poisoned = true;
    }
    async function retireRuntime() {
        // Never detach an uncertain connection or release its lock before owned-daemon exit.
        // Keep all references on failure so a later drain can retry the same owner only.
        if (daemon?.embedded) {
            // In-process driver (Linux TUI only): a completed shutdown() is the only drain proof. A
            // rejected or timed-out one keeps the lock and references because the native call may
            // still be running. With no runtime, connect failed and createCuaDriverRuntime already
            // destroyed it.
            if (runtime)
                await shutdownEmbeddedRuntime(runtime);
            return releaseDriver(undefined);
        }
        if (!daemon)
            throw new ComputerUseError('computer_stop_unconfirmed', 'No owned daemon can prove drain.', 'unknown');
        const retiredDaemon = daemon;
        const retiredRuntime = runtime;
        const exitFields = () => {
            const detail = retiredDaemon.unexpectedExit?.();
            if (!detail)
                return {};
            return {
                exitCode: detail.exitCode,
                ...(detail.signal ? { signal: detail.signal } : {}),
            };
        };
        const context = { target, generation };
        try {
            await (forceRetire ? retiredDaemon.stop({ force: true }) : retiredDaemon.stop());
        }
        catch (error) {
            const errorCode = cuaErrorCode(error);
            const session = target === 'shadow' ? shadowSession : undefined;
            if (!session) {
                logger.warn('driver_retire', {
                    ...context,
                    ...exitFields(),
                    outcome: 'stop_failed',
                    errorCode,
                });
                throw error;
            }
            // The driver did not answer its own stop, but the child session and the windows the user
            // and the model opened in it are fine: end only the driver, and the next one reuses them.
            const ended = await terminateShadowDriver(retiredDaemon, session, errorCode);
            if ('outcome' in ended) {
                logger.warn('driver_retire', {
                    ...context,
                    ...exitFields(),
                    outcome: ended.outcome,
                    errorCode,
                });
                return releaseDriver(retiredRuntime);
            }
            logger.warn('driver_retire', {
                ...context,
                ...exitFields(),
                outcome: 'session_logoff',
                errorCode,
                terminateRefused: ended.refused,
            });
            // The shared close also resets takeover, idle and reconnect state and reports the ended
            // desktop as logged off.
            emitShadowEnd(session, 'unexpected_disconnect');
            return logOffShadowDriver({
                timeoutMs: SHADOW_DRIVER_EXIT_TIMEOUT_MS,
                reason: 'logged_off',
                stop: false,
                failure: error,
            });
        }
        const unexpected = exitFields();
        logger.emit(Object.keys(unexpected).length ? 'warn' : 'info', 'driver_retire', {
            ...context,
            ...unexpected,
            outcome: 'stopped',
        });
        await releaseDriver(retiredRuntime);
    }
    /**
     * Ends a shadow driver whose own stop failed, by PID, and keeps its child session. A driver
     * that already exited (or finishes exiting during the short grace wait after its pipe vanished)
     * only leaves its directory behind. When its private pipe vanished and the PID still exists,
     * a PID now in another Windows session or under another image name proves the original shadow
     * driver already exited and its PID was reused, so nothing is signalled; only a PID still in
     * this child session with the driver's own image name (or a silent driver on a live pipe) is
     * killed. Returns why it gave up (the caller then logs the session off), or how the driver
     * ended after a confirmed exit, which also removes the driver directory.
     */
    async function terminateShadowDriver(retired, session, stopErrorCode) {
        const deadline = Date.now() + SHADOW_DRIVER_EXIT_TIMEOUT_MS;
        const ended = async (outcome) => {
            await rm(retired.directory, { recursive: true, force: true }).catch(() => undefined);
            return { outcome };
        };
        if (!processAlive(retired.pid))
            return ended('driver_exited');
        if (SHADOW_DRIVER_GONE_STOP_FAILURES.has(stopErrorCode)) {
            const graceMs = Math.min(SHADOW_DRIVER_EXIT_GRACE_MS, Math.max(0, deadline - Date.now()));
            if (await waitProcessExit(retired.pid, graceMs))
                return ended('driver_exited');
            const expectedImage = component?.executable
                ? path.win32.basename(component.executable)
                : 'minimax-computer-use.exe';
            let info;
            try {
                info = session.host.processOf
                    ? await session.host.processOf(retired.pid)
                    : { session: await session.host.sessionOf(retired.pid) };
            }
            catch (error) {
                if (!processAlive(retired.pid))
                    return ended('driver_exited');
                if (error instanceof ShadowHostError && error.code === 'not_found')
                    return ended('driver_exited');
                return { refused: cuaErrorCode(error) };
            }
            // Windows processes never change sessions; a vanished private pipe plus another session
            // (or another image in this child session) proves the retired shadow driver already exited.
            if (info.session !== session.session)
                return ended('driver_exited');
            if (!info.image)
                return { refused: 'driver_identity_unproven' };
            if (info.image.toLowerCase() !== expectedImage.toLowerCase())
                return ended('driver_exited');
            try {
                process.kill(retired.pid);
            }
            catch (error) {
                if (!processAlive(retired.pid))
                    return ended('driver_exited');
                return { refused: cuaErrorCode(error) };
            }
            if (!(await waitProcessExit(retired.pid, Math.max(0, deadline - Date.now()))))
                return { refused: 'exit_unconfirmed' };
            return ended('driver_terminated');
        }
        if (!SHADOW_DRIVER_KILLABLE_STOP_FAILURES.has(stopErrorCode))
            return { refused: 'driver_identity_unproven' };
        try {
            await verifyShadowDriverSession(session.host, session.session, retired.pid);
            process.kill(retired.pid);
        }
        catch (error) {
            // A driver that exits meanwhile fails the host lookup or the kill (ESRCH); it is gone.
            if (!processAlive(retired.pid))
                return ended('driver_exited');
            return { refused: cuaErrorCode(error) };
        }
        if (!(await waitProcessExit(retired.pid, Math.max(0, deadline - Date.now()))))
            return { refused: 'exit_unconfirmed' };
        return ended('driver_terminated');
    }
    /**
     * Admission failed: the driver runs inside the child session, so logging that session off ends
     * it without the driver's own graceful stop (up to 35s). A host that already exited can no
     * longer log the session off, so the driver is then asked to stop itself; so is one whose
     * logoff has not answered by half the bound, as a host that hangs never ends the driver.
     */
    async function retireAdmissionDriver() {
        if (!daemon || !shadowSession)
            return retireRuntime();
        return logOffShadowDriver({
            timeoutMs: SHADOW_ADMISSION_CLEANUP_MS,
            reason: 'disconnected',
            stop: shadowSession.closed,
            stopIfStuck: true,
        });
    }
    /**
     * Ends the shadow driver by logging its child session off. The logoff and the confirmed exit
     * share one bound; only a confirmed exit removes the driver directory (as its own stop does)
     * and releases the references, so a failure keeps them for a later retry of the same owner.
     */
    async function logOffShadowDriver(plan) {
        const retiredDaemon = daemon;
        const retiredRuntime = runtime;
        if (!retiredDaemon)
            throw new ComputerUseError('computer_stop_unconfirmed', 'No owned daemon can prove drain.', 'unknown');
        const deadline = Date.now() + plan.timeoutMs;
        const left = () => Math.max(0, deadline - Date.now());
        let loggedOff = false;
        const logoff = closeShadowSession(plan.reason).finally(() => {
            loggedOff = true;
        });
        if (plan.stop)
            await within(Promise.all([logoff, retiredDaemon.stop()]), left());
        else {
            await within(logoff, plan.stopIfStuck ? left() / 2 : left());
            if (plan.stopIfStuck && !loggedOff) {
                logger.warn('shadow_desktop', { outcome: 'logoff_stuck' });
                await within(retiredDaemon.stop(), left());
            }
        }
        if (!(await waitProcessExit(retiredDaemon.pid, left()))) {
            logger.warn('driver_retire', { outcome: 'logoff_exit_unconfirmed', reason: plan.reason });
            throw (plan.failure ??
                new ComputerUseError('computer_stop_unconfirmed', 'The shadow driver did not exit after the child session logoff.', 'unknown'));
        }
        await rm(retiredDaemon.directory, { recursive: true, force: true }).catch(() => undefined);
        await releaseDriver(retiredRuntime);
    }
    async function releaseDriver(retiredRuntime) {
        await retiredRuntime?.shutdown().catch(() => undefined);
        runtime = undefined;
        daemon = undefined;
        poisoned = false;
        forceRetire = false;
        observedSessions.clear();
    }
    async function reclaimOrphanDaemons() {
        // Best effort: a daemon left by an exited host must not block this host's own start.
        try {
            const summary = await reclaimProfileDaemons(options.dataDir);
            if (summary.stopped || summary.removed || summary.failed)
                logger.emit(summary.stopped || summary.failed ? 'warn' : 'info', 'daemon_reclaim', {
                    ...summary,
                });
        }
        catch (error) {
            logger.warn('daemon_reclaim', {
                outcome: 'scan_failed',
                errorCode: error.code ?? 'unknown',
            });
        }
    }
    async function reclaimShadowRegistryOnce() {
        if (process.platform !== 'win32' || shadowRegistryChecked)
            return;
        shadowRegistryChecked = true;
        try {
            const outcome = await reclaimShadowRegistry(options.shadowHostExecutable, options.dataDir);
            if (outcome === 'restored')
                logger.warn('shadow_desktop', { outcome: 'registry_restored' });
        }
        catch (error) {
            logger.warn('shadow_desktop', {
                outcome: 'registry_restore_failed',
                reason: error instanceof Error ? error.message : 'unknown',
            });
        }
    }
    async function closeShadowSession(reason = 'disconnected') {
        const session = shadowSession;
        shadowSession = undefined;
        // An idle logoff may find the session already ended by a failed driver stop.
        if ((session || reason === 'logged_off') && !shadowEnded)
            shadowEnded = reason;
        setShadowTakeover(false);
        clearShadowIdle();
        setShadowReconnecting(false);
        await session?.close().catch(() => undefined);
    }
    function setShadowTakeover(value) {
        if (shadowTakenOver === value)
            return;
        shadowTakenOver = value;
        logger.emit('info', 'shadow_desktop', { outcome: value ? 'takeover' : 'handback' });
        if (value) {
            const entry = shadowSession ? shadowTelemetryRecords.get(shadowSession) : undefined;
            if (entry)
                entry.takeoverCount += 1;
            clearShadowIdle();
            publishShadowState();
            return;
        }
        // The prompt that asked for the takeover is answered: idle logoff returns to its normal wait.
        shadowHoldUntil = 0;
        // The user may have changed anything; the next input must follow a fresh observation.
        observationRequired = true;
        observedSessions.clear();
        if (target === 'shadow')
            scheduleShadowIdle();
        publishShadowState();
    }
    function watchShadowSession(session) {
        if (shadowWatched === session)
            return;
        shadowWatched = session;
        let reconnectRearmRevision = rearmRevision;
        session.host.onEvent((event) => {
            if (shadowSession !== session)
                return;
            if (event.name === 'state') {
                const authError = shadowAuthError(event.state.auth);
                if (authError) {
                    const rawReason = authError.code;
                    shadowSessionAuthReasons.set(session, rawReason);
                    lastShadowFailureReason = rawReason;
                    const rearmed = rearmRevision !== reconnectRearmRevision && SHADOW_REARMABLE_REASONS.has(rawReason);
                    fallbackReason = rearmed ? 'shadow_setup_changed' : rawReason;
                    shadowFailedAt = rearmed ? 0 : Date.now();
                    if (rearmed)
                        shadowRetries = 0;
                    emitShadowEnd(session, 'reconnect_auth_failed');
                    poison('shadow_reconnect_auth_failed', authError);
                    void closeShadowSession('disconnected');
                    logger.warn('shadow_desktop', {
                        outcome: 'fallback',
                        reason: fallbackReason,
                        reconnect: true,
                    });
                    return;
                }
                // The host reconnects a dropped child session by itself (shadow-desktop/index.ts).
                if ((event.state.connected === 1) === shadowReconnecting) {
                    if (event.state.connected !== 1)
                        reconnectRearmRevision = rearmRevision;
                    setShadowReconnecting(event.state.connected !== 1);
                }
                return;
            }
            if (event.name === 'exit') {
                // closeShadowSession detaches first, so only an unrequested host exit gets here.
                emitShadowEnd(session, 'unexpected_disconnect');
                shadowEnded ??= 'disconnected';
                clearShadowIdle();
                setShadowReconnecting(false);
            }
            // Closing the takeover window hands the desktop back without a request from us.
            setShadowTakeover(false);
            publishShadowState();
        });
    }
    function activeShadowSession() {
        return !closed && target === 'shadow' && shadowSession && !shadowSession.closed
            ? shadowSession
            : undefined;
    }
    /** The shadow desktop is the only display the shadow driver sees; never report the physical layout. */
    async function readShadowDisplays(signal) {
        const session = activeShadowSession();
        // The host only scales frames down, so the largest edge returns the session's real size.
        const frame = session ? await session.host.frame(3840) : undefined;
        signal.throwIfAborted();
        if (!session || !frame || shadowSession !== session)
            throw new ComputerUseError('computer_display_observation_unavailable', 'The background desktop is not available. Inspect the desktop again.');
        // A desktop larger than the cap comes back scaled; its configured size is then the real one.
        const { width, height } = Math.max(frame.width, frame.height) >= 3840 && shadowOptions?.width && shadowOptions.height
            ? { width: shadowOptions.width, height: shadowOptions.height }
            : frame;
        const bounds = { x: 0, y: 0, width, height };
        return {
            observed_at: Date.now(),
            coordinate_space: 'shadow_desktop_pixels',
            matches_native_window_coordinates: false,
            displays: [
                {
                    id: 'shadow',
                    label: 'Background desktop',
                    primary: true,
                    internal: false,
                    bounds,
                    work_area: { ...bounds },
                    scale_factor: 1,
                    rotation: 0,
                },
            ],
        };
    }
    /**
     * A single-instance app started on the shadow desktop may hand off to its copy on the user's
     * own desktop and exit without a window. The model must then not drive that copy (it is outside
     * the shadow desktop) but tell the user; nothing here signals any process.
     */
    async function refuseShadowHandoff(payload, result, signal, driver) {
        const session = activeShadowSession();
        const launched = shadowLaunchedProcess(payload, result);
        if (!session || !launched)
            return;
        const elsewhere = await detectShadowLaunchConflict({
            launched,
            session: session.session,
            signal,
            // The driver runs inside the shadow session, so it lists that desktop's windows only.
            async hasWindow(pid, currentSignal) {
                const inventory = structured(await driver.runtime.callTool('list_windows', { pid, session: driver.sessionId }, currentSignal));
                return Array.isArray(inventory?.windows) && inventory.windows.length > 0;
            },
        });
        if (!elsewhere) {
            logger.emit('info', 'shadow_desktop', { outcome: 'launch_check_clear', pid: launched.pid });
            return;
        }
        const app = path.win32.basename(launched.executable).replace(/\.exe$/i, '');
        logger.emit('info', 'shadow_desktop', { outcome: 'app_running_elsewhere', elsewhere });
        throw new ComputerUseError('shadow_app_running_elsewhere', `${app} did not open a window on the background desktop, and ${app} is already running on the user's own desktop. It most likely allows only one running copy, so it cannot open on the background desktop now. Do not operate ${app} processes or windows outside the background desktop (including PIDs found through a shell), and never close the user's ${app} yourself: do not end processes by name or image (for example Stop-Process -Name or taskkill /IM), because that also closes the copy on the user's desktop. Tell the user in plain words that ${app} is open on their computer: they can quit it there and ask you to try again, or do this step themselves on their own desktop. Call it the background desktop and do not quote error codes or other internal names to the user.`, 'completed');
    }
    const shadow = {
        get active() {
            return !!activeShadowSession();
        },
        get takenOver() {
            // Input is already refused while a requested takeover waits for native input to drain.
            return shadowTakenOver || shadowTakeoverPending;
        },
        get fallbackReason() {
            return (target === 'host' || !activeShadowSession()) && fallbackReason
                ? fallbackReason
                : null;
        },
        async frame(sessionId, maxEdge) {
            const session = ownedShadowSession(sessionId);
            if (!session)
                return null;
            const frame = await session.host.frame(maxEdge);
            if (!frame || ownedShadowSession(sessionId) !== session)
                return null;
            // The host owns the window placement; trust it over our own bookkeeping.
            if (!shadowTakeoverPending)
                setShadowTakeover(frame.takeover);
            return frame;
        },
        async takeover(sessionId) {
            const session = ownedShadowSession(sessionId);
            if (!session)
                return false;
            // Refuse new input first, then let native input already in flight finish before the
            // user's window appears: once this resolves the agent no longer acts on the desktop. The
            // takeover is published only once the window is shown, so a refusal changes nothing else.
            shadowTakeoverPending = true;
            try {
                // Native input still running after the wait: never hand the window over beside it. The
                // hold, observations and published phase stay as they were.
                if (!(await drainOperation(SHADOW_TAKEOVER_DRAIN_MS))) {
                    logger.emit('info', 'shadow_desktop', { outcome: 'takeover_busy' });
                    return 'busy';
                }
                // Another conversation took the desktop while its input drained: never show it here.
                if (ownedShadowSession(sessionId) !== session) {
                    if (shadowSession === session && !shadowTakenOver)
                        scheduleShadowIdle();
                    return false;
                }
                await session.host.takeover();
            }
            catch (error) {
                // An idle logoff that came due meanwhile was skipped; count it down again.
                if (shadowSession === session && !shadowTakenOver)
                    scheduleShadowIdle();
                throw error;
            }
            finally {
                shadowTakeoverPending = false;
            }
            if (shadowSession === session)
                setShadowTakeover(true);
            return true;
        },
        async release(sessionId) {
            const session = ownedShadowSession(sessionId);
            if (!session)
                return false;
            await session.host.release();
            if (shadowSession === session)
                setShadowTakeover(false);
            return true;
        },
        hold(sessionId) {
            // Only lengthens the idle wait; the next idle countdown still honours it.
            if (!ownedShadowSession(sessionId))
                return false;
            shadowHoldUntil = Math.max(shadowHoldUntil, Date.now() + SHADOW_HOLD_TIMEOUT_MS);
            if (shadowIdleTimer)
                scheduleShadowIdle();
            logger.emit('info', 'shadow_desktop', { outcome: 'hold' });
            return true;
        },
        rearm() {
            // Only the user's own setup/credential change lifts these; other permanent reasons stay final.
            if (fallbackReason) {
                if (!SHADOW_REARMABLE_REASONS.has(fallbackReason)) {
                    if (fallbackReason !== 'shadow_setup_changed' || !starting)
                        return false;
                }
                fallbackReason = 'shadow_setup_changed';
                shadowRetries = 0;
                shadowFailedAt = 0;
                rearmRevision += 1;
                logger.emit('info', 'shadow_desktop', { outcome: 'rearm' });
                return true;
            }
            // An admission or active shadow session is in progress: record the credential/setup update
            // so an older in-flight connect failure does not permanently latch over the new state.
            if (!starting && target !== 'shadow')
                return false;
            rearmRevision += 1;
            logger.emit('info', 'shadow_desktop', { outcome: 'rearm', inFlight: !!starting });
            return true;
        },
    };
    /** The connected shadow desktop, only for the session that last controlled it. */
    function ownedShadowSession(sessionId) {
        return shadowOwner === sessionId ? activeShadowSession() : undefined;
    }
    /** True once the operation in flight, if any, has finished within `timeoutMs`. */
    async function drainOperation(timeoutMs) {
        const current = operation;
        if (!current)
            return true;
        let drained = false;
        await within(current.finally(() => {
            drained = true;
        }), timeoutMs);
        return drained;
    }
    /** Returns false after a complete fallback cleanup; the caller then starts the host daemon. */
    async function startShadowRuntime(selected) {
        const attemptRearmRevision = rearmRevision;
        const admissionStartedAt = Date.now();
        const hadOpenSession = !!shadowSession && !shadowSession.closed;
        const deadline = admissionStartedAt + (shadowOptions?.admissionTimeoutMs ?? SHADOW_ADMISSION_BUDGET_MS);
        const remaining = () => Math.max(0, deadline - Date.now());
        /** Every admission step shares one budget; a result that arrives late is disposed of. */
        async function withinBudget(step, dispose) {
            let timer;
            let expired = false;
            const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    expired = true;
                    reject(new ShadowDesktopUnavailable('shadow_admission_timeout', 'The background desktop was not ready in time.'));
                }, remaining());
            });
            try {
                return await Promise.race([step, timeout]);
            }
            finally {
                clearTimeout(timer);
                if (expired)
                    void step.then((value) => dispose(value)).catch(() => undefined);
            }
        }
        let attemptSession;
        try {
            if (shadowSession?.closed)
                shadowSession = undefined;
            if (!shadowSession) {
                shadowSession = await withinBudget(openShadowSession({
                    hostExecutable: options.shadowHostExecutable,
                    dataDir: options.dataDir,
                    options: {
                        ...shadowOptions,
                        // Keep at least 15s of a larger admission budget for driver launch and first capture;
                        // a fast connect still leaves up to SHADOW_DRIVER_START_TIMEOUT_MS for cold start.
                        connectTimeoutMs: Math.min(shadowOptions?.connectTimeoutMs ??
                            (shadowOptions?.admissionTimeoutMs && shadowOptions.admissionTimeoutMs > 35_000
                                ? shadowOptions.admissionTimeoutMs - 15_000
                                : 20_000), remaining()),
                    },
                    logger,
                }), (late) => late.close());
                shadowEnded = undefined;
                setShadowReconnecting(false);
            }
            attemptSession = shadowSession;
            watchShadowSession(shadowSession);
            open();
            daemon = await withinBudget(startOwnedDaemon(selected, options.dataDir, options.ownerId, shadowSession.launcher(), {
                startTimeoutMs: Math.min(SHADOW_DRIVER_START_TIMEOUT_MS, remaining()),
            }), (late) => late.stop());
            target = 'shadow';
            open();
            runtime = await withinBudget(createCuaDriverRuntime({
                generation: ++generation,
                endpoint: daemon.endpoint,
                pid: daemon.pid,
                sdkRuntimeDirectory: options.sdkRuntimeDirectory,
            }), (late) => late.shutdown());
            open();
            await withinBudget(probeShadowCapture(runtime, { timeoutMs: remaining() }), () => undefined);
            open();
            fallbackReason = undefined;
            lastShadowFailureReason = undefined;
            shadowRetries = 0;
            if (!hadOpenSession) {
                const connectedAt = Date.now();
                shadowTelemetryRecords.set(shadowSession, {
                    connectedAt,
                    unconsumedColdDurationMs: Math.max(0, connectedAt - admissionStartedAt),
                    takeoverCount: 0,
                    endReported: false,
                });
            }
            logger.emit('info', 'shadow_desktop', { outcome: 'ready', session: shadowSession.session });
            return true;
        }
        catch (error) {
            // Closing the host on a reconnect auth failure also aborts a pending driver start/capture;
            // keep the terminal auth reason so it is not overwritten by shadow_launch_failed.
            const rawReason = (attemptSession && shadowSessionAuthReasons.get(attemptSession)) ??
                shadowFallbackReason(error);
            lastShadowFailureReason = rawReason;
            const rearmed = rearmRevision !== attemptRearmRevision && SHADOW_REARMABLE_REASONS.has(rawReason);
            const reason = rearmed ? 'shadow_setup_changed' : rawReason;
            // Recorded first: a cleanup that cannot confirm the driver exit still honours the cooldown.
            fallbackReason = reason;
            shadowFailedAt = rearmed ? 0 : Date.now();
            if (rearmed)
                shadowRetries = 0;
            if (hadOpenSession)
                emitShadowEnd(attemptSession, 'unexpected_disconnect');
            if (daemon) {
                poisoned = true;
                await retireAdmissionDriver();
            }
            // The same bound as the driver cleanup; a stuck host finishes closing in the background.
            await within(closeShadowSession(), SHADOW_ADMISSION_CLEANUP_MS);
            target = 'host';
            open();
            logger.warn('shadow_desktop', {
                outcome: 'fallback',
                reason,
                message: error instanceof Error ? error.message : undefined,
            });
            return false;
        }
    }
    function clearShadowIdle() {
        if (shadowIdleTimer)
            clearTimeout(shadowIdleTimer);
        shadowIdleTimer = undefined;
        shadowIdleAt = undefined;
        publishShadowState();
    }
    function scheduleShadowIdle() {
        clearShadowIdle();
        if (closed || !shadowSession || shadowEnded || lease || operation || shadowTakenOver)
            return;
        const timeout = Math.max(shadowOptions?.idleTimeoutMs ?? SHADOW_IDLE_TIMEOUT_MS, shadowHoldUntil - Date.now());
        shadowIdleAt = Date.now() + timeout;
        shadowIdleTimer = setTimeout(() => {
            shadowIdleTimer = undefined;
            void retireIdleShadow();
        }, timeout);
        shadowIdleTimer.unref?.();
        publishShadowState();
    }
    async function retireIdleShadow() {
        // The user is working in the shadow desktop; logging it off would end their apps.
        if (shadowTakenOver || shadowTakeoverPending)
            return;
        if (closed || !shadowSession || lease || operation || starting || cleaning || shadowRetiring)
            return;
        shadowRetiring = (async () => {
            const idleSession = shadowSession;
            if (daemon && target === 'shadow')
                await retireRuntime();
            emitShadowEnd(idleSession, 'idle_logoff');
            await closeShadowSession('logged_off');
            logger.emit('info', 'shadow_desktop', { outcome: 'idle_logoff' });
        })()
            .catch((error) => {
            poison('idle_retire_failed', error);
        })
            .finally(() => {
            shadowRetiring = undefined;
        });
        await shadowRetiring;
    }
    /**
     * True when a new control session should try the shadow desktop again after a fallback. After
     * `SHADOW_RETRY_LIMIT` fast retries (60s cooldown) while the physical desktop is allowed,
     * later attempts use a 15-minute cooldown so a long-lived Desktop process can still recover
     * without stalling every conversation; when the physical desktop is turned off, every request
     * would be refused, so the 60s cooldown stays in force.
     */
    function shadowRetryDue() {
        if (!shadowOptions ||
            (target !== 'host' && fallbackReason !== 'shadow_setup_changed') ||
            !fallbackReason ||
            SHADOW_PERMANENT_REASONS.has(fallbackReason))
            return false;
        const cooldownMs = shadowRetries >= SHADOW_RETRY_LIMIT && readUseHostDesktopSync(options.dataDir)
            ? SHADOW_EXTENDED_RETRY_COOLDOWN_MS
            : SHADOW_RETRY_COOLDOWN_MS;
        return Date.now() - shadowFailedAt >= cooldownMs;
    }
    /**
     * Why this request must not run on the user's own desktop, or undefined when it may. Turned
     * off: refuse every reason, even one nobody can fix (Windows Home, a host that fails its
     * checks): the user chose to keep their own desktop untouched, and the switch stays visible to
     * turn back on. Never chosen: only a conversation the user watches stops for the setup card,
     * unless the user let this conversation use their desktop. A saved choice that cannot be read
     * counts as off.
     */
    function hostDesktopRefusal(request, reason) {
        const choice = readHostDesktopChoiceSync(options.dataDir, (cause) => logger.warn('shadow_desktop', { outcome: 'host_desktop_choice_unreadable', cause }));
        if (choice === false)
            return hostDesktopNotAllowedMessage(reason);
        if (choice === undefined &&
            request.interactive === true &&
            SHADOW_SETUP_REASONS.has(reason) &&
            !isHostDesktopAllowedForSessionSync(options.dataDir, request.sessionId))
            return hostDesktopSetupMessage(reason);
        return undefined;
    }
    /**
     * True when this request would be refused for a setup reason cached before the user could
     * change it outside the card: a company policy took effect, or Remote Desktop was turned on in
     * Windows settings. The card reads the live state and may offer only "Continue", so the cached
     * reason is checked again before every refusal, with no cooldown or limit. Requests that are
     * not refused (unattended turns, a conversation let through) keep the cached reason.
     */
    function setupRecheckDue(request) {
        return (!!shadowOptions &&
            target === 'host' &&
            !!fallbackReason &&
            SHADOW_PREFLIGHT_RECHECK_REASONS.has(fallbackReason) &&
            hostDesktopRefusal(request, fallbackReason) !== undefined);
    }
    /**
     * Whether this runtime start tries the shadow desktop. After a fallback only a counted retry
     * does, so a poisoned host runtime restart honours permanent reasons, cooldown and the limit.
     */
    function takeShadowAttempt() {
        const queued = shadowRetryQueued;
        shadowRetryQueued = false;
        return !!shadowOptions && (!fallbackReason || queued);
    }
    /** `retryFor` is the request about to take the lock; only then may the shadow desktop be retried. */
    async function prepareRuntime(retryFor) {
        open();
        clearShadowIdle();
        while (shadowRetiring)
            await shadowRetiring;
        open();
        const recheck = !!retryFor && !starting && setupRecheckDue(retryFor);
        if (retryFor && !starting && (recheck || shadowRetryDue())) {
            // Only before this request takes the lock: call() admits it only while no other request or
            // conversation holds the desktop, so the host daemon is idle and replaced by a shadow attempt.
            // A recheck is not counted: it must not use up the retries after a transient failure.
            if (!recheck)
                shadowRetries += 1;
            shadowRetryQueued = true;
            if (runtime)
                poisoned = true;
            logger.emit('info', 'shadow_desktop', {
                outcome: 'retry',
                ...(recheck ? { recheck: true } : { attempt: shadowRetries }),
                previousReason: fallbackReason,
            });
        }
        if (runtime && !poisoned && target === 'shadow' && (!shadowSession || shadowSession.closed))
            poison('shadow_session_closed');
        if (!starting) {
            starting = (async () => {
                if (runtime && !poisoned) {
                    try {
                        await daemon.check();
                        return;
                    }
                    catch (error) {
                        poison('check_failed', error);
                    }
                }
                if (daemon)
                    await retireRuntime();
                open();
                if (!reclaimed) {
                    reclaimed = true;
                    await reclaimOrphanDaemons();
                }
                open();
                component = await resolveComponent();
                open();
                await reclaimShadowRegistryOnce();
                open();
                if (takeShadowAttempt() && (await startShadowRuntime(component)))
                    return;
                target = 'host';
                if (component.embedded)
                    requireX11Display();
                daemon = await startOwnedDaemon(component, options.dataDir, options.ownerId);
                try {
                    open();
                    runtime = await createCuaDriverRuntime({
                        generation: ++generation,
                        endpoint: daemon.endpoint,
                        pid: daemon.pid,
                        embedded: daemon.embedded,
                        sdkRuntimeDirectory: options.sdkRuntimeDirectory,
                    });
                    open();
                }
                catch (error) {
                    poison('runtime_start_failed', error);
                    await retireRuntime();
                    throw error;
                }
            })().finally(() => {
                starting = undefined;
                if (target === 'shadow')
                    scheduleShadowIdle();
            });
        }
        await starting;
    }
    async function ensureReady() {
        open();
        // Public readiness must not replace a connection while native work is draining.
        while (operation || cleaning) {
            await operation?.catch(() => undefined);
            await cleaning;
            open();
        }
        if (lease?.released)
            await cleanupLease(lease);
        await prepareRuntime();
    }
    async function permissions(timeoutMs = PERMISSION_CHECK_TIMEOUT_MS) {
        if (process.platform === 'win32' || process.platform === 'linux')
            return permissionStatus({}, false);
        if (!runtime)
            return {
                supported: ['darwin', 'win32'].includes(process.platform),
                ready: false,
                accessibility: false,
                screenRecording: false,
                granted: false,
            };
        const checkedRuntime = runtime;
        try {
            const value = await withDriverDeadline(checkedRuntime.callTool('check_permissions', {
                session: 'permission-status',
            }), timeoutMs, () => new ComputerUseError('computer_timeout', `Computer Use permission check timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s.`, 'not_started'));
            if (runtime !== checkedRuntime)
                throw new ComputerUseError('computer_generation_mismatch', 'Permission status belongs to a retired connection.');
            return permissionStatus(structured(value) ?? {}, false);
        }
        catch (error) {
            if (runtime === checkedRuntime)
                poison('permission_status_failed', error, {
                    force: error instanceof ComputerUseError && error.code === 'computer_timeout',
                });
            throw error;
        }
    }
    function permissionStatus(status, probed) {
        // Windows and the Linux in-process driver have no per-app OS permission gate: the driver
        // either reaches the desktop session or every tool call fails. On Linux, requireX11Display
        // only proved DISPLAY is set before the native driver loaded; it did not prove the X server
        // is reachable. An unreachable one surfaces as driver errors on each tool call.
        if (process.platform === 'win32' || process.platform === 'linux')
            return {
                supported: true,
                ready: !!runtime,
                componentVersion: component?.manifest.version,
                accessibility: true,
                screenRecording: true,
                granted: true,
                captureReadiness: 'not_required',
                ...(shadowOptions ? { target, ...(fallbackReason ? { fallbackReason } : {}) } : {}),
            };
        const source = record(status.source);
        // host_bundle_id is only a label. The driver must report its real App attribution.
        const attributed = source?.attribution === 'driver-daemon' && source.bundle_id === component?.manifest.bundleId;
        const accessibility = attributed && status.accessibility === true;
        const screenRecording = attributed && status.screen_recording === true;
        const directCaptureStatus = typeof status.direct_capture_status === 'string'
            ? status.direct_capture_status
            : 'not_checked';
        const capturable = typeof status.screen_recording_capturable === 'boolean'
            ? status.screen_recording_capturable
            : null;
        const evidence = record(status.direct_capture_verification);
        const verifiedAt = typeof evidence?.verified_at === 'string' ? Date.parse(evidence.verified_at) : NaN;
        const verification = attributed &&
            evidence?.source === 'permissions_grant' &&
            evidence.bundle_id === component?.manifest.bundleId &&
            Number.isFinite(verifiedAt) &&
            verifiedAt > 0
            ? { source: 'permissions_grant', verifiedAt, bundleId: evidence.bundle_id }
            : undefined;
        // A negative/incomplete probe always overrides historical evidence, including persistence errors.
        const failed = capturable === false ||
            !['not_checked', 'ready'].includes(directCaptureStatus) ||
            status.direct_capture_error != null ||
            status.direct_capture_verification_error != null;
        const directCaptureRequired = isMacosDirectCaptureProbeSupported(component?.manifest.version);
        const live = probed && capturable === true && directCaptureStatus === 'ready';
        const previouslyVerified = !probed && capturable === null && directCaptureStatus === 'not_checked' && !!verification;
        const captureReady = attributed && !failed && (!directCaptureRequired || live || previouslyVerified);
        const granted = accessibility && screenRecording && captureReady;
        return {
            supported: true,
            ready: !!runtime,
            componentVersion: component?.manifest.version,
            accessibility,
            screenRecording,
            granted,
            screenRecordingCapturable: capturable,
            directCaptureStatus,
            directCaptureError: record(status.direct_capture_error),
            directCaptureVerificationError: record(status.direct_capture_verification_error),
            directCaptureVerification: verification,
            permissionSource: source,
            captureReadiness: !attributed || failed
                ? 'unavailable'
                : !directCaptureRequired
                    ? 'not_required'
                    : live
                        ? 'live'
                        : previouslyVerified
                            ? 'previously_verified'
                            : 'unverified',
            ...(!granted
                ? {
                    code: accessibility && screenRecording
                        ? 'computer_capture_verification_required'
                        : 'computer_permission_required',
                    message: 'Use the trusted MiniMax Computer Use setup entry to grant system permissions and verify direct capture.',
                }
                : {}),
        };
    }
    async function getStatus() {
        try {
            open();
            await ensureReady();
            return await permissions();
        }
        catch (error) {
            const known = error instanceof ComputerUseError;
            const rawCause = known ? undefined : cuaErrorCode(error);
            const causeCode = rawCause && /^[A-Za-z0-9_]{1,64}$/.test(rawCause) ? rawCause : undefined;
            return {
                supported: ['darwin', 'win32', 'linux'].includes(process.platform),
                ready: false,
                accessibility: false,
                screenRecording: false,
                granted: false,
                code: known ? error.code : 'computer_component_unavailable',
                ...(causeCode ? { causeCode } : {}),
                message: known ? error.message : 'Computer Use component is unavailable.',
            };
        }
    }
    function release(sessionId, turnId) {
        admissionRevision++;
        if (sessionId && turnId)
            endedTurns.add(JSON.stringify([sessionId, turnId]));
        const active = lease;
        if (active &&
            (!sessionId || active.sessionId === sessionId) &&
            (!turnId || active.turnId === turnId)) {
            if (active.turnId)
                endedTurns.add(JSON.stringify([active.sessionId, active.turnId]));
            active.released = true;
            active.controller.abort();
            if (!operation)
                void cleanupLease(active).catch((error) => {
                    poison('lease_cleanup_failed', error);
                });
        }
        notify(() => options.onRelease?.(sessionId, turnId));
    }
    async function cleanupLease(active) {
        if (cleaning)
            return cleaning;
        cleaning = (async () => {
            // Reserve cleanup before waiting; readiness must finish replacing the connection first.
            await starting?.catch(() => undefined);
            if (!active.lock) {
                if (lease === active)
                    lease = undefined;
                return;
            }
            if (poisoned) {
                // A transport error can precede completion. Only confirmed owned-daemon exit releases the desktop.
                await retireRuntime();
            }
            else if (runtime) {
                let cause;
                let failure;
                try {
                    const ended = await withDriverDeadline(runtime.callTool('end_session', { session: active.sessionId }), END_SESSION_TIMEOUT_MS, () => new ComputerUseError('computer_timeout', 'Computer Use session cleanup timed out.', 'unknown'));
                    if (record(ended)?.isError)
                        cause = 'end_session_refused';
                }
                catch (error) {
                    cause = 'end_session_failed';
                    failure = error;
                }
                if (cause) {
                    poison(cause, failure, {
                        force: failure instanceof ComputerUseError && failure.code === 'computer_timeout',
                    });
                    await retireRuntime();
                }
            }
            await active.lock.release();
            if (lease === active)
                lease = undefined;
            notify(() => options.onRelease?.(active.sessionId, active.turnId));
        })().finally(() => {
            cleaning = undefined;
            if (target === 'shadow')
                scheduleShadowIdle();
        });
        return cleaning;
    }
    async function acquireLock(request, lockTarget) {
        const context = { sessionId: request.sessionId, turnId: request.turnId };
        let lock;
        try {
            lock = await acquireDesktopLock(desktopLockRoot(), options.ownerId, {
                stopOrphanDaemon,
                target: lockTarget,
            });
        }
        catch (error) {
            if (error instanceof ComputerUseError && error.code === 'computer_busy')
                logger.warn('lease_busy', { ...context, errorCode: error.code, reason: error.message });
            throw error;
        }
        if (lock.recovered) {
            // The previous owner's interrupted action is never replayed; the desktop must be re-read.
            observationRequired = true;
            observedSessions.clear();
            logger.warn('lease_recover', {
                ...context,
                previousOwnerId: lock.recovered.ownerId,
                previousPid: lock.recovered.pid,
                heldMs: lock.recovered.heldMs,
                daemonStopped: lock.recovered.daemonStopped,
            });
        }
        return lock;
    }
    async function call(request, signal) {
        open();
        if (!request.sessionId.trim() ||
            endedTurns.has(JSON.stringify([request.sessionId, request.turnId]))) {
            throw new ComputerUseError('computer_aborted', 'Computer Use was stopped for this turn. Do not call computer_* tools again in this turn; tell the user what was done and what remains.');
        }
        signal?.throwIfAborted();
        if (!operation && !cleaning && lease?.released) {
            // A previous stop may have failed. Retry only cleanup, then recheck admission
            // before accepting this new request; never replay the uncertain operation.
            const cleanupRevision = admissionRevision;
            const cleanup = cleanupLease(lease);
            await (signal ? abortableWait(cleanup, signal, () => false) : cleanup);
            if (cleanupRevision !== admissionRevision)
                throw new ComputerUseError('computer_aborted', 'Request admission was revoked.');
            return call(request, signal);
        }
        if (operation ||
            cleaning ||
            lease?.released ||
            (lease && (lease.sessionId !== request.sessionId || lease.leaseId !== request.leaseId))) {
            throw new ComputerUseError('computer_busy', 'Another request/control session owns the desktop.');
        }
        const requestId = request.requestId?.trim() ? request.requestId : randomUUID();
        if (acceptedRequestIds.has(requestId))
            throw new ComputerUseError('computer_request_replayed', 'Request was already admitted; observe again instead of replaying input.', 'unknown');
        acceptedRequestIds.add(requestId);
        const active = (lease ??= {
            sessionId: request.sessionId,
            turnId: request.turnId,
            leaseId: request.leaseId,
            controller: new AbortController(),
            released: false,
        });
        active.turnId = request.turnId;
        const revision = admissionRevision;
        const requestSignal = signal
            ? AbortSignal.any([signal, active.controller.signal])
            : active.controller.signal;
        let envelope = { ...request, version: 1, requestId, generation };
        let dispatched = false;
        let cleanupAttempted = false;
        const abort = () => release(request.sessionId, request.turnId);
        // Set once the mapped input is about to be sent; a takeover then stops every later dispatch.
        let sendingInput = false;
        let inputSent = false;
        const assertNotTakenOver = () => {
            if (active.lockTarget === 'shadow' &&
                (shadowTakenOver || shadowTakeoverPending) &&
                !isObservation(request.kind))
                throw new ComputerUseError('computer_user_takeover', 'The user has taken over the Computer Use desktop. Do not send input until the user hands it back; then inspect the desktop again.', inputSent ? 'unknown' : 'not_started');
        };
        requestSignal.addEventListener('abort', abort, { once: true });
        const work = (async () => {
            try {
                clearShadowIdle();
                let callPrepareDurationMs = 0;
                if (!active.lock) {
                    // The shadow desktop has its own lock; the target is only known once the runtime runs.
                    if (shadowOptions) {
                        const prepareStartedAt = Date.now();
                        await prepareRuntime(request);
                        callPrepareDurationMs = Math.max(0, Date.now() - prepareStartedAt);
                    }
                    requestSignal.throwIfAborted();
                    active.lockTarget = target;
                    active.lock = await acquireLock(request, target);
                    if (target === 'shadow') {
                        // A new control session answers any waiting takeover prompt.
                        shadowHoldUntil = 0;
                        shadowOwner = request.sessionId;
                        const currentShadow = activeShadowSession();
                        const entry = currentShadow ? shadowTelemetryRecords.get(currentShadow) : undefined;
                        if (entry)
                            entry.lastSessionId = request.sessionId;
                        publishShadowState();
                    }
                }
                requestSignal.throwIfAborted();
                await prepareRuntime();
                if (active.lockTarget !== target)
                    throw new ComputerUseError('computer_target_changed', 'The Computer Use desktop changed. Inspect the desktop again before sending input; prior actions were not replayed.');
                // With the setting turned off, nothing (not even a screenshot) runs on the user's own desktop.
                // An in-flight rearm() reserves 'shadow_setup_changed' for the next control session, while
                // this request still answers to why its own shadow attempt could not run.
                const admissionReason = fallbackReason === 'shadow_setup_changed'
                    ? (lastShadowFailureReason ?? fallbackReason)
                    : fallbackReason;
                const refusal = shadowOptions && active.lockTarget !== 'shadow' && admissionReason
                    ? hostDesktopRefusal(request, admissionReason)
                    : undefined;
                if (shadowOptions && !active.admissionReported) {
                    active.admissionReported = true;
                    const targetDesktop = active.lockTarget === 'shadow' ? 'shadow' : refusal ? 'refused' : 'host';
                    let reused = false;
                    let durationMs = callPrepareDurationMs;
                    if (targetDesktop === 'shadow') {
                        const currentShadow = activeShadowSession();
                        const entry = currentShadow ? shadowTelemetryRecords.get(currentShadow) : undefined;
                        if (entry && entry.unconsumedColdDurationMs !== undefined) {
                            durationMs = entry.unconsumedColdDurationMs;
                            entry.unconsumedColdDurationMs = undefined;
                            reused = false;
                        }
                        else {
                            durationMs = 0;
                            reused = true;
                        }
                    }
                    emitShadowTelemetry({
                        stage: 'admission',
                        sessionId: request.sessionId,
                        interactive: request.interactive === true,
                        targetDesktop,
                        resultType: targetDesktop === 'shadow' ? '1' : '0',
                        fallbackReason: targetDesktop === 'shadow' ? 'none' : (admissionReason ?? 'other'),
                        reused,
                        durationMs,
                    });
                }
                if (refusal) {
                    // The refusal explains the reason; a later run on the user's desktop need not repeat it.
                    toldFallbacks.add(JSON.stringify([request.sessionId, admissionReason]));
                    throw new ComputerUseError('computer_host_desktop_not_allowed', refusal);
                }
                // An embedded driver has no separate process to reclaim: the host exit is the proof.
                await active.lock.recordDaemon(daemon && !daemon.embedded ? { pid: daemon.pid, endpoint: daemon.endpoint } : undefined);
                envelope = { ...envelope, generation };
                requestSignal.throwIfAborted();
                if (revision !== admissionRevision)
                    throw new ComputerUseError('computer_aborted', 'Request admission was revoked.');
                const callTimeoutMs = resolveCallTimeoutMs(request, options.callTimeoutMs);
                const abortDrainMs = options.abortDrainTimeoutMs ?? ABORT_DRAIN_TIMEOUT_MS;
                const startedAt = Date.now();
                const operationRuntime = runtime;
                let currentTool;
                let foregroundStarted = false;
                let callTimeoutLogged = false;
                const deadlineController = new AbortController();
                const executionSignal = AbortSignal.any([requestSignal, deadlineController.signal]);
                let callTimer;
                let drainTimer;
                let onAbortDrain;
                const deadline = new Promise((_, rejectDeadline) => {
                    callTimer = setTimeout(() => {
                        callTimeoutLogged = true;
                        const durationMs = Date.now() - startedAt;
                        const timeoutError = new ComputerUseError('computer_timeout', `Computer Use ${request.kind} timed out after ${Math.max(1, Math.round(callTimeoutMs / 1000))}s.`, dispatched ? 'unknown' : 'not_started');
                        logger.warn('call_timeout', {
                            sessionId: request.sessionId,
                            turnId: request.turnId,
                            requestId: envelope.requestId,
                            kind: request.kind,
                            ...(currentTool ? { tool: currentTool } : {}),
                            target,
                            generation,
                            timeoutMs: callTimeoutMs,
                            durationMs,
                            driverDispatched: currentTool !== undefined || dispatched,
                        });
                        // Only a call the driver took can be stuck in the native SDK. A host reader or
                        // presentation callback that hangs must not retire a healthy daemon.
                        if ((currentTool !== undefined || dispatched) && runtime === operationRuntime)
                            poison('call_timeout', timeoutError, {
                                ...(currentTool ? { tool: currentTool } : {}),
                                force: true,
                            });
                        deadlineController.abort(timeoutError);
                        rejectDeadline(timeoutError);
                    }, callTimeoutMs);
                    onAbortDrain = () => {
                        if (drainTimer)
                            return;
                        const remainingMs = Math.max(0, startedAt + callTimeoutMs - Date.now());
                        const waitMs = Math.min(abortDrainMs, remainingMs);
                        drainTimer = setTimeout(() => {
                            const drainError = new ComputerUseError('computer_aborted', 'Cancelled Computer Use operation did not drain in time; retiring driver.', dispatched ? 'unknown' : 'not_started');
                            if ((currentTool !== undefined || dispatched) && runtime === operationRuntime) {
                                callTimeoutLogged = true;
                                logger.warn('call_timeout', {
                                    sessionId: request.sessionId,
                                    turnId: request.turnId,
                                    requestId: envelope.requestId,
                                    kind: request.kind,
                                    ...(currentTool ? { tool: currentTool } : {}),
                                    target,
                                    generation,
                                    timeoutMs: waitMs,
                                    durationMs: Date.now() - startedAt,
                                    aborted: true,
                                });
                                poison('abort_drain_timeout', drainError, {
                                    ...(currentTool ? { tool: currentTool } : {}),
                                    force: true,
                                });
                            }
                            deadlineController.abort(drainError);
                            rejectDeadline(drainError);
                        }, waitMs);
                    };
                    requestSignal.addEventListener('abort', onAbortDrain, { once: true });
                });
                const executeBounded = (async () => {
                    const permTimeoutMs = Math.min(PERMISSION_CHECK_TIMEOUT_MS, callTimeoutMs);
                    let status;
                    currentTool = 'check_permissions';
                    try {
                        status = await permissions(permTimeoutMs);
                    }
                    catch (error) {
                        if (!callTimeoutLogged &&
                            error instanceof ComputerUseError &&
                            error.code === 'computer_timeout') {
                            callTimeoutLogged = true;
                            logger.warn('call_timeout', {
                                sessionId: request.sessionId,
                                turnId: request.turnId,
                                requestId: envelope.requestId,
                                kind: request.kind,
                                tool: 'check_permissions',
                                target,
                                generation,
                                timeoutMs: permTimeoutMs,
                                durationMs: Date.now() - startedAt,
                            });
                        }
                        throw error;
                    }
                    finally {
                        if (currentTool === 'check_permissions')
                            currentTool = undefined;
                    }
                    if (!status.granted)
                        throw new ComputerUseError(status.code ?? 'computer_permission_required', status.message ??
                            'Grant system permissions to the standalone MiniMax Computer Use App.');
                    // Takeover first: while the user holds the desktop, observing again does not help.
                    assertNotTakenOver();
                    if ((generation > 1 || observationRequired) &&
                        !isObservation(request.kind) &&
                        !observedSessions.has(request.sessionId))
                        throw new ComputerUseError('computer_observation_required', 'The Computer Use connection was restored. Inspect the desktop or exact window again before sending input; prior actions were not replayed.');
                    executionSignal.throwIfAborted();
                    // Wrapper marks *every* dispatch, including target inventory and launch observation.
                    // A rejected SDK wait gives no native completion proof and poisons this connection.
                    const checkedRuntime = {
                        generation: operationRuntime.generation,
                        driverVersion: operationRuntime.driverVersion,
                        shutdown: () => operationRuntime.shutdown(),
                        async callTool(name, args, currentSignal) {
                            currentSignal?.throwIfAborted();
                            if (runtime !== operationRuntime)
                                throw new ComputerUseError('computer_generation_mismatch', 'Observe again using the current Computer Use connection.');
                            if (sendingInput) {
                                assertNotTakenOver();
                                inputSent = true;
                            }
                            dispatched = true;
                            currentTool = name;
                            try {
                                return await operationRuntime.callTool(name, args, currentSignal, envelope.sessionTitle);
                            }
                            catch (error) {
                                // Only locally proven cancellation is safe; SDK rejection still has unknown drain.
                                if (runtime === operationRuntime && !(error instanceof CuaLocalAbortError))
                                    poison('call_failed', error, { tool: name });
                                throw error;
                            }
                            finally {
                                if (currentTool === name)
                                    currentTool = undefined;
                            }
                        },
                    };
                    const mapped = request.kind === 'display_list'
                        ? undefined
                        : await mapRequestToCuaTool(checkedRuntime, envelope, executionSignal);
                    const presentation = {
                        runtime: checkedRuntime,
                        request: envelope,
                        payload: mapped?.payload ?? {},
                        signal: executionSignal,
                    };
                    if (options.onMapped) {
                        try {
                            await options.onMapped(presentation);
                        }
                        catch {
                            /* Optional presentation. */
                        }
                    }
                    executionSignal.throwIfAborted();
                    if (poisoned)
                        throw new ComputerUseError('computer_driver_error', 'Presentation observed a broken driver connection.', 'unknown');
                    // The user may have taken over while the target was being resolved.
                    assertNotTakenOver();
                    sendingInput = true;
                    // The shadow desktop is invisible: handing the physical screen over (minimizing the
                    // app, the supervision overlay) would disturb the user without showing the action.
                    const foreground = active.lockTarget !== 'shadow' &&
                        isForegroundOperation(request.kind, presentation.payload);
                    notify(() => options.onActivityChange?.(1));
                    if (foreground) {
                        foregroundStarted = true;
                        notify(() => options.onOperation?.(envelope));
                    }
                    let result;
                    try {
                        if (mapped)
                            result = await callCuaToolWithDeliveryMode(checkedRuntime, mapped.name, mapped.payload, executionSignal);
                        else if (active.lockTarget === 'shadow')
                            result = await readShadowDisplays(executionSignal);
                        else {
                            if (!options.readDisplays)
                                throw new ComputerUseError('computer_display_observation_unavailable', 'Full display inventory requires a trusted host display reader.');
                            result = await options.readDisplays(executionSignal);
                        }
                    }
                    finally {
                        if (foregroundStarted) {
                            foregroundStarted = false;
                            notify(() => options.onOperationFinished?.(envelope));
                        }
                    }
                    const foregroundChange = mapped ? cuaForegroundChange(result) : undefined;
                    if (mapped && foregroundChange)
                        // The user's frontmost app changed: the focus-preservation signal to track.
                        logger.warn('action_result', {
                            sessionId: request.sessionId,
                            turnId: request.turnId,
                            requestId: envelope.requestId,
                            tool: mapped.name,
                            deliveryMode: mapped.payload.delivery_mode === 'foreground' ? 'foreground' : 'background',
                            outcome: 'foreground_changed',
                            foregroundChange,
                        });
                    executionSignal.throwIfAborted();
                    if (options.onResult) {
                        try {
                            await options.onResult({ ...presentation, result });
                        }
                        catch {
                            /* Optional presentation. */
                        }
                    }
                    executionSignal.throwIfAborted();
                    if (poisoned)
                        throw new ComputerUseError('computer_driver_error', 'Presentation observed a broken driver connection.', 'unknown');
                    if (request.kind === 'app_launch')
                        result = await observeLaunchedWindows({
                            runtime: checkedRuntime,
                            request: envelope,
                            result,
                            signal: executionSignal,
                            logger,
                        });
                    if (request.kind === 'app_launch' && active.lockTarget === 'shadow')
                        await refuseShadowHandoff({ ...envelope.payload, ...presentation.payload }, result, executionSignal, { runtime: checkedRuntime, sessionId: envelope.sessionId });
                    if (['app_state', 'desktop_state'].includes(request.kind) && !record(result)?.isError) {
                        observedSessions.add(request.sessionId);
                    }
                    const normalized = normalizeCuaResult(envelope, result);
                    const marked = record(normalized);
                    // Lets the runtime tell the model it works on the background desktop (sign-in handoff).
                    if (active.lockTarget === 'shadow' && marked)
                        return { ...marked, shadowDesktop: true };
                    // Once per reason in each conversation: the runtime tells the model why this runs on the
                    // user's own desktop, so the user is never surprised by it.
                    const reason = fallbackReason === 'shadow_setup_changed' ? lastShadowFailureReason : fallbackReason;
                    const told = reason && JSON.stringify([request.sessionId, reason]);
                    if (marked &&
                        shadowOptions &&
                        reason &&
                        told &&
                        reason !== 'shadow_setup_changed' &&
                        ['app_state', 'desktop_state'].includes(request.kind) &&
                        !record(result)?.isError &&
                        !toldFallbacks.has(told)) {
                        toldFallbacks.add(told);
                        return {
                            ...marked,
                            hostDesktopFallback: reason,
                            hostDesktopFallbackWords: shadowFallbackWords(reason),
                        };
                    }
                    return normalized;
                })();
                void executeBounded.catch(() => undefined);
                try {
                    return await Promise.race([executeBounded, deadline]);
                }
                finally {
                    clearTimeout(callTimer);
                    clearTimeout(drainTimer);
                    if (onAbortDrain)
                        requestSignal.removeEventListener('abort', onAbortDrain);
                    if (foregroundStarted) {
                        foregroundStarted = false;
                        notify(() => options.onOperationFinished?.(envelope));
                    }
                }
            }
            catch (error) {
                // Failed setup/permissions must not leave an unusable lease blocking trusted setup.
                active.released = true;
                if (error instanceof ComputerUseError)
                    throw error;
                const message = error instanceof Error ? error.message : 'Computer Use failed.';
                throw new ComputerUseError(requestSignal.aborted
                    ? 'computer_aborted'
                    : (/^computer_[a-z0-9_]+/.exec(message)?.[0] ?? 'computer_driver_error'), message, dispatched ? 'unknown' : 'not_started');
            }
            finally {
                requestSignal.removeEventListener('abort', abort);
                notify(() => options.onActivityChange?.(0));
                if (active.released) {
                    cleanupAttempted = true;
                    await cleanupLease(active);
                }
            }
        })();
        operation = work;
        void work
            .finally(async () => {
            if (operation === work)
                operation = undefined;
            // A release can arrive after work's own finally but before this drain continuation.
            if (!cleanupAttempted && active.released && lease === active)
                await cleanupLease(active);
            // cleanupLease ran while this operation was still current, so it could not start the
            // idle countdown; do it once the operation has drained (cancelled or failed requests too).
            if (target === 'shadow' && !operation)
                scheduleShadowIdle();
        })
            .catch(() => undefined);
        return abortableWait(work, requestSignal, () => dispatched);
    }
    return {
        ensureReady,
        call,
        release,
        getStatus,
        async requestPermissions() {
            open();
            if (operation || lease || cleaning)
                throw new ComputerUseError('computer_busy', 'Finish computer control before changing system permissions.');
            component ??= await resolveComponent();
            if (component.embedded)
                requireX11Display();
            const result = await requestComponentPermissions(component);
            // Permissions are checked again in the daemon immediately before every product request.
            return permissionStatus(result, true);
        },
        ...(shadowOptions ? { shadow } : {}),
        close() {
            if (closing)
                return closing;
            closed = true;
            release();
            closing = (async () => {
                await starting?.catch(() => undefined);
                await operation?.catch(() => undefined);
                await cleaning;
                if (lease) {
                    lease.released = true;
                    await cleanupLease(lease);
                }
                clearShadowIdle();
                await shadowRetiring;
                try {
                    if (daemon?.embedded && runtime)
                        await shutdownEmbeddedRuntime(runtime);
                    else
                        await runtime?.shutdown();
                }
                finally {
                    try {
                        await daemon?.stop();
                    }
                    finally {
                        emitShadowEnd(shadowSession, 'app_quit');
                        await closeShadowSession();
                    }
                }
            })();
            return closing;
        },
    };
}
function isObservation(kind) {
    return [
        'app_list',
        'window_list',
        'display_list',
        'desktop_state',
        'app_state',
        'verify_state',
    ].includes(kind);
}
/**
 * The Linux in-process driver is X11-only (libX11/XTest). Before the native SDK loads, require
 * DISPLAY to be set, so a host with no X11 session reports a precise code instead of a
 * missing-library failure. This does not connect to the X server: a DISPLAY whose server is not
 * running or no longer reachable passes here and surfaces as driver errors on each tool call.
 * A bare WAYLAND_DISPLAY is not enough: X11 capture and XTest need DISPLAY.
 */
function requireX11Display() {
    if (process.env.DISPLAY?.trim())
        return;
    throw new ComputerUseError('computer_display_unavailable', process.env.WAYLAND_DISPLAY?.trim()
        ? 'Linux Computer Use needs X11: start MCode in an X11 session, or one with XWayland DISPLAY set.'
        : 'No graphical session: start MCode from an X11 desktop session with DISPLAY set.');
}
function isForegroundOperation(kind, payload) {
    if (isObservation(kind))
        return false;
    // macOS launches apps in the background and drives menus through AX, so
    // neither needs the host window out of the way.
    const foregroundKinds = process.platform === 'darwin'
        ? ['app_activate']
        : ['app_activate', 'app_launch', 'secondary_action'];
    return (foregroundKinds.includes(kind) ||
        payload.delivery_mode === 'foreground' ||
        record(payload.target)?.kind === 'desktop');
}
function notify(callback) {
    try {
        callback();
    }
    catch {
        /* Presentation cannot affect control ownership. */
    }
}
function abortableWait(work, signal, dispatched) {
    return new Promise((resolve, reject) => {
        const abort = () => reject(new ComputerUseError('computer_aborted', 'Request wait cancelled; native work is draining and will not be replayed.', dispatched() ? 'unknown' : 'not_started'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted)
            abort();
        void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}
//# sourceMappingURL=client.js.map