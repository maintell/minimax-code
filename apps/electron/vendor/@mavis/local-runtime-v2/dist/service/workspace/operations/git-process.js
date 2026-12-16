import { realpath } from 'node:fs/promises';
import { addGitObservation, startGitCommandObservation, finishGitCommandObservation, } from '../git-read-observation.js';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify, TextDecoder } from 'node:util';
import { WorkspaceGitCommandError } from '../contracts.js';
const execFile = promisify(execFileCallback);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const DIFF_GIT_PREFIX = Buffer.from('diff --git ');
const DIFF_CC_PREFIX = Buffer.from('diff --cc ');
const DIFF_COMBINED_PREFIX = Buffer.from('diff --combined ');
function buildGitExecOptions(workspace, options) {
    return {
        cwd: resolve(workspace),
        encoding: 'buffer',
        env: gitEnv(options.env),
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        ...(options.timeoutMs !== undefined && options.timeoutMs > 0
            ? { timeout: options.timeoutMs }
            : {}),
        ...(options.signal ? { signal: options.signal } : {}),
    };
}
function isGitCommandTimeoutFailure(error, timeoutMs) {
    return Boolean(error.killed &&
        timeoutMs !== undefined &&
        timeoutMs > 0 &&
        error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
}
function formatGitFailureStderr(err, timedOut, timeoutMs) {
    const rawStderr = bufferToString(err.stderr);
    if (!timedOut)
        return rawStderr || err.message;
    const timeoutMessage = `Git command timed out after ${timeoutMs}ms`;
    const trimmed = rawStderr.trim();
    return trimmed ? `${timeoutMessage}: ${trimmed}` : timeoutMessage;
}
function buildGitFailureResult(error, options) {
    const err = error;
    const timedOut = isGitCommandTimeoutFailure(err, options.timeoutMs);
    const stdoutBytes = Buffer.isBuffer(err.stdout) ? err.stdout : undefined;
    return {
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: bufferToString(err.stdout),
        stderr: formatGitFailureStderr(err, timedOut, options.timeoutMs),
        ...(timedOut ? { timedOut: true } : {}),
        ...(stdoutBytes ? { stdoutBytes } : {}),
    };
}
export async function git(args, workspace, options = {}) {
    if (options.signal?.aborted)
        throw abortError();
    const started = startGitCommandObservation(options.trace);
    try {
        const pending = execFile('git', gitCommandArgs(args), buildGitExecOptions(workspace, options));
        if (options.input !== undefined) {
            // An early Git exit can close stdin before all revisions are written.
            // execFile's completion reports the process failure to the caller.
            pending.child.stdin?.on('error', () => { });
            pending.child.stdin?.end(options.input);
        }
        return toGitRunSuccess(await pending);
    }
    catch (error) {
        if (isAbortFailure(error, options.signal))
            throw abortError();
        addGitObservation(options.trace, 'nonzero_exit_count');
        return buildGitFailureResult(error, options);
    }
    finally {
        finishGitCommandObservation(options.trace, args, started);
    }
}
/**
 * Runs Git without buffering stdout. Review search and untracked enumeration
 * use this path so repository-sized output never crosses execFile.maxBuffer.
 */
export async function gitStream(args, workspace, options) {
    if (options.signal?.aborted)
        throw abortError();
    return new Promise((resolvePromise, reject) => {
        const child = spawn('git', gitCommandArgs(args), {
            cwd: resolve(workspace),
            env: gitEnv(),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        const stdoutDecoder = new TextDecoder();
        const stderrDecoder = new TextDecoder();
        const stderrLimit = options.maxStderrBytes ?? 64 * 1024;
        let stderr = '';
        let settled = false;
        const cleanup = () => options.signal?.removeEventListener('abort', onAbort);
        const finishError = (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(error);
        };
        const onAbort = () => {
            child.kill();
            finishError(abortError());
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', (chunk) => {
            if (settled)
                return;
            const text = stdoutDecoder.decode(chunk, { stream: true });
            if (text)
                options.onStdout(text);
        });
        child.stderr.on('data', (chunk) => {
            if (stderr.length >= stderrLimit)
                return;
            stderr += stderrDecoder.decode(chunk, { stream: true });
            if (stderr.length > stderrLimit)
                stderr = stderr.slice(0, stderrLimit);
        });
        child.on('error', finishError);
        child.on('close', (code) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            const tail = stdoutDecoder.decode();
            if (tail)
                options.onStdout(tail);
            stderr += stderrDecoder.decode();
            resolvePromise({ code: code ?? 1, stderr });
        });
    });
}
export function requireGitSuccess(result, operation) {
    if (result.code !== 0) {
        throw new WorkspaceGitCommandError(operation, result.code, (result.stderr || result.stdout).trim());
    }
    return result;
}
/**
 * Commands whose arguments after `--` are workspace file paths. Those are file names, never
 * pathspec globs or magic: on POSIX hosts `\`, `*`, `[` and a leading `:` are legal name
 * characters, and a glob match would read or change another file. Each path gets the
 * `:(literal)` magic rather than `--literal-pathspecs`, which Git exports to hooks, filters and
 * fsmonitor as `GIT_LITERAL_PATHSPECS=1` and would break their own globs.
 */
const PATHSPEC_COMMANDS = new Set([
    'add',
    'diff',
    'diff-files',
    'diff-index',
    'diff-tree',
    'grep',
    'log',
    'ls-files',
    'restore',
    'rev-list',
    'show',
    'status',
]);
/**
 * A workspace path as a pathspec that matches only that file or directory. An empty path stays
 * empty so Git rejects it; `:(literal)` alone would match the whole working tree.
 */
function literalPathspec(filePath) {
    return filePath ? `:(literal)${filePath}` : filePath;
}
function gitCommandArgs(args) {
    const separator = PATHSPEC_COMMANDS.has(args[0] ?? '') ? args.indexOf('--') : -1;
    const command = separator < 0
        ? args
        : [...args.slice(0, separator + 1), ...args.slice(separator + 1).map(literalPathspec)];
    return ['-c', 'core.quotePath=false', '--no-optional-locks', ...command];
}
function gitEnv(extra) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (key.startsWith('GIT_'))
            delete env[key];
    }
    return extra ? { ...env, ...extra } : env;
}
export function abortError() {
    const error = new Error('Git operation aborted');
    error.name = 'AbortError';
    return error;
}
export function isAbortFailure(error, signal) {
    return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}
