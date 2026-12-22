import { open, readFile, realpath, stat } from 'node:fs/promises';
import path, { resolve } from 'node:path';
import { MAX_CHECK_BYTES, } from '../review-checks/done-checks.js';
import { ASSIGNMENT_EXECUTOR_FEATURE, mapPeerTransportError, PEER_RUNTIME_ERROR_CODES, PeerRuntimeError, } from '../../peer-runtime/index.js';
import { isAssignedByBunny, isRemoteAssignment, } from '../../session-system/index.js';
import { encodeWorkspaceFileChunk, MAX_RAW_CHUNK_BYTES, searchWorkspaceFiles } from '../../workspace/index.js';
import { verifyExecutionTarget } from './remote-coordinator.js';
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;
/**
 * Read-only task file inspection service for Bunny and its explore/verifier subagents (plan §4.6,
 * §6 P3 #2, §10.8). Dispatches by the task's execution location:
 * - local tasks read inside the task's local workspace/project root (symlinks & `..` verified);
 * - remote SSH tasks read via peer DesktopService `readWorkspaceFile` / `searchWorkspaceFiles`
 *   (path & symlink authorization enforced on the SSH host).
 * Never exposes any write, delete, folder upload, or cross-host transfer capability.
 */
export class TaskFilesService {
    options;
    constructor(options) {
        this.options = options;
    }
    async read(input) {
        const taskId = input.task.trim();
        const targetPath = input.path.trim();
        if (!taskId)
            throw new Error('task is required');
        if (!targetPath)
            throw new Error('path is required');
        const offset = normalizeOffset(input.offset);
        const length = normalizeLength(input.length);
        const assignment = await this.requireBunnyTask(taskId);
        if (isRemoteAssignment(assignment)) {
            return this.readRemote(taskId, assignment, { path: targetPath, offset, length });
        }
        return this.readLocal(taskId, { path: targetPath, offset, length });
    }
    async search(input) {
        const taskId = input.task.trim();
        const query = input.query.trim();
        if (!taskId)
            throw new Error('task is required');
        if (!query)
            throw new Error('query is required');
        const limit = normalizeLimit(input.limit);
        const assignment = await this.requireBunnyTask(taskId);
        if (isRemoteAssignment(assignment)) {
            return this.searchRemote(taskId, assignment, query, limit);
        }
        return this.searchLocal(taskId, query, limit);
    }
    async requireBunnyTask(taskId) {
        const assignment = await this.options.tasks.get(taskId);
        if (!isAssignedByBunny(assignment)) {
            throw Object.assign(new Error(`Task is not owned by Bunny: ${taskId}`), {
                code: 'TASK_FILE_ACCESS_DENIED',
            });
        }
        return assignment;
    }
    async readRemote(taskId, assignment, req) {
        const { runtimeId, workspaceDir, client } = await this.connectRemoteWorkspace(taskId, assignment);
        try {
            const resp = await client.readWorkspaceFile({
                workspace: workspaceDir,
                path: req.path,
                offset: req.offset,
                length: req.length,
                maxBytes: req.length,
                raw: true,
            });
            if (resp.error)
                throw new Error(resp.error);
            return buildRemoteReadResult(taskId, req.path, req.offset, resp);
        }
        catch (error) {
            throw mapPeerTransportError(error, runtimeId);
        }
    }
    async searchRemote(taskId, assignment, query, limit) {
        const { runtimeId, workspaceDir, client } = await this.connectRemoteWorkspace(taskId, assignment);
        try {
            const resp = await client.searchWorkspaceFiles({
                workspace: workspaceDir,
                query,
                limit,
            });
            return {
                task: taskId,
                workspaceDir,
                paths: Array.isArray(resp.paths) ? resp.paths : [],
            };
        }
        catch (error) {
            throw mapPeerTransportError(error, runtimeId);
        }
    }
    async connectRemoteWorkspace(taskId, assignment) {
        const runtimeId = assignment.executorRuntimeId;
        if (!runtimeId || !this.options.registry) {
            throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNSUPPORTED_HOST, 'Peer SSH file access is only available inside the Electron Desktop host.');
        }
        const view = this.options.remoteFacts?.readCachedView(taskId, assignment);
        if (this.options.remoteFacts?.isIdentityChanged(taskId)) {
            throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.IDENTITY_CHANGED, 'SSH host identity changed; refusing remote file read.', { runtimeId });
        }
        await this.options.registry.require(runtimeId, ASSIGNMENT_EXECUTOR_FEATURE);
        const workspaceDir = view?.workspaceDir;
        if (!workspaceDir) {
            throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, `Remote workspace directory is not yet known for task ${taskId}.`, { runtimeId });
        }
        const client = await this.options.registry.client(runtimeId);
        await verifyExecutionTarget(client, this.options.remoteFacts, runtimeId, { sessionId: taskId, assignment });
        return { runtimeId, workspaceDir, client };
    }
    async readLocal(taskId, req) {
        const session = await this.requireLocalSession(taskId);
        const allowedRoots = await resolveAllowedLocalRoots(session);
        const resolvedTarget = await resolveSafeLocalFile(session.workspaceDir, req.path, allowedRoots);
        const fileStat = await stat(resolvedTarget);
        if (!fileStat.isFile()) {
            throw Object.assign(new Error(`Not a regular file: ${req.path}`), {
                code: 'TASK_FILE_NOT_A_FILE',
            });
        }
        const sizeBytes = fileStat.size;
        const toRead = Math.max(0, Math.min(req.length, Math.max(0, sizeBytes - req.offset)));
        const buffer = Buffer.alloc(toRead);
        if (toRead > 0) {
            const handle = await open(resolvedTarget, 'r');
            try {
                const { bytesRead } = await handle.read(buffer, 0, toRead, req.offset);
                if (bytesRead !== toRead)
                    throw new Error('Task file changed during read');
            }
            finally {
                await handle.close();
            }
        }
        const truncated = req.offset + toRead < sizeBytes;
        const revision = `stat:${String(sizeBytes)}:${String(Math.trunc(fileStat.mtimeMs))}`;
        return {
            task: taskId,
            path: req.path,
            ...encodeWorkspaceFileChunk(resolvedTarget, buffer),
            sizeBytes,
            offset: req.offset,
            length: toRead,
            truncated,
            ...(truncated ? { nextOffset: req.offset + toRead } : {}),
            revision,
        };
    }
    async searchLocal(taskId, query, limit) {
        const session = await this.requireLocalSession(taskId);
        const paths = await searchWorkspaceFiles(session.workspaceDir, query, limit);
        return {
            task: taskId,
            workspaceDir: session.workspaceDir,
            paths,
        };
    }
    async requireLocalSession(taskId) {
        const session = await this.options.sessions.get(taskId);
        if (!session || session.archived) {
            throw new Error(`Task session is missing or archived: ${taskId}`);
        }
        return session;
    }
}
function normalizeOffset(offset) {
    if (offset === undefined)
        return 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('offset must be a non-negative integer');
    }
    return offset;
}
function normalizeLength(length) {
    if (length === undefined)
        return MAX_RAW_CHUNK_BYTES;
    if (!Number.isSafeInteger(length) || length <= 0) {
        throw new Error('length must be a positive integer');
    }
    return Math.min(length, MAX_RAW_CHUNK_BYTES);
}
function normalizeLimit(limit) {
    if (limit === undefined)
        return DEFAULT_SEARCH_LIMIT;
    if (!Number.isSafeInteger(limit) || limit <= 0)
        return DEFAULT_SEARCH_LIMIT;
    return Math.min(limit, MAX_SEARCH_LIMIT);
}
async function resolveAllowedLocalRoots(session) {
    const candidates = [
        session.workspaceDir,
        session.projectWorkspaceDir,
        session.runLocation?.parentRepoDir,
    ].filter((dir) => typeof dir === 'string' && dir.length > 0);
    const resolved = [];
    for (const dir of candidates) {
        try {
            resolved.push(await realpath(dir));
        }
        catch {
            resolved.push(path.resolve(dir));
        }
    }
    return [...new Set(resolved)];
}
async function resolveSafeLocalFile(workspaceDir, requestedPath, allowedRoots) {
    const candidate = path.isAbsolute(requestedPath)
        ? path.resolve(requestedPath)
        : path.resolve(workspaceDir, requestedPath);
    const realTarget = await realpath(candidate);
    const inside = allowedRoots.some((root) => isWithinRoot(root, realTarget));
    if (!inside) {
        throw Object.assign(new Error(`Path escapes task workspace: ${requestedPath}`), {
            code: 'TASK_FILE_OUTSIDE_WORKSPACE',
        });
    }
    return realTarget;
}
function isWithinRoot(root, target) {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function buildRemoteReadResult(taskId, filePath, offset, resp) {
    const bytes = Buffer.from(resp.content ?? '', resp.encoding === 'base64' ? 'base64' : 'utf8');
    const chunkBytes = bytes.byteLength;
    const sizeBytes = resp.sizeBytes !== undefined ? Number(resp.sizeBytes) : offset + chunkBytes;
    const truncated = resp.truncated === true || offset + chunkBytes < sizeBytes;
    return {
        task: taskId,
        path: filePath,
        ...encodeWorkspaceFileChunk(filePath, bytes),
        sizeBytes,
        offset,
        length: chunkBytes,
        truncated,
        ...(truncated ? { nextOffset: offset + chunkBytes } : {}),
        revision: resp.revision ?? '',
    };
}
function errorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
}
/** A reader for one task's deliveries: relative paths resolve against its workspace. */
export function deliverableReader(workspaceDir) {
    return async (filePath) => {
        const file = resolve(workspaceDir, filePath);
        try {
            const info = await stat(file);
            if (!info.isFile())
                return { unreadable: 'failed', error: 'not a regular file' };
            if (info.size > MAX_CHECK_BYTES)
                return { unreadable: 'too_large', bytes: info.size };
            return (await readFile(file)).toString('utf8');
        }
        catch (error) {
            const code = errorCode(error);
            if (code === 'ENOENT' || code === 'ENOTDIR')
                return undefined;
            return { unreadable: 'failed', error: code ?? String(error) };
        }
    };
}
/** File sizes for one task's deliveries, without reading them. */
export function deliverableSize(workspaceDir) {
    return async (filePath) => {
        try {
            const info = await stat(resolve(workspaceDir, filePath));
            return info.isFile() ? info.size : undefined;
        }
        catch {
            return undefined;
        }
    };
}
//# sourceMappingURL=task-files.js.map