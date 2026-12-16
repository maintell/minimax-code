import { sshExecution } from "./ssh-execution.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { open as promisesOpen, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Transform, pipeline, Readable } from "node:stream";
import { sshProjectIdFromRuntimeId, isDesktopRuntimeId } from "@mavis/shared/desktop-runtime";
import { resolveSshRuntimeTarget, isSafeAbsoluteRemotePath } from "./config";
import { classifySshFailure } from "./errors";
import { LocalFolderChangedError, LocalFolderPermissionError, prepareLocalFolderArchive } from "./local-folder-archive";
import { buildSshFolderUploadSpawnSpec, buildSshAttachmentUploadSpawnSpec, parseSshAttachmentUploadPath, SSH_FOLDER_UPLOAD_TARGET_EXISTS } from "./ssh-command";
/**
 * In-memory (data URL) attachments cross IPC as one string, so they stay bounded. Files and
 * folders on this Desktop are streamed from disk and have no size limit.
 */
export let MAX_SSH_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_BASE64_ATTACHMENT_CHARS = Math.ceil((MAX_SSH_ATTACHMENT_BYTES * 4) / 3) + 4;
/** A transfer fails only after this long without any byte moving in either direction. */
export let SSH_TRANSFER_IDLE_TIMEOUT_MS = 60000;
class UploadContentChangedError extends Error {
    constructor() {
        super('The local file changed while it was being uploaded.');
    }
}
/** On an admission retry compare current local bytes with the verified upload receipt. */
export async function hashLocalAttachment(path) {
    if (typeof path !== 'string' || !isAbsolute(path))
        throw new Error('invalid_input');
    const file = await promisesOpen(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        if (!(await file.stat()).isFile())
            throw new Error('invalid_input');
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false }))
            hash.update(chunk);
        return hash.digest('hex');
    }
    finally {
        await file.close();
    }
}
/** Main-owned selected-file transfer. No workspace directory is synchronized. */
export class SshAttachmentUploader {
    constructor(repository, connections, runCommand, createUploadId = randomUUID) {
        this.repository = repository;
        this.connections = connections;
        this.runCommand = runCommand;
        this.createUploadId = createUploadId;
    }
    async upload(value, options = {}) {
        const input = parseUploadInput(value);
        if (!input)
            return { success: false, error: 'invalid_input' };
        const projectId = sshProjectIdFromRuntimeId(input.runtimeId);
        const projectTarget = projectId ? this.repository.getRuntimeTarget(projectId) : null;
        const connection = projectTarget ? this.connections.get(projectTarget.host) : null;
        const target = projectTarget && connection?.enabled
            ? resolveSshRuntimeTarget(projectTarget, connection)
            : null;
        if (!target)
            return { success: false, error: 'project_not_found' };
        const revision = this.connections.getIdentityRevision(target.host);
        const isCurrentTarget = () => {
            const currentProject = this.repository.getRuntimeTarget(projectId);
            const currentConnection = this.connections.get(target.host);
            return (currentProject &&
                currentConnection?.enabled &&
                this.connections.getIdentityRevision(target.host) === revision &&
                JSON.stringify(resolveSshRuntimeTarget(currentProject, currentConnection)) ===
                    JSON.stringify(target));
        };
        const content = await resolveUploadContent(input);
        if (!content.ok)
            return { success: false, error: content.error };
        if (options.signal?.aborted)
            return { success: false, error: 'cancelled' };
        // The digest is computed from the bytes actually sent, so a file edited during the
        // transfer can never be reported as the version the remote side verified.
        const hash = createHash('sha256');
        let sentBytes = 0;
        const open = () => {
            const guard = new Transform({
                transform(chunk, _encoding, callback) {
                    sentBytes += chunk.byteLength;
                    if (sentBytes > content.sizeBytes) {
                        callback(new UploadContentChangedError());
                        return;
                    }
                    hash.update(chunk);
                    callback(null, chunk);
                },
                flush(callback) {
                    callback(sentBytes === content.sizeBytes ? null : new UploadContentChangedError());
                },
            });
            // `pipeline` destroys the source when the consumer destroys `guard` (cancel, SSH failure,
            // size check), so the local file handle never outlives the transfer.
            pipeline(content.open(), guard, () => undefined);
            return guard;
        };
        const reportProgress = options.onProgress
            ? (transferred) => options.onProgress(transferred, content.sizeBytes)
            : undefined;
        const uploadId = this.createUploadId();
        try {
            const makeSpec = (ready) => {
                if (!isCurrentTarget())
                    throw new Error('upload_target_changed');
                return (content.folder ? buildSshFolderUploadSpawnSpec : buildSshAttachmentUploadSpawnSpec)(target, uploadId, input.fileName, content.sizeBytes, ready);
            };
            reportProgress?.(0);
            const result = this.runCommand
                ? await this.runCommand(makeSpec(':'), open, {
                    ...(options.signal ? { signal: options.signal } : {}),
                    ...(reportProgress ? { onProgress: reportProgress } : {}),
                })
                : await sshExecution.run(target.endpoint, (ready) => makeSpec(ready).args.at(-1), {
                    inputStream: open,
                    ...(reportProgress ? { onInputProgress: reportProgress } : {}),
                    ...(options.signal ? { signal: options.signal } : {}),
                    idleTimeoutMs: SSH_TRANSFER_IDLE_TIMEOUT_MS,
                });
            // A cancel that lands after the host finished (while the process is being cleaned up)
            // still wins: the renderer has already dropped this upload.
            if (options.signal?.aborted)
                return { success: false, error: 'cancelled' };
            if (!isCurrentTarget())
                return { success: false, error: 'project_not_found' };
            if (sentBytes !== content.sizeBytes)
                return { success: false, error: 'upload_failed' };
            const sha256 = hash.digest('hex');
            const receivedSize = /^size=(\d+)$/mu.exec(result.stdout)?.[1];
            const receivedDigest = /^sha256=([a-f0-9]{64})$/mu.exec(result.stdout)?.[1];
            if (Number(receivedSize) !== content.sizeBytes || receivedDigest !== sha256) {
                return { success: false, error: 'upload_failed' };
            }
            const remotePath = parseSshAttachmentUploadPath(result.stdout);
            const expectedSuffix = `/.minimax/ssh-uploads/${uploadId}/${input.fileName}`;
            if (!remotePath ||
                !isSafeAbsoluteRemotePath(remotePath) ||
                !remotePath.endsWith(expectedSuffix)) {
                return { success: false, error: 'upload_failed' };
            }
            if (content.folder) {
                return {
                    success: true,
                    remotePath,
                    sizeBytes: content.folder.fileBytes,
                    sha256,
                    skippedLinks: content.folder.skippedLinks,
                };
            }
            return {
                success: true,
                remotePath,
                sizeBytes: content.sizeBytes,
                sha256,
            };
        }
        catch (error) {
            if (options.signal?.aborted)
                return { success: false, error: 'cancelled' };
            if (error instanceof UploadContentChangedError || error instanceof LocalFolderChangedError) {
                return { success: false, error: 'file_changed' };
            }
            if (error instanceof LocalFolderPermissionError) {
                return { success: false, error: 'permission_denied' };
            }
            if (content.folder &&
                error &&
                typeof error === 'object' &&
                'exitCode' in error &&
                error.exitCode === SSH_FOLDER_UPLOAD_TARGET_EXISTS) {
                return { success: false, error: 'target_exists' };
            }
            return {
                success: false,
                error: error instanceof Error && error.message === 'upload_target_changed'
                    ? 'project_not_found'
                    : mapSshTransferError(error),
            };
        }
    }
}

