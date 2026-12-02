import { randomBytes, createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join, dirname, posix } from "node:path";
import { sshProjectIdFromRuntimeId, isDesktopRuntimeId } from "@mavis/shared/desktop-runtime";
import { SSH_TRANSFER_IDLE_TIMEOUT_MS, mapSshTransferError, isTransferId } from "./attachment-upload";
import { resolveSshRuntimeTarget, isSafeAbsoluteRemotePath } from "./config";
import { buildSshFileDownloadScript, SSH_FILE_DOWNLOAD_REAL_PATH_HEADER, SSH_FILE_DOWNLOAD_HEADER, SSH_FILE_DOWNLOAD_NOT_FOUND, SSH_FILE_DOWNLOAD_DENIED, SSH_FILE_DOWNLOAD_CHANGED } from "./ssh-command";
import { sshExecution } from "./ssh-execution";
const MAX_HEADER_BYTES = 128;
/** Room for the real-path line of a host-scope download: a 4 KiB path, in any encoding. */
const MAX_REAL_PATH_HEADER_BYTES = 16 * 1024;
class DownloadProtocolError extends Error {
}
/**
 * Copies one file from an SSH project to a path on this Desktop over the user's own SSH
 * connection. The remote MCode is not involved, so this works with any version on the host.
 *
 * Bytes go to a private partial file next to the destination and replace it only after the
 * size and the host's sha256 both match what arrived.
 */
