import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SHADOW_HOST_PROTOCOL, formatShadowHostRequest, parseShadowHostLine, shadowHostExitReason, windowsCommandLine, } from './protocol.js';
/** File name of the host inside its own sealed Windows component (`shadow-desktop/component.ts`). */
export const SHADOW_HOST_EXECUTABLE = 'minimax-background-desktop.exe';
/** Written by the host while it overrides RemoteDesktop_SuppressWhenMinimized. */
export const SHADOW_REGISTRY_BACKUP = 'suppress-when-minimized.backup';
/** Written by the host while the user's startup programs are switched off for a child logon. */
export const SHADOW_STARTUP_BACKUP = 'startup-approved.backup';
/**
 * Where the host keeps its registry backups, the same rule as its BackupDir(): once per Windows
 * user under %LOCALAPPDATA%\MiniMax\ShadowDesktop, or the profile's state directory only when
 * that is unavailable. Backups older hosts left in a state directory are the host's own business
 * (it adopts them through its owner marker), so they never trigger a restore here.
 */
export function shadowBackupDirectories(stateDir, localAppData = process.env.LOCALAPPDATA) {
    return [localAppData ? path.join(localAppData, 'MiniMax', 'ShadowDesktop') : stateDir];
}
/** Whether a host that did not exit cleanly left registry values to restore. */
export async function hasShadowRegistryBackup(backupDirs) {
    const backups = backupDirs.flatMap((dir) => [SHADOW_REGISTRY_BACKUP, SHADOW_STARTUP_BACKUP].map((file) => path.join(dir, file)));
    const found = await Promise.all(backups.map((file) => access(file).then(() => true, () => false)));
    return found.includes(true);
}
export function shadowAuthError(auth) {
    if (auth === 'required')
        return new ShadowHostError('shadow_credentials_required', 'Windows requires account credentials to sign in to the background desktop.');
    if (auth === 'rejected')
        return new ShadowHostError('shadow_credentials_rejected', 'Windows rejected the saved background desktop credentials; they have been cleared.');
    return undefined;
}
export class ShadowHostError extends Error {
    code;
    name = 'ShadowHostError';
    constructor(
    /** Host error code (`session_not_ready`, `launch_failed`, ...) or a fallback reason. */
    code, message) {
        super(`${code}: ${message}`);
        this.code = code;
    }
}
const REQUEST_TIMEOUT_MS = 10_000;
const LAUNCH_TIMEOUT_MS = 30_000;
const LAUNCH_READY_TIMEOUT_MS = 15_000;
const QUIT_TIMEOUT_MS = 10_000;
const FRAME_TIMEOUT_MS = 5_000;
/** A 3840px frame is a few MB of base64; anything larger is a broken host. */
const MAX_BUFFERED_CHARS = 16 * 1024 * 1024;
export async function startShadowHost(options) {
    const pipe = `\\\\.\\pipe\\minimax-shadow-${randomUUID().replaceAll('-', '')}`;
    const args = [
        '--pipe',
        pipe,
        '--parent-pid',
        String(process.pid),
        '--state-dir',
        options.stateDir,
        ...(options.logFile ? ['--log', options.logFile] : []),
        '--width',
        String(options.width ?? 1280),
        '--height',
        String(options.height ?? 800),
        ...(options.title ? ['--title', options.title] : []),
        ...(options.credTarget ? ['--cred-target', options.credTarget] : []),
    ];
    const child = (options.spawnHost ?? spawnHidden)(options.executable, args);
    let exitCode;
    let spawnFailed = false;
    const exited = new Promise((resolve) => {
        child.once('error', () => {
            spawnFailed = true;
            resolve();
        });
        child.once('exit', (code) => {
            exitCode = code;
            resolve();
        });
    });
    const exitReason = () => new ShadowHostError(spawnFailed ? 'shadow_host_missing' : shadowHostExitReason(exitCode ?? null), `Shadow desktop host exited (${spawnFailed ? 'spawn failed' : `code ${exitCode}`}).`);
    const deadline = Date.now() + (options.startTimeoutMs ?? 10_000);
    let socket;
    while (!socket) {
        if (spawnFailed || exitCode !== undefined)
            throw exitReason();
        if (Date.now() > deadline) {
            child.kill();
            throw new ShadowHostError('shadow_host_start_timeout', 'Shadow desktop host did not open its pipe.');
        }
        socket = await connectPipe(pipe).catch(() => undefined);
        if (!socket)
            await delay(50);
    }
    const host = createHost(child, socket, exited, () => exitCode);
    try {
        const hello = await host.request('hello');
        if (Number(hello.protocol) !== SHADOW_HOST_PROTOCOL || Number(hello.pid) !== child.pid)
            throw new ShadowHostError('shadow_identity_mismatch', 'Shadow desktop host identity does not match.');
    }
    catch (error) {
        await host.quit().catch(() => undefined);
        throw error;
    }
    return host;
}
const RESTORE_REGISTRY_TIMEOUT_MS = 10_000;
/**
 * Restores the registry values left by a host that crashed (RemoteDesktop_SuppressWhenMinimized
 * and the user's startup programs). The host refuses (exit 4) while another instance is running,
 * so a live host's setting is never undone.
 */
