import { access } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveProfileDataDir } from '../component.js';
import { ComputerUseError, record } from '../contracts.js';
import { privateDirectory, processAlive } from '../desktop-lock.js';
import { ShadowHostError, hasShadowRegistryBackup, restoreShadowRegistry, shadowBackupDirectories, startShadowHost, } from './host.js';
import { shadowLaunchFailureReason } from './protocol.js';
export { ShadowHostError, checkShadowSupport, clearShadowCredentials, enableShadowChildSessions, readShadowAccountInfo, saveShadowCredentials, shadowAuthError, } from './host.js';
export { detectShadowLaunchConflict, shadowLaunchedProcess, } from './launch-conflict.js';
export class ShadowDesktopUnavailable extends Error {
    reason;
    name = 'ShadowDesktopUnavailable';
    constructor(
    /** Stable fallback reason reported with the physical-desktop fallback. */
    reason, message) {
        super(`${reason}: ${message}`);
        this.reason = reason;
    }
}
export async function shadowStateDirectory(dataDir) {
    return path.join(await resolveProfileDataDir(dataDir), 'shadow-desktop');
}
/**
 * Restores the registry values a crashed host left behind; a no-op without a backup. The host is
 * resolved only when a backup exists, so app start can call this without installing it.
 */
export async function reclaimShadowRegistry(executable, dataDir) {
    if (process.platform !== 'win32')
        return 'none';
    const stateDir = await shadowStateDirectory(dataDir);
    if (!(await hasShadowRegistryBackup(shadowBackupDirectories(stateDir))))
        return 'none';
    const resolved = typeof executable === 'function' ? await executable() : executable;
    if (!resolved || !(await exists(resolved)))
        return 'unavailable';
    return restoreShadowRegistry(resolved, stateDir);
}
export async function openShadowSession(input) {
    if (process.platform !== 'win32')
        throw new ShadowDesktopUnavailable('shadow_unsupported', 'Shadow desktop requires Windows.');
    const executable = input.hostExecutable;
    if (!executable || !(await exists(executable)))
        throw new ShadowDesktopUnavailable('shadow_host_missing', 'No verified ShadowDesktopHost is installed for this product build.');
    const stateDir = await shadowStateDirectory(input.dataDir);
    await privateDirectory(stateDir);
    let host;
    try {
        host = input.startHost
            ? await input.startHost()
            : await startShadowHost({
                executable,
                stateDir,
                logFile: path.join(stateDir, 'host.log'),
                width: input.options.width,
                height: input.options.height,
                title: input.options.title,
                credTarget: input.options.credTarget,
            });
    }
    catch (error) {
        throw unavailable(error);
    }
    let closed = false;
    try {
        const state = await host.waitConnected(input.options.connectTimeoutMs ?? 20_000);
        const session = state.child;
        let reconnecting = false;
        const shadow = {
            host,
            session,
            get closed() {
                return closed || host.exited;
            },
            launcher: () => shadowLauncher(host, session),
            async close() {
                if (closed && host.exited)
                    return;
                closed = true;
                await host.logoff().catch(() => undefined);
                await host.quit();
            },
        };
        host.onEvent((event) => {
            if (event.name === 'exit') {
                const requested = closed;
                closed = true;
                if (!requested)
                    input.logger.warn('shadow_desktop', { outcome: 'host_exit', exitCode: event.code ?? -1 });
                return;
            }
            if (event.name !== 'state' || closed)
                return;
            if (event.state.auth === 'required' || event.state.auth === 'rejected') {
                // Single-strike circuit breaker also governs reconnects: stop retrying and close the
                // host so an expired or wrong saved password cannot repeat sign-in attempts.
                input.logger.warn('shadow_desktop', {
                    outcome: 'reconnect_auth_failed',
                    auth: event.state.auth,
                    reason: event.state.reason,
                });
                void shadow.close().catch(() => undefined);
                return;
            }
            if (reconnecting)
                return;
            if (event.state.connected === 0) {
                // The child session and its apps survive a disconnect; reconnecting resumes them.
                reconnecting = true;
                input.logger.warn('shadow_desktop', { outcome: 'reconnect', reason: event.state.reason });
                void host
                    .connect()
                    .catch((error) => {
                    // Its own child ended and another product's child took the slot, or the host
                    // latched an authentication failure: never attach or retry.
                    if (error instanceof ShadowHostError &&
                        (error.code === 'child_session_foreign' ||
                            error.code === 'shadow_credentials_required' ||
                            error.code === 'shadow_credentials_rejected')) {
                        input.logger.warn('shadow_desktop', { outcome: error.code });
                        void shadow.close().catch(() => undefined);
                    }
                })
                    .finally(() => {
                    reconnecting = false;
                });
            }
        });
        return shadow;
    }
    catch (error) {
        closed = true;
        await host.logoff().catch(() => undefined);
        await host.quit().catch(() => undefined);
        throw unavailable(error);
    }
}
function shadowLauncher(host, session) {
    return async (executable, args) => {
        let launched;
        try {
            launched = await host.launch(executable, args, path.dirname(executable));
        }
        catch (error) {
            throw new ShadowDesktopUnavailable(shadowLaunchFailureReason(error instanceof ShadowHostError ? error.code : undefined, error instanceof ShadowHostError ? error.message : undefined), error instanceof Error ? error.message : 'Driver launch failed.');
        }
        if (launched !== session)
            throw new ShadowDesktopUnavailable('shadow_identity_mismatch', 'Driver started in another session.');
        return {
            failed: () => host.exited,
            async verify(pid) {
                // The scheduled task engine PID is not the driver PID; the PID file is the only link,
                // so it must also resolve to this child session before the endpoint is trusted.
                await verifyShadowDriverSession(host, session, pid);
            },
            abort() {
                // A stray driver ends with the child session; nothing outside it is ever signalled.
            },
        };
    };
}
/**
 * Attributes the driver PID to the child session. A lookup that fails (the host timed out or
 * exited, or the driver already ended) proves nothing about identity: it is a start failure the
 * next control session may retry, never the permanent mismatch that skips consent.
 */
