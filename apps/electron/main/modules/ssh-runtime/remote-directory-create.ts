import { posix } from "node:path";
import { sshExecution } from "./ssh-execution.js";
import { sshOperationStatus } from "./errors.js";
import { isSafeAbsoluteRemotePath } from "./config";
import { classifySshFailure } from "./errors";
import { startSshPerfSpan } from "./perf";
import { quoteRemoteShellArg, buildSshExecArgs } from "./ssh-command";
const DIRECTORY_CREATE_MARKER = '__MCODE_SSH_DIRECTORY_CREATE_V1__';
/** Most filesystems refuse a single path component longer than this. */
const MAX_REMOTE_PATH_SEGMENT_BYTES = 255;
/** A single recursive mkdir over a slow link; the exec default is 45s. */
const CREATE_TIMEOUT_MS = 15000;
const CREATE_MAX_OUTPUT_BYTES = 16 * 1024;
/** The logical target path, so a trailing slash is absorbed and the root stays the root. */
export function resolveRemoteDirectoryTarget(rawPath) {
    return posix.normalize(rawPath.trim()).replace(/\/+$/u, '');
}
/**
 * The whole target path, never a single name: a path that could escape its parent or reach
 * a shell is refused before any remote command runs.
 */
export function validateRemoteDirectoryPath(rawPath) {
    const trimmed = rawPath.trim();
    if (!trimmed.startsWith('/'))
        return false;
    if (/[\u0000-\u001f\u007f]/u.test(trimmed))
        return false;
    const segments = trimmed.replace(/\/+$/u, '').split('/').filter(Boolean);
    // The root itself cannot be created, so at least one real component is required.
    if (segments.length === 0)
        return false;
    if (segments.some((segment) => segment === '.' || segment === '..'))
        return false;
    if (segments.some((segment) => Buffer.byteLength(segment, 'utf8') > MAX_REMOTE_PATH_SEGMENT_BYTES))
        return false;
    return isSafeAbsoluteRemotePath(resolveRemoteDirectoryTarget(rawPath));
}
export function buildRemoteDirectoryCreateCommand(targetPath) {
    const quotedTarget = quoteRemoteShellArg(targetPath);
    return [
        `printf '${DIRECTORY_CREATE_MARKER}\\0'`,
        // `-L` catches a dangling symlink, which `-e` alone reports as absent.
        `if [ -e ${quotedTarget} ] || [ -L ${quotedTarget} ]; then printf 'status=exists\\0'`,
        `elif err="$(LC_ALL=C mkdir -p -- ${quotedTarget} 2>&1)"; then if (CDPATH= cd -- ${quotedTarget} 2>/dev/null && pwd -P >/dev/null); then printf 'status=created\\0'; else printf 'status=access_denied\\0'; fi`,
        // Another process created a non-directory at the target between the check and mkdir.
        `elif [ -e ${quotedTarget} ] || [ -L ${quotedTarget} ]; then printf 'status=exists\\0'`,
        `else printf 'status=mkdir_failed\\0err=%s\\0' "$err"`,
        'fi',
    ].join('; ');
}
export function parseRemoteDirectoryCreateOutput(alias, rawPath, targetPath, output) {
    const failed = (status, errorSummary) => ({
        result: { alias, path: rawPath, status },
        ...(errorSummary === undefined ? {} : { errorSummary }),
    });
    const markerIndex = output.indexOf(DIRECTORY_CREATE_MARKER);
    if (markerIndex < 0)
        return failed('probe_failed');
    const fields = output
        .slice(markerIndex + DIRECTORY_CREATE_MARKER.length)
        .split('\0')
        .filter(Boolean);
    switch (fields[0]) {
        case 'status=created':
            return { result: { alias, path: rawPath, status: 'created', createdPath: targetPath } };
        case 'status=exists':
            return failed('exists');
        case 'status=access_denied':
            return failed('access_denied');
        case 'status=mkdir_failed':
            return failed(classifyMkdirError(fields[1] ?? ''), fields[1]?.slice('err='.length));
        default:
            return failed('probe_failed');
    }
}
/**
 * `mkdir` only says why in prose, and the same sentence means different things
 * depending on which race produced it.
 */
function classifyMkdirError(errorText) {
    if (/permission denied|operation not permitted|read-only file system/iu.test(errorText))
        return 'access_denied';
    // The post-check already excluded the target itself, so reaching here means the target is
    // still absent: BSD and GNU `mkdir -p` print these when a parent component is a regular
    // file or a dangling symlink.
    if (/not a directory|file exists|no such file or directory/iu.test(errorText))
        return 'not_a_directory';
    return 'failed';
}
/** Create the target directory and every missing parent above it. */
export async function createRemoteDirectory(connection, rawPath, runCommand, options = {}) {
    const { alias } = connection;
    if (!validateRemoteDirectoryPath(rawPath))
        return { result: { alias, path: rawPath, status: 'invalid_path' } };
    const targetPath = resolveRemoteDirectoryTarget(rawPath);
    const remoteCommand = buildRemoteDirectoryCreateCommand(targetPath);
    const span = startSshPerfSpan('ssh-exec.directory-create', { lane: 'ssh-exec', alias });
    try {
        const result = await (runCommand ??
            ((_command, _args) => sshExecution.run(connection.endpoint, remoteCommand, {
                timeoutMs: CREATE_TIMEOUT_MS,
                maxOutputBytes: CREATE_MAX_OUTPUT_BYTES,
                // A caller that needs a different budget states it explicitly.
                ...options,
            })))('ssh', buildSshExecArgs(connection.endpoint, '-T', remoteCommand));
        span.end({ outcome: 'ok', stdoutBytes: result.stdout.length });
        return parseRemoteDirectoryCreateOutput(alias, rawPath, targetPath, result.stdout);
    }
    catch (error) {
        span.end({ outcome: 'error' });
        const status = sshOperationStatus(error);
        if (status)
            return { result: { alias, path: rawPath, status } };
        if (hasErrorCode(error, 'ENOENT'))
            return { result: { alias, path: rawPath, status: 'ssh_not_found' } };
        if (isTimedOut(error))
            return { result: { alias, path: rawPath, status: 'unreachable' } };
        const classified = classifySshFailure(readStderr(error), false);
        switch (classified.code) {
            case 'ssh_auth_failed':
                return { result: { alias, path: rawPath, status: 'auth_failed' } };
            case 'ssh_host_key_untrusted':
                return { result: { alias, path: rawPath, status: 'host_key_untrusted' } };
            case 'ssh_host_unreachable':
                return { result: { alias, path: rawPath, status: 'unreachable' } };
            case 'ssh_algorithm_unsupported':
                return { result: { alias, path: rawPath, status: 'algorithm_unsupported' } };
            case 'ssh_connection_rejected':
                return { result: { alias, path: rawPath, status: 'connection_rejected' } };
            default:
                return { result: { alias, path: rawPath, status: 'probe_failed' } };
        }
    }
}
function readStderr(error) {
    return error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr
        : '';
}
function hasErrorCode(error, code) {
    return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
}
function isTimedOut(error) {
    return Boolean(error && typeof error === 'object' && 'killed' in error && error.killed === true);
}
