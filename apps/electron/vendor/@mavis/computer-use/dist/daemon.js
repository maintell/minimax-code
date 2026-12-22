import { execFileSync, spawn } from 'node:child_process';
import { lstat, readFile, readdir, mkdtemp, open, rm, unlink, realpath, writeFile, } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, resolveProfileDataDir } from './component.js';
import { privateDirectory, processAlive as alive } from './desktop-lock.js';
import { daemonControl, validateDaemonMetadata } from './daemon-control.js';
import { ComputerUseError, record, structured } from './contracts.js';
import { assertComputerUseOsSupported, isMacosDirectCaptureProbeSupported } from './os-support.js';
/**
 * How long an owned driver gets to confirm drain: the standalone daemon's exit after its stop
 * request, and the in-process driver's own shutdown.
 */
export const DAEMON_STOP_TIMEOUT_MS = 35_000;
export const DAEMON_FORCE_STOP_GRACE_MS = 2_000;
export const DAEMON_FORCE_KILL_TIMEOUT_MS = 5_000;
export const DEFAULT_DAEMON_START_TIMEOUT_MS = 15_000;
const FORCE_KILLABLE_STOP_ERRORS = new Set([
    'computer_channel_timeout',
    'computer_stop_unconfirmed',
    'ENOENT',
    'ECONNREFUSED',
    'EPIPE',
    'ECONNRESET',
    'computer_channel_closed',
]);
const STARTUP_TRANSIENT_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'EBUSY', 'EAGAIN']);
const ABORT_EXIT_GRACE_MS = 500;
const ABORT_EXIT_POLL_MS = 25;
/**
 * Inherited grants, policy overrides, embedding identity, or global endpoint selection.
 * Keep all three sites in sync (`cleanEnvironment()`, `startEmbeddedDaemon()`, and
 * `PrepareDriverEnvironment()` in `native/shadow-desktop-host/ShadowDesktopHost.cpp`):
 * Windows env names are case-insensitive so `CUA_*` is matched case-insensitively there,
 * POSIX keeps exact case-sensitive `CUA_*` matching, and all force `CUA_TELEMETRY_ENABLED=0`.
 */
const DRIVER_OVERRIDE_PREFIX = 'CUA_';
/** Forced over any inherited value wherever the driver runs. */
const CUA_TELEMETRY_OFF = { CUA_TELEMETRY_ENABLED: '0' };
function isDriverOverrideKey(key, platform = process.platform) {
    return platform === 'win32'
        ? key.toUpperCase().startsWith(DRIVER_OVERRIDE_PREFIX)
        : key.startsWith(DRIVER_OVERRIDE_PREFIX);
}
/**
 * Linux runs the pinned driver inside this process (`CuaDriver.create()`), so there is
 * no branded binary to spawn, no socket and no PID file. The owner still exists so the
 * client's drain and reclaim invariants keep one shape: `stop()` is a no-op because the
 * runtime's own `shutdown()` is the only drain proof an in-process driver can give.
 */