function parseUploadInput(value) {
    if (!isRecord(value) || !isDesktopRuntimeId(value.runtimeId))
        return null;
    if (!sshProjectIdFromRuntimeId(value.runtimeId))
        return null;
    if (typeof value.fileName !== 'string' || !isSafeFileName(value.fileName))
        return null;
    if (value.mimeType !== undefined && typeof value.mimeType !== 'string')
        return null;
    if (value.transferId !== undefined && !isTransferId(value.transferId))
        return null;
    if (value.declaredSizeBytes !== undefined &&
        (typeof value.declaredSizeBytes !== 'number' ||
            !Number.isSafeInteger(value.declaredSizeBytes) ||
            value.declaredSizeBytes < 0)) {
        return null;
    }
    if (!isRecord(value.source))
        return null;
    const common = {
        runtimeId: value.runtimeId,
        fileName: value.fileName,
        ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
        ...(typeof value.declaredSizeBytes === 'number'
            ? { declaredSizeBytes: value.declaredSizeBytes }
            : {}),
        ...(typeof value.transferId === 'string' ? { transferId: value.transferId } : {}),
    };
    if (value.source.kind === 'local_path' && typeof value.source.path === 'string') {
        return { ...common, source: { kind: 'local_path', path: value.source.path } };
    }
    if (value.source.kind === 'data_url' && typeof value.source.dataUrl === 'string') {
        return { ...common, source: { kind: 'data_url', dataUrl: value.source.dataUrl } };
    }
    if (value.source.kind === 'local_directory' && typeof value.source.path === 'string') {
        return { ...common, source: { kind: 'local_directory', path: value.source.path } };
    }
    return null;
}
async function resolveUploadContent(input) {
    if (input.source.kind === 'data_url') {
        if (input.declaredSizeBytes !== undefined &&
            input.declaredSizeBytes > MAX_SSH_ATTACHMENT_BYTES) {
            return { ok: false, error: 'file_too_large' };
        }
        const match = /^data:[^;,]*(?:;[^;,=]+=[^;,]*)*;base64,([A-Za-z0-9+/=\r\n]+)$/u.exec(input.source.dataUrl);
        if (!match?.[1])
            return { ok: false, error: 'unsupported_source' };
        const encoded = match[1].replace(/[\r\n]/gu, '');
        if (encoded.length > MAX_BASE64_ATTACHMENT_CHARS) {
            return { ok: false, error: 'file_too_large' };
        }
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.byteLength > MAX_SSH_ATTACHMENT_BYTES)
            return { ok: false, error: 'file_too_large' };
        return { ok: true, sizeBytes: bytes.byteLength, open: () => Readable.from([bytes]) };
    }
    if (!isAbsolute(input.source.path))
        return { ok: false, error: 'unsupported_source' };
    const path = input.source.path;
    if (input.source.kind === 'local_directory') {
        try {
            const archive = await prepareLocalFolderArchive(path, input.fileName);
            return {
                ok: true,
                sizeBytes: archive.archiveBytes,
                open: archive.open,
                folder: { fileBytes: archive.fileBytes, skippedLinks: archive.skippedLinks },
            };
        }
        catch (error) {
            return {
                ok: false,
                error: error instanceof LocalFolderPermissionError ? 'permission_denied' : 'file_not_found',
            };
        }
    }
    try {
        const info = await stat(path);
        if (!info.isFile())
            return { ok: false, error: 'file_not_found' };
        return { ok: true, sizeBytes: info.size, open: () => createReadStream(path) };
    }
    catch {
        return { ok: false, error: 'file_not_found' };
    }
}
export function isTransferId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}
function isSafeFileName(value) {
    return (value.length > 0 &&
        value.length <= 255 &&
        value !== '.' &&
        value !== '..' &&
        !/[\\/\u0000-\u001f\u007f]/u.test(value));
}
/** Product error for a failed SSH transfer in either direction. */
export function mapSshTransferError(error) {
    if (hasErrorCode(error, 'ENOENT'))
        return 'ssh_not_found';
    const classified = classifySshFailure(readStderr(error), false);
    switch (classified.code) {
        case 'ssh_auth_failed':
            return 'auth_failed';
        case 'ssh_host_key_untrusted':
            return 'host_key_untrusted';
        case 'ssh_host_unreachable':
            return 'host_unreachable';
        default:
            return 'upload_failed';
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
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