export async function restoreShadowRegistry(executable, stateDir, spawnHost = spawnHidden, backupDirs = shadowBackupDirectories(stateDir)) {
    if (!(await hasShadowRegistryBackup(backupDirs)))
        return 'none';
    const code = await runHostOnce(spawnHost, executable, ['--restore-registry', '--state-dir', stateDir], RESTORE_REGISTRY_TIMEOUT_MS);
    if (code === null)
        throw new ShadowHostError('shadow_registry_failed', 'Registry restore did not run or timed out.');
    if (code === 4)
        return 'busy';
    if (code !== 0)
        throw new ShadowHostError('shadow_registry_failed', `Registry restore exited ${code}.`);
    return 'restored';
}
const CHECK_SUPPORT_TIMEOUT_MS = 10_000;
const CREDENTIALS_TIMEOUT_MS = 10_000;
// Covers the user reading and answering the UAC prompt.
const ENABLE_TIMEOUT_MS = 5 * 60_000;
/** Read-only: never touches the registry, RDP or any session. */
export async function checkShadowSupport(executable, spawnHost = spawnHidden) {
    const code = await runHostOnce(spawnHost, executable, ['--check-support'], CHECK_SUPPORT_TIMEOUT_MS);
    if (code === 0)
        return 'supported';
    if (code === 10)
        return 'unsupported_edition';
    if (code === 11)
        return 'not_enabled';
    if (code === 16)
        return 'policy_blocked';
    if (code === 17)
        return 'relogon_required';
    return 'unknown';
}
/**
 * Shows one UAC prompt and turns on Windows child sessions and Remote Desktop connections
 * (machine-wide settings; no firewall rule is added). Call only from an explicit user action;
 * never automatically. Shows no prompt when a policy blocks it or nothing is left to turn on.
 */
export async function enableShadowChildSessions(executable, spawnHost = spawnHidden) {
    const code = await runHostOnce(spawnHost, executable, ['--enable-child-sessions'], ENABLE_TIMEOUT_MS);
    switch (code) {
        case 0:
            return 'enabled';
        case 10:
            return 'unsupported_edition';
        case 11:
            return 'restart_required';
        case 16:
            return 'policy_blocked';
        case 17:
            return 'relogon_required';
        case 14:
            return 'cancelled';
        default:
            return 'failed';
    }
}
/** Exit code of a one-shot host run; null when it could not start or timed out. */
function runHostOnce(spawnHost, executable, args, timeoutMs) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawnHost(executable, args);
        }
        catch {
            resolve(null);
            return;
        }
        const timer = setTimeout(() => {
            child.kill();
            resolve(null);
        }, timeoutMs);
        child.once('error', () => {
            clearTimeout(timer);
            resolve(null);
        });
        child.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code);
        });
    });
}
/**
 * Reads the current Windows session's account kind/username and whether a shadow-desktop
 * credential is stored in Windows Credential Manager. Never reads or returns a password.
 * Returns `null` when the installed host predates credential support.
 */