function startEmbeddedDaemon() {
    // Both driver placements admit the same environment: the standalone daemon is spawned
    // without driver overrides and with telemetry off (cleanEnvironment). An in-process driver
    // reads this process's environment instead: refuse any override, and force the same
    // telemetry-off value before the native SDK loads.
    const inherited = Object.keys(process.env).filter((key) => isDriverOverrideKey(key, 'linux') && !(key in CUA_TELEMETRY_OFF));
    if (inherited.length)
        throw new ComputerUseError('computer_permission_mode_invalid', `Unset ${inherited.sort().join(', ')}: driver overrides are not admitted for in-process Computer Use.`);
    Object.assign(process.env, CUA_TELEMETRY_OFF);
    return {
        endpoint: '',
        pid: process.pid,
        directory: '',
        embedded: true,
        async check() {
            // Identity and version are proven once, when the runtime connects.
        },
        async stop() {
            // Nothing to stop: the driver lives and dies with this process.
        },
    };
}
/** Standalone App owns macOS permission identity; Windows inherits the interactive user. */
export async function startOwnedDaemon(component, dataDir, ownerId, launcher = spawnDaemon, options) {
    if (component.embedded)
        return startEmbeddedDaemon();
    // LaunchServices rejects the App on older macOS before it can report why.
    assertComputerUseOsSupported();
    const root = path.join(await resolveProfileDataDir(dataDir), 'cu');
    await privateDirectory(root);
    const directory = await mkdtemp(path.join(root, `${digest(ownerId).slice(0, 8)}-`));
    await privateDirectory(directory);
    const nonce = randomUUID().replaceAll('-', '');
    const endpoint = process.platform === 'win32'
        ? `\\\\.\\pipe\\minimax-cu-${digest(dataDir).slice(0, 12)}-${nonce}`
        : path.join(directory, 'd.sock');
    if (process.platform !== 'win32' && Buffer.byteLength(endpoint) > 103) {
        throw new ComputerUseError('computer_endpoint_path_too_long', 'Profile path is too long for a private Unix socket; choose a shorter explicit profile path.');
    }
    const pidFile = path.join(directory, 'pid');
    // Lets a later host in this profile stop the daemon if this host exits without stopping it.
    await writeFile(path.join(directory, HOST_FILE), JSON.stringify({ pid: process.pid, endpoint }), {
        flag: 'wx',
        mode: 0o600,
    });
    const args = [
        'serve',
        '--socket',
        endpoint,
        '--pid-file',
        pidFile,
        '--permission-mode',
        'standard',
        '--no-permissions-gate',
    ];
    const launch = await launcher(process.platform === 'darwin' ? component.appBundle : component.executable, args, cleanEnvironment());
    let owned;
    try {
        const startTimeoutMs = options?.startTimeoutMs ?? DEFAULT_DAEMON_START_TIMEOUT_MS;
        const deadline = Date.now() + startTimeoutMs;
        while (Date.now() < deadline) {
            if (launch.failed())
                throw new ComputerUseError('computer_component_start_failed', 'The standalone component could not start in this desktop session.');
            try {
                const rawPid = (await readFile(pidFile, 'utf8')).trim();
                if (!rawPid) {
                    await delay(50);
                    continue;
                }
                const pid = Number(rawPid);
                if (!Number.isSafeInteger(pid) || pid < 1) {
                    throw new ComputerUseError('computer_component_identity_mismatch', 'Driver PID does not match the owned child.');
                }
                await launch.verify(pid);
                if (process.platform !== 'win32') {
                    const socket = await lstat(endpoint);
                    if (!socket.isSocket() ||
                        socket.uid !== process.getuid?.() ||
                        (socket.mode & 0o077) !== 0) {
                        throw new ComputerUseError('computer_endpoint_unsafe', 'Driver socket must be current-user owned and mode 0600.');
                    }
                }
                // The endpoint and PID file were created in a fresh private directory for this launch.
                // Only promote to `owned` once the private control endpoint answers: on Windows the
                // standalone driver writes `--pid-file` before `CreateNamedPipeW`.
                let stopRequested = false;
                let exitedBeforeStop = false;
                const candidate = {
                    endpoint,
                    pid,
                    directory,
                    unexpectedExit: () => {
                        const detail = launch.exitDetail?.();
                        if (!detail)
                            return undefined;
                        return !stopRequested ||
                            exitedBeforeStop ||
                            detail.exitCode !== 0 ||
                            detail.signal !== null
                            ? detail
                            : undefined;
                    },
                    async check() {
                        validateDaemonMetadata(await daemonControl(endpoint, 'metadata'), pid);
                        const authorization = await daemonControl(endpoint, 'authorization_status');
                        if (authorization.permission_mode !== 'standard')
                            throw new ComputerUseError('computer_permission_mode_invalid', 'Only standard driver permission mode is admitted.');
                    },
                    async stop(stopOptions) {
                        if (!stopRequested)
                            exitedBeforeStop = launch.exitDetail?.() !== undefined;
                        stopRequested = true;
                        const force = stopOptions?.force === true;
                        try {
                            await stopVerifiedDaemon(endpoint, pid, force ? DAEMON_FORCE_STOP_GRACE_MS : DAEMON_STOP_TIMEOUT_MS, force);
                        }
                        catch (error) {
                            if (!force || !canForceTerminateStopError(error))
                                throw error;
                            if (alive(pid)) {
                                if (!launch.terminate?.(pid))
                                    throw error;
                                if (!(await waitForPidExit(pid, DAEMON_FORCE_KILL_TIMEOUT_MS))) {
                                    throw new ComputerUseError('computer_stop_unconfirmed', 'Owned daemon shutdown is unconfirmed; desktop lock is retained.', 'unknown');
                                }
                            }
                        }
                        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
                    },
                };
                await candidate.check();
                owned = candidate;
                return owned;
            }
            catch (error) {
                if (error instanceof ComputerUseError)
                    throw error;
                const code = error?.code;
                if (typeof code === 'string' && STARTUP_TRANSIENT_CODES.has(code)) {
                    await delay(50);
                    continue;
                }
                throw error;
            }
        }
        throw new ComputerUseError('computer_component_start_timeout', 'Standalone component did not publish its private endpoint.');
    }
    catch (error) {
        if (owned) {
            await owned.stop().catch(() => undefined);
        }
        else {
            launch.abort();
            if (await waitForAbortedLaunch(launch)) {
                await rm(directory, { recursive: true, force: true }).catch(() => undefined);
            }
        }
        throw error;
    }
}
async function waitForAbortedLaunch(launch) {
    if (launch.failed())
        return true;
    if (!launch.exitDetail)
        return false;
    const deadline = Date.now() + ABORT_EXIT_GRACE_MS;
    while (Date.now() < deadline) {
        await delay(ABORT_EXIT_POLL_MS);
        if (launch.failed())
            return true;
    }
    return launch.failed();
}
/** Default launcher: a direct child on Windows, LaunchServices `open` on macOS. */
const spawnDaemon = async (executable, args, env) => {
    const child = process.platform === 'darwin'
        ? spawn('/usr/bin/open', ['-n', '-g', '-W', executable, '--args', ...args], {
            stdio: 'ignore',
            env,
        })
        : spawn(executable, args, { stdio: 'ignore', windowsHide: true, env });
    let failed = false;
    let exitDetail;
    child.once('error', () => {
        failed = true;
    });
    child.once('exit', (exitCode, signal) => {
        failed = true;
        if (process.platform === 'win32')
            exitDetail = { exitCode, signal };
    });
    return {
        failed: () => failed,
        exitDetail: () => exitDetail,
        async verify(pid) {
            if (process.platform === 'win32' && pid !== child.pid)
                throw new ComputerUseError('computer_component_identity_mismatch', 'Driver PID does not match the owned child.');
        },
        abort() {
            // No PID-based process kill: macOS LaunchServices can outlive its `open` process.
            if (process.platform === 'win32' && !failed)
                child.kill();
        },
        terminate(pid) {
            if (process.platform === 'win32') {
                if (pid !== child.pid)
                    return false;
                if (!failed)
                    child.kill();
                return true;
            }
            if (process.platform === 'darwin') {
                if (failed && !macosCommandHasEndpoint(pid, args))
                    return false;
                try {
                    process.kill(pid, 'SIGKILL');
                }
                catch (error) {
                    if (error.code !== 'ESRCH')
                        return false;
                }
                if (!failed)
                    child.kill();
                return true;
            }
            return false;
        },
    };
};
export async function requestComponentPermissions(component) {
    if (process.platform !== 'darwin')
        return { accessibility: true, screen_recording: true };
    assertComputerUseOsSupported();
    // Matches the upstream __permissions-host-request's exact private file contract.
    const file = path.join(await realpath(tmpdir()), `cua-driver-permissions-${process.pid}-${randomUUID()}.json`);
    const handle = await open(file, 'wx', 0o600);
    await handle.close();
    try {
        await new Promise((resolve, reject) => {
            const child = spawn('/usr/bin/open', [
                '-n',
                '-W',
                '-g',
                component.appBundle,
                '--args',
                '__permissions-host-request',
                '--result-file',
                file,
                ...(isMacosDirectCaptureProbeSupported(component.manifest.version)
                    ? ['--probe-direct-capture']
                    : []),
            ], { stdio: 'ignore', env: cleanEnvironment() });
            const timer = setTimeout(() => {
                child.kill(); // Only the `open` child, never another app/daemon PID.
                reject(new ComputerUseError('computer_permission_request_timeout', 'Permission setup is still pending.'));
            }, 180_000);
            child.once('error', (error) => {
                clearTimeout(timer);
                reject(error);
            });
            child.once('exit', (code) => {
                clearTimeout(timer);
                if (code === 0)
                    resolve();
                else
                    reject(new ComputerUseError('computer_permission_request_failed', 'The standalone App permission setup failed.'));
            });
        });
        const result = JSON.parse(await readFile(file, 'utf8'));
        const status = structured(result);
        if (record(result)?.isError || !status)
            throw new ComputerUseError('computer_permission_request_failed', 'Standalone permission helper did not return a valid status.');
        return status;
    }
    finally {
        await unlink(file);
    }
}
// Keep in sync with `PrepareDriverEnvironment()` in `ShadowDesktopHost.cpp`.
function cleanEnvironment() {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !isDriverOverrideKey(key)));
    return { ...env, ...CUA_TELEMETRY_OFF };
}
/**
 * Stops a daemon recorded in a desktop lock whose host process exited. An endpoint with no
 * listener proves the recorded daemon no longer serves control requests.
 */
