/**
 * Owns one SshHostDataPlane per SSH connection. A plane is rebuilt when the connection's
 * identity (endpoint) changes and closed when the connection is disabled or removed.
 *
 * Defaults follow the real-link measurements in SSH_DATA_PLANE.zh-CN.md: two lanes with bulk
 * pacing at 80 % kept foreground reads and an independent control connection responsive while
 * a large read was running, without slowing the large read.
 */
import { posix } from "node:path";
import { isSafeAbsoluteRemotePath } from "./config.js";
import { RemoteFileError } from "./remote-host-adapter.js";
import { describeProfileTiers } from "./remote-host-scripts.js";
import { sshExecution } from "./ssh-execution.js";
import { stopOwnedSsh } from "./ssh-process.js";
import { SshResidentChannel } from "./ssh-data-channel.js";
import { SshHostDataPlane } from "./ssh-host-data-plane.js";
import { SshMemoryReadCache, SSH_MEMORY_CACHE_HOST_BUDGET_BYTES } from "./ssh-memory-cache.js";
/** Replayed cache hits are split like a host read, so the Renderer sees the same shape. */
const CACHED_REPLAY_CHUNK_BYTES = 1024 * 1024;
export let DEFAULT_BULK_PACING = 0.8;
export class SshDataPlaneRegistry {
    constructor(connections, projects, execution = sshExecution, options = {}) {
        this.connections = connections;
        this.projects = projects;
        this.execution = execution;
        this.planes = new Map();
        /** Content-addressed reads in flight; a concurrent identical read waits and replays. */
        this.inFlight = new Map();
        this.memory = new SshMemoryReadCache(options.memoryCacheBudgetBytes ?? SSH_MEMORY_CACHE_HOST_BUDGET_BYTES);
    }
    /** The plane for an enabled connection, or null. Never falls back to another host. */
    forHost(alias) {
        const connection = this.connections.get(alias);
        if (!connection?.enabled) {
            this.close(alias);
            return null;
        }
        const revision = this.connections.getIdentityRevision(alias);
        const existing = this.planes.get(alias);
        if (existing && existing.revision === revision)
            return existing.plane;
        existing?.plane.close();
        const entry = {
            revision,
            plane: new SshHostDataPlane({
                host: alias,
                bulkLane: true,
                bulkPacing: DEFAULT_BULK_PACING,
                createChannel: (_lane, channelOptions) => {
                    const channel = this.createChannel(connection.endpoint, channelOptions.compression);
                    entry.lastChannel ?? (entry.lastChannel = channel);
                    return channel;
                },
            }),
        };
        this.planes.set(alias, entry);
        return entry.plane;
    }
    close(alias) {
        this.planes.get(alias)?.plane.close();
        this.planes.delete(alias);
        this.memory.clearHost(alias);
    }
    closeAll() {
        for (const alias of [...this.planes.keys()])
            this.close(alias);
    }
    async selfTest(projectId) {
        if (typeof projectId !== 'string')
            return { success: false, error: 'project_not_found' };
        const project = this.projects.list().find((candidate) => candidate.id === projectId);
        if (!project)
            return { success: false, error: 'project_not_found' };
        const plane = this.forHost(project.host);
        if (!plane)
            return { success: false, error: 'connection_disabled' };
        try {
            const adapter = plane.interactive();
            const profile = await adapter.profile();
            const entry = this.planes.get(project.host);
            const measured = await plane.measure();
            const paths = Array.from({ length: 50 }, (_, index) => `${project.workspaceDir.replace(/\/+$/u, '')}/.mcode-self-test-${index}`);
            const statStart = performance.now();
            await plane.statMany(project.workspaceDir, paths);
            const statBatchMs = Math.round(performance.now() - statStart);
            return {
                success: true,
                host: project.host,
                channelStartMs: entry?.lastChannel?.lastStartMs == null
                    ? null
                    : Math.round(entry.lastChannel.lastStartMs),
                os: profile.os,
                arch: profile.arch,
                tiers: describeProfileTiers(profile),
                tools: [...profile.tools].sort(),
                rttMs: Math.round(measured.rttMs),
                bandwidthBytesPerSecond: measured.bandwidthBytesPerSecond,
                chunkBytes: plane.chunkBytes(),
                statBatchMs,
                lanes: 'interactive+bulk',
                bulkPacing: DEFAULT_BULK_PACING,
                bulkCompression: plane.bulkCompression,
            };
        }
        catch (error) {
            return {
                success: false,
                error: 'failed',
                message: error instanceof Error ? ('code' in error && String(error.code)) || error.name : 'error',
            };
        }
    }
    /**
     * Read `[offset, expectedSize)` of one workspace file. Every failure is a stable code so the
     * Renderer can fall back to the Runtime path without showing an error.
     *
     * `request.workspace` only narrows the lexical scope. The host checks the real path against
     * the persisted project root, so a link inside the project cannot become a new boundary.
     */
    async read(input, onChunk, signal) {
        const request = parseDataReadInput(input);
        if (!request)
            return { success: false, error: 'invalid_input' };
        const project = this.projects.list().find((candidate) => candidate.id === request.projectId);
        if (!project)
            return { success: false, error: 'project_not_found' };
        if (!isWithin(project.workspaceDir, request.workspace) ||
            !isWithin(request.workspace, request.path))
            return { success: false, error: 'outside_workspace' };
        const plane = this.forHost(project.host);
        if (!plane)
            return { success: false, error: 'connection_disabled' };
        if (request.digestPrefix)
            return digestPrefix(plane, project.workspaceDir, request, signal);
        const cacheKey = SshMemoryReadCache.cacheable(request.revision)
            ? `${posix.normalize(request.path)}\u0000${request.revision}\u0000${request.offset}\u0000${request.expectedSize}`
            : null;
        const flightKey = cacheKey ? `${project.host}\u0000${cacheKey}` : null;
        const pending = flightKey ? this.inFlight.get(flightKey) : undefined;
        // Each waiter cancels on its own; the shared transfer keeps going for the others.
        if (pending)
            await untilSettledOrAborted(pending, signal);
        if (signal?.aborted)
            return { success: false, error: 'cancelled' };
        const cached = cacheKey ? this.memory.get(project.host, cacheKey) : undefined;
        if (cached) {
            // The Renderer still checks the bytes against the revision; a hit only skips the link.
            let offset = request.offset;
            let chunks = 0;
            for (const part of cached) {
                for (let start = 0; start < part.byteLength; start += CACHED_REPLAY_CHUNK_BYTES) {
                    if (signal?.aborted)
                        return { success: false, error: 'cancelled' };
                    const slice = part.subarray(start, start + CACHED_REPLAY_CHUNK_BYTES);
                    await onChunk(slice, offset);
                    offset += slice.byteLength;
                    chunks += 1;
                }
            }
            return {
                success: true,
                bytesRead: offset - request.offset,
                chunks,
                elapsedMs: 0,
                cached: true,
            };
        }
        const rangeBytes = request.expectedSize - request.offset;
        // Decide before the transfer whether its bytes may be kept, and account for them meanwhile.
        const reserved = cacheKey !== null && this.memory.reserveInFlight(rangeBytes);
        let kept = reserved ? [] : null;
        let keptBytes = 0;
        let settle = null;
        if (reserved && flightKey && !this.inFlight.has(flightKey)) {
            this.inFlight.set(flightKey, new Promise((resolve) => {
                settle = resolve;
            }));
        }
        try {
            const sizeChanged = (fileSize) => request.allowAppend ? fileSize < request.expectedSize : fileSize !== request.expectedSize;
            const result = await plane.readFile(project.workspaceDir, request.path, {
                startOffset: request.offset,
                priority: request.priority ?? 'foreground',
                signal,
                ...(request.allowAppend ? { limitBytes: request.expectedSize, allowGrowth: true } : {}),
                onChunk: async (bytes, offset, fileSize) => {
                    if (sizeChanged(fileSize))
                        throw new RemoteFileError('changed');
                    if (kept) {
                        keptBytes += bytes.byteLength;
                        if (keptBytes > rangeBytes)
                            kept = null;
                        else
                            kept.push(bytes);
                    }
                    await onChunk(bytes, offset);
                },
            });
            if (sizeChanged(result.fileSize) ||
                request.offset + result.bytesRead !== request.expectedSize)
                return { success: false, error: 'changed' };
            if (cacheKey && kept)
                this.memory.set(project.host, cacheKey, kept);
            return {
                success: true,
                bytesRead: result.bytesRead,
                chunks: result.chunks,
                elapsedMs: Math.round(result.elapsedMs),
            };
        }
        catch (error) {
            return dataReadFailure(error, signal);
        }
        finally {
            if (reserved)
                this.memory.releaseInFlight(rangeBytes);
            if (settle && flightKey) {
                this.inFlight.delete(flightKey);
                settle();
            }
        }
    }
    createChannel(endpoint, compression) {
        return new SshResidentChannel({
            spawn: async (script, signal) => {
                const mode = await this.execution.selectMode(endpoint, { signal });
                return this.execution.spawn(endpoint, mode, script, {
                    signal,
                    ...(compression ? { compression } : {}),
                });
            },
            stop: stopOwnedSsh,
        });
    }
}