export async function verifyShadowDriverSession(host, session, pid) {
    let actual;
    try {
        actual = await host.sessionOf(pid);
    }
    catch {
        throw new ComputerUseError('computer_component_start_failed', 'The driver session could not be checked.');
    }
    if (actual !== session)
        throw new ComputerUseError('computer_component_identity_mismatch', 'Driver PID is not running in the shadow desktop session.');
}
/**
 * Admission check: a full-desktop capture must succeed before the shadow desktop is used.
 * Capture fails for a few seconds after the child session logon (BitBlt invalid handle), so
 * this read-only observation is repeated until the deadline; no input is ever sent here.
 */
export async function probeShadowCapture(runtime, options = {}) {
    const session = 'shadow-desktop-probe';
    const deadline = Date.now() + (options.timeoutMs ?? 15_000);
    try {
        for (;;) {
            const result = record(await runtime.callTool('get_desktop_state', { session }));
            if (result && !result.isError)
                return;
            if (Date.now() >= deadline)
                throw new ShadowDesktopUnavailable('shadow_capture_failed', typeof result?.text === 'string' ? result.text : 'Shadow desktop capture failed.');
            await delay(options.intervalMs ?? 500);
        }
    }
    finally {
        await runtime.callTool('end_session', { session }).catch(() => undefined);
    }
}
/** Waits for a PID that the child session logoff is ending. */
export async function waitProcessExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (processAlive(pid)) {
        if (Date.now() > deadline)
            return false;
        await delay(100);
    }
    return true;
}
/** Maps any shadow start failure to a stable fallback reason. */
export function shadowFallbackReason(error) {
    if (error instanceof ShadowDesktopUnavailable)
        return error.reason;
    if (error instanceof ShadowHostError)
        return error.code.startsWith('shadow_') ? error.code : 'shadow_launch_failed';
    if (error instanceof ComputerUseError) {
        if (error.code === 'computer_component_identity_mismatch')
            return 'shadow_identity_mismatch';
        if (error.code.startsWith('computer_component_start'))
            return 'shadow_launch_failed';
    }
    return 'shadow_unavailable';
}
function unavailable(error) {
    if (error instanceof ShadowDesktopUnavailable)
        return error;
    return new ShadowDesktopUnavailable(shadowFallbackReason(error), error instanceof Error ? error.message : 'Shadow desktop is unavailable.');
}
async function exists(file) {
    try {
        await access(file);
        return true;
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=index.js.map