export async function stopOrphanDaemon(daemon) {
    try {
        await stopVerifiedDaemon(daemon.endpoint, daemon.pid, 3_000, true);
    }
    catch (error) {
        const code = error instanceof ComputerUseError ? error.code : error.code;
        if (code === 'ENOENT' || code === 'ECONNREFUSED')
            return;
        if (process.platform === 'darwin' &&
            code === 'computer_channel_timeout' &&
            macosCommandHasEndpoint(daemon.pid, ['--socket', daemon.endpoint])) {
            try {
                process.kill(daemon.pid, 'SIGKILL');
            }
            catch (killError) {
                if (killError.code !== 'ESRCH')
                    throw error;
            }
            if (await waitForPidExit(daemon.pid, DAEMON_FORCE_KILL_TIMEOUT_MS))
                return;
        }
        throw error;
    }
}
const HOST_FILE = 'host.json';
/** `<ownerHash>-<mkdtemp suffix>` directories created by startOwnedDaemon. */
const DAEMON_DIRECTORY = /^[0-9a-f]{8}-[A-Za-z0-9]{6}$/;
/** A directory touched this recently may belong to a launch that is still publishing its PID. */
const LAUNCH_GRACE_MS = 60_000;
/**
 * Daemons are launched through LaunchServices and outlive a host that exits without stopping
 * them. Stops profile daemons whose recorded host process has exited and removes directories
 * whose daemon already exited. Daemons with a live or unrecorded host are left running.
 */