export async function readShadowAccountInfo(executable, options = {}) {
    const args = [
        ...(options.credTarget ? ['--cred-target', options.credTarget] : []),
        '--account-info',
    ];
    const spawnChild = options.spawnPipe ??
        ((exe, argv) => spawn(exe, argv, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }));
    return new Promise((resolve) => {
        let child;
        try {
            child = spawnChild(executable, args);
        }
        catch {
            resolve(null);
            return;
        }
        let stdout = '';
        let settled = false;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk) => {
            if (stdout.length < 4096)
                stdout += chunk;
        });
        const timer = setTimeout(() => {
            child.kill();
            finish(null);
        }, CREDENTIALS_TIMEOUT_MS);
        child.once('error', () => finish(null));
        // Wait for `close` rather than `exit` so buffered stdout chunks emitted after process exit
        // have been delivered before parsing.
        child.once('close', (code) => {
            if (code !== 0) {
                finish(null);
                return;
            }
            const fields = {};
            for (const part of stdout.replace(/\r?\n.*$/s, '').split('\t')) {
                const eq = part.indexOf('=');
                if (eq > 0)
                    fields[part.slice(0, eq)] = part.slice(eq + 1);
            }
            if (fields.kind !== 'microsoft' && fields.kind !== 'local') {
                finish(null);
                return;
            }
            const saved = fields.saved === '1';
            finish({
                kind: fields.kind,
                username: fields.username ?? '',
                saved,
                ...(saved && fields.savedUser ? { savedUser: fields.savedUser } : {}),
                ...(fields.kind === 'microsoft' && fields.passwordless === '1'
                    ? { passwordless: true }
                    : {}),
            });
        });
    });
}
/**
 * Saves the user's Windows sign-in credentials to Windows Credential Manager through the host's
 * stdin pipe so the password never appears in command-line arguments, environment variables, files
 * or logs.
 */