export class SshFileDownloader {
    constructor(repository, connections, runCommand) {
        this.repository = repository;
        this.connections = connections;
        this.runCommand = runCommand;
    }
    /** Parse renderer input and resolve the remote file, without touching the network. */
    resolve(value) {
        const input = parseDownloadInput(value);
        if (!input)
            return null;
        const projectId = sshProjectIdFromRuntimeId(input.runtimeId);
        const projectTarget = projectId ? this.repository.getRuntimeTarget(projectId) : null;
        const connection = projectTarget ? this.connections.get(projectTarget.host) : null;
        const target = projectTarget && connection?.enabled
            ? resolveSshRuntimeTarget(projectTarget, connection)
            : null;
        if (!target)
            return null;
        const remote = resolveRemotePath(this.repository, target, input);
        return remote ? { target, workspaceDir: input.workspaceDir, ...remote } : null;
    }
    /**
     * Where a path really leads and how long the file is; sends no file bytes. Used for host-scope
     * paths and for a workspace link whose real file lies outside the workspace: the script runs in
     * host scope either way, so it reports the real path.
     */
    async probe(value, options = {}) {
        const resolved = this.resolve(value);
        if (!resolved)
            return { success: false, error: 'invalid_input' };
        try {
            const script = buildSshFileDownloadScript(resolved.workspaceDir, resolved.remotePath, {
                scope: 'host',
                probeOnly: true,
            });
            const { stdout } = await this.run(resolved.target, script, {
                idleTimeoutMs: SSH_TRANSFER_IDLE_TIMEOUT_MS,
                maxOutputBytes: MAX_REAL_PATH_HEADER_BYTES,
                ...(options.signal ? { signal: options.signal } : {}),
            });
            const lines = stdout.split('\n');
            const realPath = lines.find((line) => line.startsWith(SSH_FILE_DOWNLOAD_REAL_PATH_HEADER));
            const size = lines.find((line) => line.startsWith(SSH_FILE_DOWNLOAD_HEADER));
            const sizeBytes = Number(size?.slice(SSH_FILE_DOWNLOAD_HEADER.length) ?? NaN);
            if (!realPath || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
                return { success: false, error: 'download_failed' };
            }
            return {
                success: true,
                realPath: realPath.slice(SSH_FILE_DOWNLOAD_REAL_PATH_HEADER.length),
                sizeBytes,
            };
        }
        catch (error) {
            if (options.signal?.aborted)
                return { success: false, error: 'cancelled' };
            return { success: false, error: mapDownloadError(error) };
        }
    }
    run(target, script, options) {
        return this.runCommand
            ? this.runCommand(target, script, options)
            : sshExecution.run(target.endpoint, script, options);
    }
    async download(value, localPath, options = {}) {
        if (!parseDownloadInput(value))
            return { success: false, error: 'invalid_input' };
        const resolved = this.resolve(value);
        if (!resolved)
            return { success: false, error: 'project_not_found' };
        const { target, workspaceDir, remotePath, scope } = resolved;
        // A workspace link whose real file lies outside the workspace is downloaded in host scope so
        // `realPath` is reported and `acceptHostFile` re-checks the cache budget before writing.
        const effectiveScope = options.acceptHostFile ? 'host' : scope;
        if (options.signal?.aborted)
            return { success: false, error: 'cancelled' };
        const revision = this.connections.getIdentityRevision(target.host);
        if (options.expectedIdentityRevision !== undefined &&
            revision !== options.expectedIdentityRevision) {
            return { success: false, error: 'project_not_found' };
        }
        const partialPath = join(dirname(localPath), `.mcode-${randomBytes(12).toString('hex')}.mcode-download`);
        let output;
        try {
            output = createWriteStream(partialPath, { flags: 'wx', mode: 0o600 });
            await new Promise((resolve, reject) => {
                output.once('open', () => resolve());
                output.once('error', reject);
            });
        }
        catch {
            return { success: false, error: 'write_failed' };
        }
        const hash = createHash('sha256');
        let header = Buffer.alloc(0);
        let realPath = null;
        /** The caller refused the file behind the path. */
        let hostFileRefused = false;
        let totalBytes = null;
        let receivedBytes = 0;
        let writeError = null;
        output.on('error', (error) => {
            writeError ?? (writeError = error);
        });
        // Without a header (the script exited early), every byte is framing for the exit status.
        let passthrough = false;
        const filterOutput = (bytes, flow) => {
            if (passthrough)
                return bytes;
            let rest = bytes;
            if (totalBytes === null) {
                header = Buffer.concat([header, rest]);
                let newline = header.indexOf(10);
                if (effectiveScope === 'host' && realPath === null && newline >= 0) {
                    const line = header.subarray(0, newline).toString('utf8');
                    if (line.startsWith(SSH_FILE_DOWNLOAD_REAL_PATH_HEADER)) {
                        realPath = line.slice(SSH_FILE_DOWNLOAD_REAL_PATH_HEADER.length);
                        header = header.subarray(newline + 1);
                        newline = header.indexOf(10);
                    }
                }
                if (newline < 0) {
                    const limit = effectiveScope === 'host' && realPath === null
                        ? MAX_REAL_PATH_HEADER_BYTES
                        : MAX_HEADER_BYTES;
                    if (header.byteLength > limit)
                        throw new DownloadProtocolError();
                    return Buffer.alloc(0);
                }
                const line = header.subarray(0, newline).toString('utf8');
                if (!line.startsWith(SSH_FILE_DOWNLOAD_HEADER)) {
                    passthrough = true;
                    const all = header;
                    header = Buffer.alloc(0);
                    return all;
                }
                rest = header.subarray(newline + 1);
                header = Buffer.alloc(0);
                const size = Number(line.slice(SSH_FILE_DOWNLOAD_HEADER.length));
                if (!Number.isSafeInteger(size) || size < 0)
                    throw new DownloadProtocolError();
                if (effectiveScope === 'host') {
                    if (realPath === null)
                        throw new DownloadProtocolError();
                    if (!isSafeAbsoluteRemotePath(realPath) ||
                        options.acceptHostFile?.({ realPath, sizeBytes: size }) === false) {
                        hostFileRefused = true;
                        throw new DownloadProtocolError();
                    }
                }
                totalBytes = size;
                options.onProgress?.(0, size);
            }
            const remaining = totalBytes - receivedBytes;
            if (remaining <= 0)
                return rest;
            const body = rest.subarray(0, remaining);
            if (body.byteLength > 0) {
                receivedBytes += body.byteLength;
                hash.update(body);
                if (!output.write(body)) {
                    flow.pause();
                    output.once('drain', flow.resume);
                }
                options.onProgress?.(receivedBytes, totalBytes);
            }
            return rest.subarray(body.byteLength);
        };
        const execution = {
            filterOutput,
            idleTimeoutMs: SSH_TRANSFER_IDLE_TIMEOUT_MS,
            maxOutputBytes: 64 * 1024,
            ...(options.signal ? { signal: options.signal } : {}),
        };
        let published = false;
        try {
            const script = buildSshFileDownloadScript(workspaceDir, remotePath, {
                scope: effectiveScope,
            });
            const result = await this.run(target, script, execution);
            await closeStream(output);
            // The transfer stays cancellable until the destination is replaced.
            if (options.signal?.aborted)
                return { success: false, error: 'cancelled' };
            if (writeError)
                return { success: false, error: 'write_failed' };
            if (this.connections.getIdentityRevision(target.host) !== revision) {
                return { success: false, error: 'project_not_found' };
            }
            const sha256 = hash.digest('hex');
            const reported = /^sha256=([a-f0-9]{64})$/mu.exec(result.stdout)?.[1];
            if (totalBytes === null || receivedBytes !== totalBytes || reported !== sha256) {
                return { success: false, error: 'download_failed' };
            }
            try {
                await rename(partialPath, localPath);
            }
            catch {
                return { success: false, error: 'write_failed' };
            }
            published = true;
            return { success: true, localPath, sizeBytes: receivedBytes, sha256 };
        }
        catch (error) {
            if (options.signal?.aborted)
                return { success: false, error: 'cancelled' };
            if (writeError)
                return { success: false, error: 'write_failed' };
            // SSH reports any throw from the output filter as a broken channel.
            if (hostFileRefused)
                return { success: false, error: 'permission_denied' };
            return { success: false, error: mapDownloadError(error) };
        }
        finally {
            if (!output.closed)
                output.destroy();
            if (!published)
                await rm(partialPath, { force: true }).catch(() => undefined);
        }
    }
}