export async function reclaimProfileDaemons(dataDir) {
    const root = path.join(await resolveProfileDataDir(dataDir), 'cu');
    const summary = { stopped: 0, removed: 0, kept: 0, failed: 0 };
    let names;
    try {
        names = await readdir(root);
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return summary;
        throw error;
    }
    await Promise.all(names
        .filter((name) => DAEMON_DIRECTORY.test(name))
        .map(async (name) => {
        const outcome = await reclaimDaemonDirectory(path.join(root, name)).catch(() => 'failed');
        summary[outcome]++;
    }));
    return summary;
}
async function reclaimDaemonDirectory(directory) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
        return 'kept';
    const pid = await readPositiveInteger(path.join(directory, 'pid'));
    if (pid === undefined || !alive(pid)) {
        if (Date.now() - info.mtimeMs < LAUNCH_GRACE_MS)
            return 'kept';
        await rm(directory, { recursive: true, force: true });
        return 'removed';
    }
    const host = await readHost(directory);
    if (!host || alive(host.hostPid))
        return 'kept';
    // Identity is verified over the private endpoint; an unreachable endpoint never kills by PID.
    await stopOrphanDaemon({ pid, endpoint: host.endpoint });
    if (alive(pid))
        return 'kept';
    await rm(directory, { recursive: true, force: true });
    return 'stopped';
}
async function readPositiveInteger(file) {
    try {
        const value = Number((await readFile(file, 'utf8')).trim());
        return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    }
    catch {
        return undefined;
    }
}
async function readHost(directory) {
    try {
        const value = JSON.parse(await readFile(path.join(directory, HOST_FILE), 'utf8'));
        const { pid, endpoint } = value;
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1)
            return undefined;
        if (typeof endpoint !== 'string')
            return undefined;
        const expected = process.platform === 'win32'
            ? endpoint.startsWith('\\\\.\\pipe\\minimax-cu-')
            : endpoint === path.join(directory, 'd.sock');
        return expected ? { hostPid: pid, endpoint } : undefined;
    }
    catch {
        return undefined;
    }
}
function canForceTerminateStopError(error) {
    const code = error instanceof ComputerUseError
        ? error.code
        : error?.code;
    return typeof code === 'string' && FORCE_KILLABLE_STOP_ERRORS.has(code);
}
function macosCommandHasEndpoint(pid, args) {
    const socketAt = args.indexOf('--socket');
    const endpoint = socketAt >= 0 ? args[socketAt + 1] : undefined;
    if (!endpoint)
        return false;
    try {
        const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
            encoding: 'utf8',
            timeout: 2_000,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        return command.includes(`--socket ${endpoint}`);
    }
    catch {
        return false;
    }
}
async function waitForPidExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (alive(pid) && Date.now() < deadline)
        await delay(50);
    return !alive(pid);
}
async function stopVerifiedDaemon(endpoint, pid, timeoutMs, killIfVerified = false) {
    if (!alive(pid))
        return;
    // Recheck identity immediately before sending a deny-only PID-bound command.
    validateDaemonMetadata(await daemonControl(endpoint, 'metadata'), pid);
    await daemonControl(endpoint, 'shutdown_if_pid', { expected_pid: pid });
    if (await waitForPidExit(pid, timeoutMs))
        return;
    if (killIfVerified) {
        try {
            process.kill(pid, process.platform === 'win32' ? undefined : 'SIGKILL');
        }
        catch (error) {
            if (error.code !== 'ESRCH')
                throw error;
        }
        if (await waitForPidExit(pid, DAEMON_FORCE_KILL_TIMEOUT_MS))
            return;
    }
    if (alive(pid))
        throw new ComputerUseError('computer_stop_unconfirmed', 'Owned daemon shutdown is unconfirmed; desktop lock is retained.', 'unknown');
}
//# sourceMappingURL=daemon.js.map