function dataReadFailure(error, signal) {
    if (signal?.aborted)
        return { success: false, error: 'cancelled' };
    if (error instanceof RemoteFileError) {
        if (error.code === 'changed')
            return { success: false, error: 'changed' };
        if (error.code === 'not_found' || error.code === 'not_file')
            return { success: false, error: 'not_found' };
        if (error.code === 'denied')
            return { success: false, error: 'denied' };
    }
    return { success: false, error: 'unavailable' };
}
/**
 * The host's digest of `[0, expectedSize)`. Only the Renderer holds the whole snapshot (the
 * Runtime served its first range), so the Renderer compares; a host that cannot hash fails here.
 */
async function digestPrefix(plane, workspaceDir, request, signal) {
    const startedAt = performance.now();
    try {
        const digest = await plane.digestRealFile(workspaceDir, request.path, signal, request.expectedSize);
        if (digest.sizeBytes < request.expectedSize)
            return { success: false, error: 'changed' };
        return {
            success: true,
            bytesRead: 0,
            chunks: 0,
            elapsedMs: Math.round(performance.now() - startedAt),
            prefixSha256: digest.sha256,
        };
    }
    catch (error) {
        return dataReadFailure(error, signal);
    }
}
/** Resolves when `promise` settles or `signal` aborts, whichever comes first; never rejects. */
function untilSettledOrAborted(promise, signal) {
    if (!signal)
        return promise.then(noop, noop);
    if (signal.aborted)
        return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            signal.removeEventListener('abort', done);
            resolve();
        };
        signal.addEventListener('abort', done, { once: true });
        promise.then(done, done);
    });
}
function noop() { }
function parseDataReadInput(value) {
    if (!value || typeof value !== 'object')
        return null;
    const input = value;
    const { projectId, workspace, path, offset, expectedSize, priority, revision, allowAppend, digestPrefix: wantsDigest, } = input;
    if (typeof projectId !== 'string' || typeof workspace !== 'string' || typeof path !== 'string')
        return null;
    if (!isSafeAbsoluteRemotePath(workspace) || !isSafeAbsoluteRemotePath(path))
        return null;
    if (typeof offset !== 'number' ||
        typeof expectedSize !== 'number' ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(expectedSize) ||
        offset < 0 ||
        offset >= expectedSize)
        return null;
    if (priority !== undefined &&
        priority !== 'foreground' &&
        priority !== 'edit' &&
        priority !== 'background')
        return null;
    return {
        projectId,
        workspace,
        path,
        offset,
        expectedSize,
        ...(priority ? { priority } : {}),
        ...(typeof revision === 'string' && revision.length <= 256 ? { revision } : {}),
        ...(allowAppend === true ? { allowAppend: true } : {}),
        ...(wantsDigest === true ? { digestPrefix: true } : {}),
    };
}
/** Lexical containment; the host repeats the check by real path before reading. */
function isWithin(root, path) {
    const base = posix.normalize(root).replace(/\/+$/u, '') || '/';
    const target = posix.normalize(path);
    return base === '/' || target === base || target.startsWith(`${base}/`);
}
