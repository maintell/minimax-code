import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, open, stat, unlink } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getCachedLoginShellEnv, mergeLoginShellEnv } from './login-shell-env.js';
import { resolveDefaultConnectorComputeDataDir, resolveFencedPath } from './path-guard.js';
import { ConnectorRpcError, SC_ERROR_CODES, SHELL_JOB_STATUS, } from './types.js';
const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_SYNC_TIMEOUT_SECONDS = 600;
const MAX_JOB_TIMEOUT_SECONDS = 1800;
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_JOB_LOG_BYTES = 32 * 1024 * 1024;
const MAX_RETAINED_FINISHED_JOBS = 64;
const DEFAULT_KILL_ESCALATION_MS = 2000;
export const CLOUD_SECRET_KEYS_ENV = '__MAVIS_CLOUD_SECRET_KEYS';
const CHS_IN_DIR_RE = /^\(\ncd -- '((?:[^']|'\\'')*)' \|\| exit (\d+)\nexec \/bin\/bash -c '((?:[^']|'\\'')*)'\n\)$/;
function unquoteSingleQuoted(raw) {
    return raw.replaceAll("'\\''", "'");
}
export function unwrapInDirectoryCommand(rawCommand) {
    const m = CHS_IN_DIR_RE.exec(rawCommand);
    if (!m) {
        return { command: rawCommand };
    }
    return {
        cwd: unquoteSingleQuoted(m[1]),
        missingCwdExitCode: Number.parseInt(m[2], 10) || 125,
        command: unquoteSingleQuoted(m[3]),
    };
}
const POWERSHELL_UTF8_PREAMBLE = '[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';
function readEnvCaseInsensitive(env, key) {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(env)) {
        if (k.toUpperCase() === upper && typeof v === 'string' && v.trim()) {
            return v.trim();
        }
    }
    return undefined;
}
function readWin32PathEntries(env) {
    const dirs = [];
    const seen = new Set();
    for (const [k, v] of Object.entries(env)) {
        if (k.toUpperCase() !== 'PATH' || typeof v !== 'string')
            continue;
        for (const rawPart of v.split(';')) {
            const cleaned = rawPart.trim().replace(/^"+|"+$/gu, '').trim();
            if (!cleaned)
                continue;
            const norm = cleaned.toLowerCase();
            if (seen.has(norm))
                continue;
            seen.add(norm);
            dirs.push(cleaned);
        }
    }
    return dirs;
}
export function isExcludedWin32BashPath(candidatePath) {
    const norm = path.win32.normalize(candidatePath).replace(/\//gu, '\\').toLowerCase();
    return (norm.endsWith('\\windows\\system32\\bash.exe') ||
        norm.endsWith('\\windows\\syswow64\\bash.exe') ||
        norm.endsWith('\\windows\\sysnative\\bash.exe') ||
        norm.endsWith('\\windowsapps\\bash.exe') ||
        norm.includes('\\microsoft\\windowsapps\\'));
}
export function findWin32GitBash(exists = existsSync, env = process.env) {
    const progFiles = readEnvCaseInsensitive(env, 'PROGRAMFILES');
    const progFilesX86 = readEnvCaseInsensitive(env, 'PROGRAMFILES(X86)');
    const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA');
    const standardCandidates = [
        progFiles ? path.win32.join(progFiles, 'Git', 'bin', 'bash.exe') : '',
        progFiles ? path.win32.join(progFiles, 'Git', 'usr', 'bin', 'bash.exe') : '',
        progFilesX86 ? path.win32.join(progFilesX86, 'Git', 'bin', 'bash.exe') : '',
        localAppData ? path.win32.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe') : '',
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ].filter(Boolean);
    for (const candidate of standardCandidates) {
        if (!isExcludedWin32BashPath(candidate) && exists(candidate)) {
            return candidate;
        }
    }
    for (const dir of readWin32PathEntries(env)) {
        const directBash = path.win32.join(dir, 'bash.exe');
        if (!isExcludedWin32BashPath(directBash) && exists(directBash)) {
            return directBash;
        }
        const gitExe = path.win32.join(dir, 'git.exe');
        if (exists(gitExe)) {
            for (const adjacent of [
                path.win32.join(dir, '..', 'bin', 'bash.exe'),
                path.win32.join(dir, '..', 'usr', 'bin', 'bash.exe'),
            ]) {
                if (!isExcludedWin32BashPath(adjacent) && exists(adjacent)) {
                    return adjacent;
                }
            }
        }
    }
    return undefined;
}
export function resolveWin32Shell(exists = existsSync, env = process.env) {
    const gitBash = findWin32GitBash(exists, env);
    if (gitBash) {
        return { kind: 'bash', file: gitBash };
    }
    const pathDirs = readWin32PathEntries(env);
    const progFiles = readEnvCaseInsensitive(env, 'PROGRAMFILES');
    const progFilesX86 = readEnvCaseInsensitive(env, 'PROGRAMFILES(X86)');
    const pwshCandidates = [
        ...pathDirs.map((dir) => path.win32.join(dir, 'pwsh.exe')),
        progFiles ? path.win32.join(progFiles, 'PowerShell', '7', 'pwsh.exe') : '',
        progFilesX86 ? path.win32.join(progFilesX86, 'PowerShell', '7', 'pwsh.exe') : '',
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
    ].filter(Boolean);
    const foundPwsh = pwshCandidates.find((p) => exists(p));
    if (foundPwsh) {
        return { kind: 'pwsh', file: foundPwsh };
    }
    const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot') ??
        readEnvCaseInsensitive(env, 'windir') ??
        'C:\\Windows';
    const powershellCandidates = [
        path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        ...pathDirs.map((dir) => path.win32.join(dir, 'powershell.exe')),
    ].filter(Boolean);
    const foundPowershell = powershellCandidates.find((p) => exists(p));
    if (foundPowershell) {
        return { kind: 'powershell', file: foundPowershell };
    }
    throw new ConnectorRpcError(SC_ERROR_CODES.PRECONDITION_FAILED, 'No supported shell (Git Bash, pwsh, or Windows PowerShell) was found on Windows');
}
export function resolveConnectorHostShell(platform = process.platform, exists = existsSync, env = process.env) {
    if (platform !== 'win32')
        return 'bash';
    try {
        return resolveWin32Shell(exists, env).kind;
    }
    catch {
        return 'powershell';
    }
}
function hasLocalEnvKey(sanitizedBase, key, platform) {
    if (platform === 'win32') {
        const upper = key.toUpperCase();
        return Object.entries(sanitizedBase).some(([bk, bv]) => bk.toUpperCase() === upper && typeof bv === 'string' && bv.length > 0);
    }
    const existing = sanitizedBase[key];
    return typeof existing === 'string' && existing.length > 0;
}
export function deriveWin32GitBashPathDirs(shellFile, exists = existsSync) {
    const normFile = path.win32.normalize(shellFile);
    const shellDir = path.win32.dirname(normFile);
    const lowerDir = shellDir.toLowerCase();
    if (lowerDir.endsWith('\\usr\\bin')) {
        const gitRoot = path.win32.dirname(path.win32.dirname(shellDir));
        const mingwBin = path.win32.join(gitRoot, 'mingw64', 'bin');
        return exists(mingwBin) ? [mingwBin, shellDir] : [shellDir];
    }
    if (lowerDir.endsWith('\\bin')) {
        const gitRoot = path.win32.dirname(shellDir);
        const candidates = [
            shellDir,
            path.win32.join(gitRoot, 'mingw64', 'bin'),
            path.win32.join(gitRoot, 'usr', 'bin'),
        ];
        return candidates.filter((dir) => dir === shellDir || exists(dir));
    }
    return [shellDir];
}
export function buildConnectorShellEnv(envVars, extraPathDirs = [], baseEnv = process.env, platform = process.platform, fallbackPathDirs = []) {
    const sanitizedBase = {};
    for (const [k, v] of Object.entries(baseEnv)) {
        if (k.startsWith('COMPUTE_CONNECTOR_') ||
            k === 'ELECTRON_RUN_AS_NODE' ||
            k === CLOUD_SECRET_KEYS_ENV) {
            continue;
        }
        sanitizedBase[k] = v;
    }
    const rawCloudSecretKeys = envVars?.[CLOUD_SECRET_KEYS_ENV];
    const cloudSecretKeySet = new Set((rawCloudSecretKeys ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((k) => (platform === 'win32' ? k.toUpperCase() : k)));
    const isCloudSecretKey = (key) => cloudSecretKeySet.has(platform === 'win32' ? key.toUpperCase() : key);
    const effectiveCallerVars = {};
    for (const [k, v] of Object.entries(envVars ?? {})) {
        if (k === CLOUD_SECRET_KEYS_ENV)
            continue;
        if (isCloudSecretKey(k) && hasLocalEnvKey(sanitizedBase, k, platform)) {
            continue;
        }
        effectiveCallerVars[k] = v;
    }
    if (platform === 'win32') {
        const merged = { ...sanitizedBase };
        for (const [k, v] of Object.entries(effectiveCallerVars)) {
            if (k.toUpperCase() === 'PATH')
                continue;
            const upper = k.toUpperCase();
            for (const existingKey of Object.keys(merged)) {
                if (existingKey.toUpperCase() === upper && existingKey !== k) {
                    delete merged[existingKey];
                }
            }
            merged[k] = v;
        }
        const rawPathValues = [];
        for (const [k, v] of Object.entries(effectiveCallerVars)) {
            if (k.toUpperCase() === 'PATH' && typeof v === 'string') {
                rawPathValues.push(v);
            }
        }
        for (const [k, v] of Object.entries(sanitizedBase)) {
            if (k.toUpperCase() === 'PATH' && typeof v === 'string') {
                rawPathValues.push(v);
            }
        }
        let hadPathKey = false;
        for (const key of Object.keys(merged)) {
            if (key.toUpperCase() === 'PATH') {
                hadPathKey = true;
                delete merged[key];
            }
        }
        const orderedParts = [];
        const seen = new Set();
        const pushIfMissing = (dir) => {
            const trimmed = dir.trim();
            if (!trimmed)
                return;
            const norm = trimmed.toLowerCase();
            if (seen.has(norm))
                return;
            seen.add(norm);
            orderedParts.push(trimmed);
        };
        // Prepend extraPathDirs first so managed mcode-tools / ripgrep binaries win over stale PATH copies.
        for (const extra of extraPathDirs) {
            pushIfMissing(extra);
        }
        for (const raw of rawPathValues) {
            for (const segment of raw.split(';')) {
                pushIfMissing(segment);
            }
        }
        for (const fallback of fallbackPathDirs) {
            pushIfMissing(fallback);
        }
        if (orderedParts.length > 0 || hadPathKey) {
            merged.Path = orderedParts.join(';');
        }
        return merged;
    }
    const merged = { ...sanitizedBase, ...effectiveCallerVars };
    delete merged[CLOUD_SECRET_KEYS_ENV];
    const pathKey = Object.keys(merged).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const currentSegments = (merged[pathKey] ?? '').split(':').filter(Boolean);
    const orderedParts = [];
    const seen = new Set();
    const pushIfMissing = (dir) => {
        const trimmed = dir.trim();
        if (!trimmed || seen.has(trimmed))
            return;
        seen.add(trimmed);
        orderedParts.push(trimmed);
    };
    // Prepend extraPathDirs first so managed mcode-tools / ripgrep binaries win over stale PATH copies.
    for (const extra of extraPathDirs) {
        pushIfMissing(extra);
    }
    for (const seg of currentSegments) {
        pushIfMissing(seg);
    }
    const home = os.homedir();
    for (const stdDir of [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        home ? path.posix.join(home, '.local', 'bin') : '',
    ]) {
        if (stdDir)
            pushIfMissing(stdDir);
    }
    if (orderedParts.length > 0) {
        merged[pathKey] = orderedParts.join(':');
    }
    return merged;
}
export function resolveShellInvocation(command, platform = process.platform, exists = existsSync, macosSandboxProfile, env = process.env) {
    if (platform === 'win32') {
        const resolved = resolveWin32Shell(exists, env);
        if (resolved.kind === 'bash') {
            return { file: resolved.file, args: ['-c', command] };
        }
        return {
            file: resolved.file,
            args: [
                '-NoLogo',
                '-NoProfile',
                '-NonInteractive',
                '-ExecutionPolicy',
                'Bypass',
                '-Command',
                `${POWERSHELL_UTF8_PREAMBLE}${command}`,
            ],
        };
    }
    if (platform === 'darwin' &&
        macosSandboxProfile &&
        macosSandboxProfile.trim() &&
        exists('/usr/bin/sandbox-exec')) {
        return {
            file: '/usr/bin/sandbox-exec',
            args: ['-p', macosSandboxProfile, '/bin/bash', '-c', command],
        };
    }
    return { file: '/bin/bash', args: ['-c', command] };
}
function killProcessTree(child, signal = 'SIGTERM') {
    const pid = child.pid;
    if (!pid)
        return;
    if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        return;
    }
    try {
        process.kill(-pid, signal);
    }
    catch {
        try {
            child.kill(signal);
        }
        catch {
            // already exited
        }
    }
}
export class ConnectorProcessHandler {
    getWorkspaceRoot;
    jobs = new Map();
    activeSyncChildren = new Set();
    killEscalationMs;
    extraPathDirs;
    macosSandboxProfile;
    getComputeDataDir;
    loginShellEnvOpt;
    resolvedLoginEnv;
    onJobSettled;
    stopGeneration = 0;
    constructor(getWorkspaceRoot, options) {
        this.getWorkspaceRoot = getWorkspaceRoot;
        this.killEscalationMs = options?.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
        this.extraPathDirs = [...(options?.extraPathDirs ?? [])];
        this.macosSandboxProfile = options?.macosSandboxProfile;
        this.loginShellEnvOpt = options?.loginShellEnv ?? process.env.VITEST !== 'true';
        this.onJobSettled = options?.onJobSettled;
        const customDir = options?.computeDataDir;
        this.getComputeDataDir =
            typeof customDir === 'function'
                ? customDir
                : customDir
                    ? () => customDir
                    : () => resolveDefaultConnectorComputeDataDir();
    }
    resolveEffectiveBaseEnv() {
        if (this.resolvedLoginEnv === undefined) {
            if (this.loginShellEnvOpt === false) {
                this.resolvedLoginEnv = null;
            }
            else if (typeof this.loginShellEnvOpt === 'function') {
                this.resolvedLoginEnv = this.loginShellEnvOpt() ?? null;
            }
            else if (this.loginShellEnvOpt && typeof this.loginShellEnvOpt === 'object') {
                this.resolvedLoginEnv = this.loginShellEnvOpt;
            }
            else {
                this.resolvedLoginEnv = getCachedLoginShellEnv().env ?? null;
            }
        }
        if (!this.resolvedLoginEnv) {
            return process.env;
        }
        const baseCopy = { ...process.env };
        mergeLoginShellEnv(baseCopy, this.resolvedLoginEnv);
        return baseCopy;
    }
    terminateChildTree(child) {
        killProcessTree(child, 'SIGTERM');
        setTimeout(() => {
            if (process.platform !== 'win32' || (child.exitCode === null && child.signalCode === null)) {
                killProcessTree(child, 'SIGKILL');
            }
        }, this.killEscalationMs).unref?.();
    }
    assertActive(gen, signal) {
        if (gen !== this.stopGeneration || signal?.aborted) {
            throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, 'connector execution cancelled');
        }
    }
    cancelJobRecord(record, reason) {
        if (record.status === SHELL_JOB_STATUS.Running && record.child) {
            record.status = SHELL_JOB_STATUS.Canceled;
            record.errorMessage = reason;
            record.finishedAtMs = Date.now();
            if (record.timeoutHandle)
                clearTimeout(record.timeoutHandle);
            this.terminateChildTree(record.child);
        }
    }
    async resolveCwd(cwd) {
        const root = this.getWorkspaceRoot();
        if (!cwd || !cwd.trim()) {
            await mkdir(root, { recursive: true });
            return root;
        }
        const { resolvedPath } = await resolveFencedPath(cwd, root, {
            computeDataDir: this.getComputeDataDir(),
        });
        return resolvedPath;
    }
    async execShell(req, signal) {
        const gen = this.stopGeneration;
        this.assertActive(gen, signal);
        if (!req.command || typeof req.command !== 'string') {
            throw new ConnectorRpcError(SC_ERROR_CODES.PRECONDITION_FAILED, 'command is required');
        }
        const unwrapped = unwrapInDirectoryCommand(req.command);
        const cwd = await this.resolveCwd(req.cwd ?? unwrapped.cwd);
        this.assertActive(gen, signal);
        const cwdStat = await stat(cwd).catch(() => null);
        this.assertActive(gen, signal);
        if (!cwdStat || !cwdStat.isDirectory()) {
            return {
                result: {
                    exit_code: unwrapped.missingCwdExitCode ?? 125,
                    stdout: '',
                    stderr: `working directory does not exist: ${req.cwd ?? unwrapped.cwd ?? cwd}\n`,
                    timed_out: false,
                    output_truncated: false,
                    duration_ms: 0,
                },
            };
        }
        const timeoutSec = Math.min(MAX_SYNC_TIMEOUT_SECONDS, Math.max(1, Math.trunc(req.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS)));
        const maxBytes = Math.min(DEFAULT_MAX_OUTPUT_BYTES, Math.max(1024, Math.trunc(req.max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES)));
        const baseEnv = this.resolveEffectiveBaseEnv();
        const { file, args } = resolveShellInvocation(unwrapped.command, process.platform, existsSync, this.macosSandboxProfile, baseEnv);
        const fallbackPathDirs = process.platform === 'win32' && args[0] === '-c'
            ? deriveWin32GitBashPathDirs(file, existsSync)
            : [];
        const startedAt = Date.now();
        return new Promise((resolve, reject) => {
            let timedOut = false;
            let cancelled = false;
            let truncated = false;
            let stdoutBytes = 0;
            let stderrBytes = 0;
            const stdoutChunks = [];
            const stderrChunks = [];
            const child = spawn(file, args, {
                cwd,
                env: buildConnectorShellEnv(req.env_vars, this.extraPathDirs, baseEnv, process.platform, fallbackPathDirs),
                detached: process.platform !== 'win32',
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
            this.activeSyncChildren.add(child);
            const onAbort = () => {
                cancelled = true;
                this.terminateChildTree(child);
            };
            if (gen !== this.stopGeneration || signal?.aborted) {
                onAbort();
            }
            else {
                signal?.addEventListener('abort', onAbort, { once: true });
            }
            const timer = setTimeout(() => {
                timedOut = true;
                this.terminateChildTree(child);
            }, timeoutSec * 1000);
            timer.unref?.();
            child.stdout?.on('data', (chunk) => {
                if (stdoutBytes >= maxBytes) {
                    truncated = true;
                    return;
                }
                const remain = maxBytes - stdoutBytes;
                const slice = chunk.length <= remain ? chunk : chunk.subarray(0, remain);
                if (slice.length < chunk.length)
                    truncated = true;
                stdoutChunks.push(slice);
                stdoutBytes += slice.length;
            });
            child.stderr?.on('data', (chunk) => {
                if (stderrBytes >= maxBytes) {
                    truncated = true;
                    return;
                }
                const remain = maxBytes - stderrBytes;
                const slice = chunk.length <= remain ? chunk : chunk.subarray(0, remain);
                if (slice.length < chunk.length)
                    truncated = true;
                stderrChunks.push(slice);
                stderrBytes += slice.length;
            });
            child.on('error', (err) => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                this.activeSyncChildren.delete(child);
                reject(new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, `spawn failed: ${err.message}`));
            });
            child.on('close', (code) => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                this.activeSyncChildren.delete(child);
                if (cancelled || gen !== this.stopGeneration || signal?.aborted) {
                    reject(new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, 'connector execution cancelled'));
                    return;
                }
                resolve({
                    result: {
                        exit_code: timedOut ? 124 : (code ?? 1),
                        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                        stderr: Buffer.concat(stderrChunks).toString('utf8'),
                        timed_out: timedOut,
                        output_truncated: truncated,
                        duration_ms: Date.now() - startedAt,
                    },
                });
            });
        });
    }
    async startShellJob(req, signal) {
        const gen = this.stopGeneration;
        this.assertActive(gen, signal);
        const jobId = req.sandbox_job_id?.trim();
        if (!jobId) {
            throw new ConnectorRpcError(SC_ERROR_CODES.PRECONDITION_FAILED, 'sandbox_job_id is required');
        }
        const existing = this.jobs.get(jobId);
        if (existing) {
            return {
                job: this.toJobWire(existing),
                sandbox_job_id: jobId,
                output_ref: existing.outputPath,
            };
        }
        this.pruneFinishedJobs();
        const unwrapped = unwrapInDirectoryCommand(req.command);
        const cwd = await this.resolveCwd(req.cwd ?? unwrapped.cwd);
        this.assertActive(gen, signal);
        const jobsDir = path.join(this.getComputeDataDir(), 'connector-jobs');
        await mkdir(jobsDir, { recursive: true, mode: 0o700 });
        this.assertActive(gen, signal);
        const safeFileName = jobId.replace(/[^a-zA-Z0-9._-]/g, '_');
        const outputPath = path.join(jobsDir, `${safeFileName}.log`);
        const outStream = createWriteStream(outputPath, { flags: 'w', mode: 0o600 });
        let streamBroken = false;
        const record = {
            jobId,
            status: SHELL_JOB_STATUS.Running,
            outputPath,
            startedAtMs: Date.now(),
            bytesWritten: 0,
        };
        outStream.on('error', (err) => {
            streamBroken = true;
            if (!record.errorMessage) {
                record.errorMessage = `job log write error: ${err.message}`;
            }
        });
        const endOutStreamSafely = () => {
            if (streamBroken)
                return;
            try {
                outStream.end();
            }
            catch {
                streamBroken = true;
            }
        };
        const timeoutSec = Math.min(MAX_JOB_TIMEOUT_SECONDS, Math.max(1, Math.trunc(req.timeout_seconds ?? MAX_JOB_TIMEOUT_SECONDS)));
        const baseEnv = this.resolveEffectiveBaseEnv();
        let file;
        let args;
        try {
            ({ file, args } = resolveShellInvocation(unwrapped.command, process.platform, existsSync, this.macosSandboxProfile, baseEnv));
        }
        catch (err) {
            endOutStreamSafely();
            throw err;
        }
        const fallbackPathDirs = process.platform === 'win32' && args[0] === '-c'
            ? deriveWin32GitBashPathDirs(file, existsSync)
            : [];
        const child = spawn(file, args, {
            cwd,
            env: buildConnectorShellEnv(req.env_vars, this.extraPathDirs, baseEnv, process.platform, fallbackPathDirs),
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        record.pid = child.pid;
        record.child = child;
        const writeChunk = (chunk) => {
            if (streamBroken || record.bytesWritten >= MAX_JOB_LOG_BYTES)
                return;
            const remain = MAX_JOB_LOG_BYTES - record.bytesWritten;
            const slice = chunk.length <= remain ? chunk : chunk.subarray(0, remain);
            record.bytesWritten += slice.length;
            try {
                outStream.write(slice);
            }
            catch {
                streamBroken = true;
            }
        };
        child.stdout?.on('data', writeChunk);
        child.stderr?.on('data', writeChunk);
        record.timeoutHandle = setTimeout(() => {
            if (record.status === SHELL_JOB_STATUS.Running) {
                record.errorMessage = `job timed out after ${timeoutSec}s`;
                this.terminateChildTree(child);
            }
        }, timeoutSec * 1000);
        record.timeoutHandle.unref?.();
        let settledNotified = false;
        const notifySettled = () => {
            if (settledNotified)
                return;
            settledNotified = true;
            this.onJobSettled?.();
        };
        child.on('error', (err) => {
            if (record.timeoutHandle)
                clearTimeout(record.timeoutHandle);
            record.status = SHELL_JOB_STATUS.Failed;
            record.errorMessage = err.message;
            record.finishedAtMs = Date.now();
            record.child = undefined;
            endOutStreamSafely();
            notifySettled();
        });
        child.on('close', (code) => {
            if (record.timeoutHandle)
                clearTimeout(record.timeoutHandle);
            if (record.status === SHELL_JOB_STATUS.Running) {
                record.exitCode = code ?? 1;
                record.status = code === 0 ? SHELL_JOB_STATUS.Succeeded : SHELL_JOB_STATUS.Failed;
            }
            record.finishedAtMs = Date.now();
            record.child = undefined;
            endOutStreamSafely();
            notifySettled();
        });
        this.jobs.set(jobId, record);
        if (gen !== this.stopGeneration || signal?.aborted) {
            this.cancelJobRecord(record, 'connector execution cancelled');
            throw new ConnectorRpcError(SC_ERROR_CODES.INTERNAL_ERROR, 'connector execution cancelled');
        }
        return {
            job: this.toJobWire(record),
            sandbox_job_id: jobId,
            output_ref: outputPath,
        };
    }
    async getShellJob(req) {
        const record = this.jobs.get(req.sandbox_job_id);
        if (!record) {
            return {
                job: {
                    sandbox_job_id: req.sandbox_job_id,
                    status: SHELL_JOB_STATUS.Lost,
                    error_message: 'shell job not found on connector',
                },
            };
        }
        return { job: this.toJobWire(record) };
    }
    async stopShellJob(req) {
        const record = this.jobs.get(req.sandbox_job_id);
        if (!record) {
            return {
                job: {
                    sandbox_job_id: req.sandbox_job_id,
                    status: SHELL_JOB_STATUS.Lost,
                },
            };
        }
        this.cancelJobRecord(record, req.reason || 'stopped by caller');
        return { job: this.toJobWire(record) };
    }
    async readShellJobOutput(req) {
        const record = this.jobs.get(req.sandbox_job_id);
        if (!record) {
            return { content: '', next_offset: req.offset ?? 0, truncated: false };
        }
        const offset = Math.max(0, Math.trunc(req.offset ?? 0));
        const limit = Math.min(4 * 1024 * 1024, Math.max(1, Math.trunc(req.limit_bytes ?? 65_536)));
        const st = await stat(record.outputPath).catch(() => null);
        if (!st || offset >= st.size) {
            return {
                content: '',
                next_offset: st ? Math.min(offset, st.size) : offset,
                truncated: false,
                output_ref: record.outputPath,
            };
        }
        const fh = await open(record.outputPath, 'r');
        try {
            const toRead = Math.min(limit, st.size - offset);
            const buf = Buffer.allocUnsafe(toRead);
            let bytesRead = 0;
            while (bytesRead < toRead) {
                const res = await fh.read(buf, bytesRead, toRead - bytesRead, offset + bytesRead);
                if (res.bytesRead === 0)
                    break;
                bytesRead += res.bytesRead;
            }
            const nextOffset = offset + bytesRead;
            return {
                content: buf.subarray(0, bytesRead).toString('utf8'),
                next_offset: nextOffset,
                truncated: nextOffset < st.size,
                output_ref: record.outputPath,
            };
        }
        finally {
            await fh.close();
        }
    }
    pruneFinishedJobs() {
        const finished = [];
        for (const rec of this.jobs.values()) {
            if (rec.status !== SHELL_JOB_STATUS.Running) {
                finished.push(rec);
            }
        }
        if (finished.length <= MAX_RETAINED_FINISHED_JOBS)
            return;
        finished.sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
        const toRemove = finished.slice(0, finished.length - MAX_RETAINED_FINISHED_JOBS);
        for (const rec of toRemove) {
            this.jobs.delete(rec.jobId);
            void unlink(rec.outputPath).catch(() => undefined);
        }
    }
    getActiveJobCount() {
        let runningJobs = 0;
        for (const rec of this.jobs.values()) {
            if (rec.status === SHELL_JOB_STATUS.Running)
                runningJobs += 1;
        }
        return this.activeSyncChildren.size + runningJobs;
    }
    stopAllRunningJobs(reason = 'connector stopped') {
        this.stopGeneration += 1;
        for (const child of this.activeSyncChildren) {
            this.terminateChildTree(child);
        }
        this.activeSyncChildren.clear();
        for (const record of this.jobs.values()) {
            this.cancelJobRecord(record, reason);
        }
        this.pruneFinishedJobs();
    }
    toJobWire(record) {
        return {
            sandbox_job_id: record.jobId,
            status: record.status,
            output_ref: record.outputPath,
            ...(record.exitCode !== undefined ? { exit_code: record.exitCode } : {}),
            ...(record.errorMessage ? { error_message: record.errorMessage } : {}),
            started_at_ms: record.startedAtMs,
            ...(record.finishedAtMs !== undefined ? { finished_at_ms: record.finishedAtMs } : {}),
            ...(record.pid !== undefined
                ? { execution_ref_json: JSON.stringify({ pid: record.pid }) }
                : {}),
        };
    }
}
//# sourceMappingURL=process-handler.js.map