function toGitRunSuccess(result) {
    const stdoutBytes = Buffer.isBuffer(result.stdout)
        ? result.stdout
        : Buffer.from(String(result.stdout ?? ''), 'utf-8');
    return {
        code: 0,
        stdout: stdoutBytes.toString('utf-8'),
        stderr: bufferToString(result.stderr),
        stdoutBytes,
    };
}
function bufferToString(value) {
    return Buffer.isBuffer(value) ? value.toString('utf-8') : String(value ?? '');
}
export function isValidUtf8Bytes(bytes) {
    if (!bytes)
        return true;
    try {
        FATAL_UTF8_DECODER.decode(bytes);
        return true;
    }
    catch {
        return false;
    }
}
function isDiffHeaderAt(bytes, offset, allowCombined) {
    if (bytes.subarray(offset, offset + DIFF_GIT_PREFIX.length).equals(DIFF_GIT_PREFIX))
        return true;
    if (!allowCombined)
        return false;
    return (bytes.subarray(offset, offset + DIFF_CC_PREFIX.length).equals(DIFF_CC_PREFIX) ||
        bytes.subarray(offset, offset + DIFF_COMBINED_PREFIX.length).equals(DIFF_COMBINED_PREFIX));
}
export function splitGitDiffBuffers(bytes, allowCombined = false) {
    if (bytes.length === 0)
        return [];
    const starts = [];
    if (isDiffHeaderAt(bytes, 0, allowCombined))
        starts.push(0);
    let newline = bytes.indexOf(0x0a);
    while (newline >= 0) {
        const next = newline + 1;
        if (next < bytes.length && isDiffHeaderAt(bytes, next, allowCombined)) {
            starts.push(next);
        }
        newline = bytes.indexOf(0x0a, next);
    }
    if (starts.length === 0)
        return [];
    return starts.map((start, index) => bytes.subarray(start, starts[index + 1] ?? bytes.length));
}
export async function gitRoot(workspace) {
    const result = await git(['rev-parse', '--show-toplevel'], workspace);
    return result.code === 0 ? result.stdout.trim() : undefined;
}
export async function gitCommonDir(workspace, options = {}) {
    const result = await git(['rev-parse', '--git-common-dir'], workspace, options);
    if (result.code !== 0 || !result.stdout.trim())
        return undefined;
    const commonDir = resolve(workspace, result.stdout.trim());
    try {
        return await realpath(commonDir);
    }
    catch {
        return commonDir;
    }
}
//# sourceMappingURL=git-process.js.map