function closeStream(stream) {
    if (stream.closed)
        return Promise.resolve();
    return new Promise((resolve, reject) => {
        stream.once('error', reject);
        stream.end(() => resolve());
    });
}
function mapDownloadError(error) {
    if (error instanceof DownloadProtocolError)
        return 'download_failed';
    const exitCode = error && typeof error === 'object' && 'exitCode' in error ? error.exitCode : undefined;
    if (exitCode === SSH_FILE_DOWNLOAD_NOT_FOUND)
        return 'file_not_found';
    if (exitCode === SSH_FILE_DOWNLOAD_DENIED)
        return 'permission_denied';
    // The path was switched to another file while it was being opened; a retry may succeed.
    if (exitCode === SSH_FILE_DOWNLOAD_CHANGED)
        return 'download_failed';
    const mapped = mapSshTransferError(error);
    return mapped === 'upload_failed' ? 'download_failed' : mapped;
}
function parseDownloadInput(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return null;
    const record = value;
    if (!isDesktopRuntimeId(record.runtimeId) || !sshProjectIdFromRuntimeId(record.runtimeId)) {
        return null;
    }
    if (typeof record.workspaceDir !== 'string' || !isSafeAbsoluteRemotePath(record.workspaceDir)) {
        return null;
    }
    if (typeof record.path !== 'string' || !record.path || record.path.length > 4096)
        return null;
    if (/[\u0000-\u001f\u007f]/u.test(record.path))
        return null;
    if (record.transferId !== undefined && !isTransferId(record.transferId))
        return null;
    return {
        runtimeId: record.runtimeId,
        workspaceDir: record.workspaceDir,
        path: record.path,
        ...(typeof record.transferId === 'string' ? { transferId: record.transferId } : {}),
    };
}
/**
 * The request must name a persisted project workspace on the same host: that is what binds it to
 * this host and account. A path inside that workspace is a workspace-scope request; any other
 * path is a host-scope request (see `SshFileScope`).
 */
function resolveRemotePath(repository, target, input) {
    const absolutePath = posix.isAbsolute(input.path)
        ? posix.normalize(input.path)
        : posix.join(input.workspaceDir, input.path);
    if (!isSafeAbsoluteRemotePath(absolutePath) || input.path.split('/').includes('..'))
        return null;
    const workspaces = new Set([
        target.workspaceDir,
        ...repository.list().flatMap((project) => {
            const candidate = repository.getRuntimeTarget(project.id);
            return candidate?.host === target.host ? [candidate.workspaceDir] : [];
        }),
    ]);
    if (!workspaces.has(input.workspaceDir))
        return null;
    const relative = posix.relative(input.workspaceDir, absolutePath);
    // The workspace itself is a directory, never a file to transfer.
    if (!relative)
        return null;
    const outside = relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative);
    return { remotePath: absolutePath, scope: outside ? 'host' : 'workspace' };
}