export async function saveShadowCredentials(executable, input) {
    const username = (input.username ?? '').trim();
    const password = input.password;
    if (!password ||
        password.length > 512 ||
        /[\r\n\0]/.test(password) ||
        username.length > 512 ||
        /[\t\r\n\0]/.test(username))
        return 'failed';
    const args = [
        ...(input.credTarget ? ['--cred-target', input.credTarget] : []),
        '--save-credentials',
    ];
    const spawnChild = input.spawnStdin ??
        ((exe, argv) => spawn(exe, argv, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }));
    return new Promise((resolve) => {
        let child;
        try {
            child = spawnChild(executable, args);
        }
        catch {
            resolve('failed');
            return;
        }
        const timer = setTimeout(() => {
            child.kill();
            resolve('failed');
        }, CREDENTIALS_TIMEOUT_MS);
        child.once('error', () => {
            clearTimeout(timer);
            resolve('failed');
        });
        child.once('exit', (code) => {
            clearTimeout(timer);
            if (code === 0)
                resolve('saved');
            else if (code === 2)
                resolve('unsupported_host');
            else
                resolve('failed');
        });
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(`${username}\n${password}\n`, 'utf8');
    });
}
/** Deletes any saved background-desktop credential from Windows Credential Manager. */
export async function clearShadowCredentials(executable, options = {}) {
    const code = await runHostOnce(options.spawnHost ?? spawnHidden, executable, [...(options.credTarget ? ['--cred-target', options.credTarget] : []), '--clear-credentials'], CREDENTIALS_TIMEOUT_MS);
    return code === 0;
}
function spawnHidden(executable, args) {
    return spawn(executable, args, { stdio: 'ignore', windowsHide: true });
}
function connectPipe(pipe) {
    return new Promise((resolve, reject) => {
        const socket = createConnection(pipe);
        socket.once('connect', () => {
            socket.removeAllListeners('error');
            resolve(socket);
        });
        socket.once('error', (error) => {
            socket.destroy();
            reject(error);
        });
    });
}
function createHost(child, socket, exited, exitCode) {
    let nextId = 1;
    let buffer = '';
    let closed = false;
    const pending = new Map();
    const listeners = new Set();
    const emit = (event) => {
        for (const listener of listeners) {
            try {
                listener(event);
            }
            catch {
                /* Observers cannot affect the host connection. */
            }
        }
    };
    const failAll = (error) => {
        for (const [id, entry] of pending) {
            clearTimeout(entry.timer);
            pending.delete(id);
            entry.reject(error);
        }
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > MAX_BUFFERED_CHARS) {
            socket.destroy();
            return;
        }
        for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
            const line = parseShadowHostLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            if (!line)
                continue;
            if (line.kind === 'event') {
                if (line.name === 'state')
                    emit({ name: 'state', state: parseState(line.fields) });
                else if (line.name === 'released')
                    emit({ name: 'released' });
                continue;
            }
            const entry = pending.get(line.id);
            if (!entry)
                continue;
            pending.delete(line.id);
            clearTimeout(entry.timer);
            if (line.kind === 'ok')
                entry.resolve(line.fields);
            else
                entry.reject(new ShadowHostError(line.code, line.message || line.code));
        }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
        closed = true;
        failAll(new ShadowHostError('shadow_host_closed', 'Shadow desktop host pipe closed.'));
    });
    void exited.then(() => {
        closed = true;
        socket.destroy();
        failAll(new ShadowHostError('shadow_host_closed', 'Shadow desktop host exited.'));
        emit({ name: 'exit', code: exitCode() ?? null });
    });
    function request(command, args = [], timeoutMs = REQUEST_TIMEOUT_MS) {
        if (closed)
            return Promise.reject(new ShadowHostError('shadow_host_closed', 'Shadow desktop host is not running.'));
        const id = String(nextId++);
        const line = formatShadowHostRequest(Number(id), command, args);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new ShadowHostError('shadow_host_timeout', `Shadow desktop host did not answer ${command}.`));
            }, timeoutMs);
            pending.set(id, { resolve, reject, timer });
            socket.write(line);
        });
    }
    const host = {
        pid: child.pid ?? 0,
        get exited() {
            return exitCode() !== undefined;
        },
        request,
        async status() {
            return parseState(await request('status'));
        },
        async waitConnected(timeoutMs) {
            const deadline = Date.now() + timeoutMs;
            let state = await host.status();
            while (!(state.connected === 1 && state.child > 0)) {
                const authError = shadowAuthError(state.auth);
                if (authError)
                    throw authError;
                if (Date.now() > deadline)
                    throw new ShadowHostError('shadow_connect_timeout', `Child session did not connect (connected=${state.connected}, reason=${state.reason}).`);
                await delay(250);
                state = await host.status();
            }
            return state;
        },
        async connect() {
            await request('connect');
        },
        async launch(executable, args, cwd) {
            const deadline = Date.now() + LAUNCH_READY_TIMEOUT_MS;
            for (;;) {
                try {
                    const result = await request('launch', [executable, windowsCommandLine(args), cwd], LAUNCH_TIMEOUT_MS);
                    return Number(result.session);
                }
                catch (error) {
                    if (!(error instanceof ShadowHostError) ||
                        error.code !== 'session_not_ready' ||
                        Date.now() > deadline)
                        throw error;
                    await delay(250);
                }
            }
        },
        async sessionOf(pid) {
            return Number((await request('session-of', [String(pid)])).session);
        },
        async processOf(pid) {
            const fields = await request('session-of', [String(pid)]);
            return {
                session: Number(fields.session),
                ...(fields.image ? { image: fields.image } : {}),
            };
        },
        async takeover() {
            await request('takeover');
        },
        async release() {
            await request('release');
        },
        async frame(maxEdge) {
            if (!Number.isSafeInteger(maxEdge) || maxEdge < 64 || maxEdge > 3840)
                throw new ShadowHostError('bad_request', 'Frame max edge must be 64..3840.');
            try {
                const fields = await request('frame', [String(maxEdge)], FRAME_TIMEOUT_MS);
                const width = Number(fields.width);
                const height = Number(fields.height);
                if (fields.mime !== 'image/jpeg' || !(width > 0) || !(height > 0) || !fields.data)
                    throw new ShadowHostError('frame_failed', 'Shadow desktop host sent a malformed frame.');
                return {
                    mime: 'image/jpeg',
                    width,
                    height,
                    takeover: fields.takeover === '1',
                    data: fields.data,
                };
            }
            catch (error) {
                if (error instanceof ShadowHostError &&
                    (error.code === 'frame_unavailable' || error.code === 'not_connected'))
                    return undefined;
                throw error;
            }
        },
        async logoff() {
            await request('logoff');
        },
        async quit() {
            if (exitCode() === undefined) {
                await request('quit').catch(() => undefined);
                const timeout = delay(QUIT_TIMEOUT_MS).then(() => 'timeout');
                if ((await Promise.race([exited.then(() => 'exited'), timeout])) === 'timeout')
                    child.kill();
            }
            socket.destroy();
        },
        onEvent(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
    return host;
}
function parseState(fields) {
    const number = (value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : 0;
    };
    return {
        connected: number(fields.connected),
        child: number(fields.child),
        reason: number(fields.reason),
        takeover: fields.takeover === '1',
        ...(fields.auth === 'required' || fields.auth === 'rejected' ? { auth: fields.auth } : {}),
    };
}
//# sourceMappingURL=host.js.map