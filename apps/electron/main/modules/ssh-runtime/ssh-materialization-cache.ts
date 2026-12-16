import { randomBytes, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, open, stat, copyFile, lstat, rm, chmod } from "node:fs/promises";
import path from "node:path";
import { sshProjectIdFromRuntimeId } from "@mavis/shared/desktop-runtime";
import { sshLocalCopyFileName, sshExternalOpenPolicy } from "@mavis/shared/ssh-external-open";
import { isSafeAbsoluteRemotePath } from "./config";
import { recordSshPerf } from "./perf";
import { RemoteFileError } from "./remote-host-adapter";
import { SshMemoryReadCache } from "./ssh-memory-cache";
/** Disk budget of the whole cache (all hosts). Larger files are refused, never truncated. */
export let SSH_MATERIALIZATION_DISK_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * First Runtime read when materializing. It only has to carry the revision; a cache hit then
 * costs one small round trip instead of the Runtime's default 1 MiB range.
 */
const FIRST_CHUNK_BYTES = 64 * 1024;
/** Copies are read-only: an app that changes one makes it fail the identity check. */
const COPY_MODE = 0o400;
/** The attempt was discarded after its partial copy and reservation were released. */
const RETRY = Symbol('retry');
class BudgetExceeded extends Error {
}
/**
 * Local copies of SSH workspace files for consumers that need a real local path: document
 * preview, and opening a file in an app on this Desktop.
 *
 * Copies are named by host, real remote path, local file name and a content (`sha256:`)
 * revision, so the same revision is transferred once and a changed file is never served from a
 * stale copy. The name is part of the key because consumers judge a copy by the name they asked
 * for: an alias of another type must not get the other one's copy. A weak
 * revision (`stat:`, from size and mtime) is never reused: that copy belongs to one request.
 * Each copy is read-only in its own owner-only directory, so it can become a preview workspace
 * root without exposing siblings, and its file identity is checked before reuse. An app on this
 * Desktop gets its own copy, so what it writes never reaches another consumer. The cache is not a
 * sync: nothing written to a copy goes back to the host.
 *
 * Runtime reads go by path, so bytes can come from whatever a link pointed at during the read,
 * and a link switched back leaves no trace in the real path. A transfer therefore ends in a
 * private partial directory and is published only when its digest equals the digest the host
 * reports for the file behind the real path (see `buildRealFileDigestScript`).
 *
 * Every byte on disk counts against the budget: copies in use, copies without a reusable
 * revision, and transfers in flight. Eviction is least-recently-used over idle copies and runs
 * one at a time; when in-use copies leave no room, a new copy is refused (`too_large`).
 */
export class SshMaterializationCache {
    constructor(options) {
        this.options = options;
        this.entries = new Map();
        this.inFlight = new Map();
        this.reservations = new Set();
        this.ready = null;
        this.evicting = Promise.resolve();
        this.disposed = false;
        this.clock = 0;
        this.budget = options.diskBudgetBytes ?? SSH_MATERIALIZATION_DISK_BUDGET_BYTES;
    }
    /**
     * A local copy of `workspaceDir/filePath`. Nothing is written when the file is a link whose
     * target the host cannot report, or, for a preview, when the requested path or the real path
     * behind its symbolic links is sensitive.
     */
    async acquire(input) {
        if (this.disposed || input.signal?.aborted)
            return { ok: false, error: 'cancelled' };
        if (!isSafeRelativePath(input.filePath))
            return { ok: false, error: 'unavailable' };
        const host = this.options.hostOf(input.runtimeId, input.workspaceDir);
        if (!host)
            return { ok: false, error: 'unavailable' };
        const remotePath = path.posix.join(input.workspaceDir, input.filePath);
        const external = input.purpose === 'external' || input.purpose === 'clipboard';
        if (!external && this.isSensitive(remotePath))
            return { ok: false, error: 'sensitive' };
        const fileName = sshLocalCopyFileName(path.posix.basename(remotePath));
        // The name of the returned copy is what the operating system acts on.
        if (input.purpose === 'external' && sshExternalOpenPolicy(fileName) !== 'allowed')
            return { ok: false, error: 'unavailable' };
        const real = await this.resolveRealPath(input, !external);
        if (!real.ok)
            return real;
        await this.ensureRoot();
        const leased = await this.acquireEntry(input, host, real.realPath, fileName, external);
        if (!leased.ok)
            return leased;
        if (!external || !leased.entry.reusable)
            return { ok: true, file: leased.file };
        // A reusable copy is shared; the app gets a copy of it that nobody else reads.
        try {
            return await this.copyForApp(leased.entry, input.signal);
        }
        finally {
            await leased.file.release();
        }
    }
    /**
     * A local copy, for an app on this Desktop, of a file outside every project workspace. As for an
     * `external` copy in `acquire`, program types are refused and sensitive names are not. Without a
     * content revision to name it by, a copy is never reused: each open transfers the file again.
     */
    async acquireHostFile(source, input = {}) {
        const { signal } = input;
        if (this.disposed || signal?.aborted)
            return { ok: false, error: 'cancelled' };
        const fileName = sshLocalCopyFileName(path.posix.basename(source.remotePath));
        if (input.purpose !== 'clipboard' && sshExternalOpenPolicy(fileName) !== 'allowed')
            return { ok: false, error: 'unavailable' };
        const found = await source.probe(signal);
        if (this.disposed || signal?.aborted)
            return { ok: false, error: 'cancelled' };
        if (!found.success) {
            // Missing, or not a regular file: a retry cannot help.
            return {
                ok: false,
                error: found.error === 'file_not_found' ? 'invalid_path' : 'unavailable',
            };
        }
        if (found.sizeBytes > this.budget)
            return { ok: false, error: 'too_large' };
        await this.ensureRoot();
        const reservation = { bytes: 0 };
        this.reservations.add(reservation);
        const partialDir = path.join(this.options.root, `.partial-${randomBytes(8).toString('hex')}`);
        let published = false;
        // Written from the transfer's callback, so kept in one object rather than a narrowed local.
        const refused = { error: null };
        try {
            await this.reserve(reservation, found.sizeBytes);
            await mkdir(partialDir, { mode: 0o700 });
            const partialFile = path.join(partialDir, fileName);
            const downloaded = await source.download(partialFile, {
                ...(signal ? { signal } : {}),
                ...(input.onProgress ? { onProgress: input.onProgress } : {}),
                acceptHostFile: (file) => {
                    // A log can grow after the probe. No eviction here: this runs inside the transfer.
                    const growth = Math.max(0, file.sizeBytes - reservation.bytes);
                    if (this.usedBytes() + growth > this.budget)
                        refused.error = 'too_large';
                    else
                        reservation.bytes += growth;
                    return refused.error === null;
                },
            });
            if (this.disposed || signal?.aborted)
                return { ok: false, error: 'cancelled' };
            if (refused.error)
                return { ok: false, error: refused.error };
            if (!downloaded.success)
                return { ok: false, error: 'unavailable' };
            const identity = await sealCopy(partialFile);
            const dir = path.join(this.options.root, `x-${randomBytes(8).toString('hex')}`);
            await rename(partialDir, dir);
            published = true;
            if (this.disposed) {
                await removeQuietly(dir);
                return { ok: false, error: 'cancelled' };
            }
            const entry = {
                key: path.basename(dir),
                dir,
                fileName,
                sizeBytes: Number(identity.size),
                reusable: false,
                keep: true,
                identity,
                leases: 0,
                lastUsed: ++this.clock,
                removed: false,
            };
            // Accounting moves from the reservation to the entry in one step.
            this.entries.set(entry.key, entry);
            this.reservations.delete(reservation);
            const file = this.lease(entry);
            await this.evict();
            return { ok: true, file };
        }
        catch (error) {
            if (error instanceof BudgetExceeded) {
                recordSshPerf('materialize.refused', { lane: 'materialize', reason: 'budget_full' });
                return { ok: false, error: signal?.aborted ? 'cancelled' : 'too_large' };
            }
            recordSshPerf('materialize.failed', { lane: 'materialize', reason: String(error) });
            return { ok: false, error: signal?.aborted ? 'cancelled' : 'unavailable' };
        }
        finally {
            this.reservations.delete(reservation);
            if (!published)
                await removeQuietly(partialDir);
        }
    }
    /** Total bytes held by reusable copies, for diagnostics and tests. */
    cachedBytes() {
        let total = 0;
        for (const entry of this.entries.values())
            if (entry.reusable)
                total += entry.sizeBytes;
        return total;
    }
    /** Every byte counted against the budget: all copies plus transfers in flight. */
    usedBytes() {
        let total = 0;
        for (const entry of this.entries.values())
            total += entry.sizeBytes;
        for (const reservation of this.reservations)
            total += reservation.bytes;
        return total;
    }
    /** Remove every copy. Consumers still holding a lease lose their file. */
    async dispose() {
        this.disposed = true;
        for (const entry of this.entries.values())
            entry.removed = true;
        this.entries.clear();
        await removeQuietly(this.options.root);
    }
    isSensitive(remotePath) {
        return this.options.isSensitive?.(remotePath) ?? false;
    }
    async resolveRealPath(input, refuseSensitive) {
        let result;
        try {
            result = await this.options.resolveRealPath(input);
        }
        catch {
            result = { status: 'unavailable' };
        }
        if (this.disposed || input.signal?.aborted)
            return { ok: false, error: 'cancelled' };
        if (result.status === 'resolved' && isSafeAbsoluteRemotePath(result.realPath)) {
            if (refuseSensitive && this.isSensitive(result.realPath)) {
                return { ok: false, error: 'sensitive' };
            }
            return {
                ok: true,
                realPath: path.posix.normalize(result.realPath),
                ...(result.sha256 ? { sha256: result.sha256 } : {}),
                ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {}),
            };
        }
        // Without the real path a link may lead anywhere, including to a key: write nothing.
        recordSshPerf('materialize.refused', { lane: 'materialize', reason: result.status });
        return {
            ok: false,
            error: result.status === 'outside_workspace'
                ? 'outside_workspace'
                : result.status === 'broken_link'
                    ? 'invalid_path'
                    : 'unavailable',
        };
    }
    /** Up to three attempts; each one has released what it held before the next one starts. */
    async acquireEntry(input, host, realPath, fileName, keepForApp) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const result = await this.attemptEntry(input, host, realPath, fileName, keepForApp);
            if (result !== RETRY)
                return result;
        }
        return { ok: false, error: 'unavailable' };
    }
    async attemptEntry(input, host, realPath, fileName, keepForApp) {
        // Written from stream callbacks, so kept in one object rather than narrowed locals.
        const state = {
            tooLarge: false,
            sizeKnown: false,
            hit: null,
            key: null,
            ownsInFlight: false,
            settle: null,
            partialDir: null,
            handle: null,
            reservation: null,
        };
        /** Waiters and the next attempt must not wait for this transfer any more. */
        const finishTransfer = () => {
            state.settle?.(null);
            state.settle = null;
            if (state.ownsInFlight && state.key)
                this.inFlight.delete(state.key);
            state.ownsInFlight = false;
        };
        try {
            const result = await this.options.stream({
                runtimeId: input.runtimeId,
                workspaceDir: input.workspaceDir,
                filePath: input.filePath,
                maxBytes: this.budget,
                firstChunkBytes: FIRST_CHUNK_BYTES,
                ...(input.signal ? { signal: input.signal } : {}),
                ...(input.onProgress ? { onProgress: input.onProgress } : {}),
                onMetadata: async (metadata) => {
                    if (metadata.sizeBytes !== undefined && metadata.sizeBytes > this.budget) {
                        state.tooLarge = true;
                        return 'stop';
                    }
                    state.sizeKnown = metadata.sizeBytes !== undefined;
                    if (isContentRevision(metadata.revision)) {
                        const key = cacheKey(host, realPath, fileName, metadata.revision);
                        state.key = key;
                        const existing = this.entries.get(key);
                        const pending = this.inFlight.get(key);
                        if (existing) {
                            state.hit = Promise.resolve(existing);
                            return 'stop';
                        }
                        if (pending) {
                            state.hit = pending;
                            return 'stop';
                        }
                        this.inFlight.set(key, new Promise((resolve) => {
                            state.settle = resolve;
                        }));
                        state.ownsInFlight = true;
                    }
                    state.reservation = { bytes: 0 };
                    this.reservations.add(state.reservation);
                    await this.reserve(state.reservation, metadata.sizeBytes ?? 0);
                    state.partialDir = path.join(this.options.root, `.partial-${randomBytes(8).toString('hex')}`);
                    await mkdir(state.partialDir, { mode: 0o700 });
                    state.handle = await open(path.join(state.partialDir, fileName), 'w', 0o600);
                    return 'continue';
                },
                sink: {
                    write: async (bytes, position) => {
                        const handle = state.handle;
                        if (!handle || !state.reservation)
                            throw new Error('materialization sink is closed');
                        await this.reserve(state.reservation, position + bytes.byteLength);
                        let written = 0;
                        while (written < bytes.byteLength) {
                            const { bytesWritten } = await handle.write(bytes, written, bytes.byteLength - written, position + written);
                            written += bytesWritten;
                        }
                    },
                    truncate: async (size) => {
                        if (!state.handle)
                            throw new Error('materialization sink is closed');
                        await state.handle.truncate(size);
                    },
                },
            });
            if (state.tooLarge)
                return { ok: false, error: 'too_large' };
            if (state.hit) {
                const entry = await untilAborted(state.hit, input.signal);
                // A waiter cancels only itself; the shared transfer goes on for the others.
                if (this.disposed || input.signal?.aborted)
                    return { ok: false, error: 'cancelled' };
                if (!entry || entry.removed || this.entries.get(entry.key) !== entry)
                    return RETRY;
                const file = this.lease(entry);
                if (await this.intact(entry))
                    return { ok: true, file, entry };
                // Changed on disk (an app wrote to it): never serve it again.
                recordSshPerf('materialize.tampered', { lane: 'materialize' });
                this.drop(entry);
                await file.release();
                return RETRY;
            }
            if (!result || result.stopped || !state.handle || !state.partialDir) {
                return { ok: false, error: input.signal?.aborted ? 'cancelled' : 'unavailable' };
            }
            const handle = state.handle;
            state.handle = null;
            await handle.close();
            if (this.disposed)
                return { ok: false, error: 'cancelled' };
            const partialFile = path.join(state.partialDir, fileName);
            const received = (await stat(partialFile)).size;
            // The link could have been switched while the bytes were read: check the target again.
            // A pre-range Runtime reports no length and may have sent only the start of the file, so
            // then the whole file must match, not just the bytes received.
            const after = await this.resolveRealPath({
                ...input,
                contentDigest: true,
                ...(state.sizeKnown ? { contentDigestBytes: received } : {}),
            }, !keepForApp);
            if (!after.ok)
                return after;
            if (after.realPath !== realPath) {
                recordSshPerf('materialize.refused', { lane: 'materialize', reason: 'real_path_changed' });
                return { ok: false, error: 'unavailable' };
            }
            if (!after.sha256) {
                recordSshPerf('materialize.refused', { lane: 'materialize', reason: 'no_digest' });
                return { ok: false, error: 'unavailable' };
            }
            // A longer file was appended to after the read and still starts with these bytes; a
            // shorter one or other leading bytes mean it was replaced, or these are another file's.
            if ((after.sizeBytes !== undefined && after.sizeBytes < received) ||
                after.sha256 !== (await sha256OfFile(partialFile, input.signal))) {
                recordSshPerf('materialize.refused', { lane: 'materialize', reason: 'digest_mismatch' });
                return RETRY;
            }
            const entryKey = state.key ?? `u-${randomBytes(8).toString('hex')}`;
            const dir = path.join(this.options.root, entryKey);
            const identity = await sealCopy(partialFile);
            await rename(state.partialDir, dir);
            state.partialDir = null;
            if (this.disposed) {
                await removeQuietly(dir);
                return { ok: false, error: 'cancelled' };
            }
            const reusable = state.key !== null;
            const entry = {
                key: entryKey,
                dir,
                fileName,
                sizeBytes: Number(identity.size),
                ...(result.revision ? { revision: result.revision } : {}),
                ...(result.mimeType ? { mimeType: result.mimeType } : {}),
                reusable,
                keep: reusable || keepForApp,
                identity,
                leases: 0,
                lastUsed: ++this.clock,
                removed: false,
            };
            // Accounting moves from the reservation to the entry in one step.
            this.entries.set(entryKey, entry);
            this.unreserve(state);
            state.settle?.(entry);
            state.settle = null;
            if (input.signal?.aborted) {
                if (!entry.keep) {
                    this.drop(entry);
                    await removeQuietly(dir);
                }
                return { ok: false, error: 'cancelled' };
            }
            const file = this.lease(entry);
            await this.evict();
            return { ok: true, file, entry };
        }
        catch (error) {
            if (error instanceof BudgetExceeded) {
                recordSshPerf('materialize.refused', { lane: 'materialize', reason: 'budget_full' });
                return { ok: false, error: input.signal?.aborted ? 'cancelled' : 'too_large' };
            }
            recordSshPerf('materialize.failed', { lane: 'materialize', reason: String(error) });
            return { ok: false, error: input.signal?.aborted ? 'cancelled' : 'unavailable' };
        }
        finally {
            // Free the discarded copy and its room before waking waiters: a waiter transfers again at
            // once, and with the room still taken a budget that fits one copy would refuse it.
            await state.handle?.close().catch(() => undefined);
            if (state.partialDir)
                await removeQuietly(state.partialDir);
            this.unreserve(state);
            finishTransfer();
        }
    }
    /** A private copy of `source` for an app on this Desktop; kept after release until evicted. */
    async copyForApp(source, signal) {
        const reservation = { bytes: 0 };
        this.reservations.add(reservation);
        const dir = path.join(this.options.root, `x-${randomBytes(8).toString('hex')}`);
        let published = false;
        try {
            await this.reserve(reservation, source.sizeBytes);
            await mkdir(dir, { mode: 0o700 });
            const target = path.join(dir, source.fileName);
            await copyFile(path.join(source.dir, source.fileName), target);
            const identity = await sealCopy(target);
            if (this.disposed || signal?.aborted)
                return { ok: false, error: 'cancelled' };
            const entry = {
                key: path.basename(dir),
                dir,
                fileName: source.fileName,
                sizeBytes: Number(identity.size),
                ...(source.revision ? { revision: source.revision } : {}),
                ...(source.mimeType ? { mimeType: source.mimeType } : {}),
                reusable: false,
                keep: true,
                identity,
                leases: 0,
                lastUsed: ++this.clock,
                removed: false,
            };
            this.entries.set(entry.key, entry);
            this.reservations.delete(reservation);
            published = true;
            return { ok: true, file: this.lease(entry) };
        }
        catch (error) {
            if (error instanceof BudgetExceeded)
                return { ok: false, error: 'too_large' };
            recordSshPerf('materialize.failed', { lane: 'materialize', reason: String(error) });
            return { ok: false, error: signal?.aborted ? 'cancelled' : 'unavailable' };
        }
        finally {
            this.reservations.delete(reservation);
            if (!published)
                await removeQuietly(dir);
        }
    }
    lease(entry) {
        entry.leases += 1;
        entry.lastUsed = ++this.clock;
        let released = false;
        return {
            dir: entry.dir,
            fileName: entry.fileName,
            path: path.join(entry.dir, entry.fileName),
            sizeBytes: entry.sizeBytes,
            ...(entry.revision ? { revision: entry.revision } : {}),
            ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
            release: async () => {
                if (released)
                    return;
                released = true;
                entry.leases -= 1;
                entry.lastUsed = ++this.clock;
                if (entry.leases === 0 && (entry.removed || !entry.keep)) {
                    this.drop(entry);
                    await removeQuietly(entry.dir);
                }
                else {
                    await this.evict();
                }
            },
        };
    }
    /** Stop counting and serving `entry`; its directory is removed by whoever drops the last use. */
    drop(entry) {
        if (this.entries.get(entry.key) === entry)
            this.entries.delete(entry.key);
        entry.removed = true;
    }
    /** The copy is still the bytes this cache wrote: same file, size, mtime and read-only mode. */
    async intact(entry) {
        try {
            const stats = await lstat(path.join(entry.dir, entry.fileName), { bigint: true });
            return (stats.isFile() &&
                isReadOnlyCopy(Number(stats.mode)) &&
                stats.size === entry.identity.size &&
                stats.mtimeNs === entry.identity.mtimeNs &&
                stats.ino === entry.identity.ino &&
                stats.dev === entry.identity.dev);
        }
        catch {
            return false;
        }
    }
    /** Grow `reservation` to `bytes`, evicting idle copies first; throws when there is no room. */
    async reserve(reservation, bytes) {
        if (bytes <= reservation.bytes)
            return;
        if (bytes > this.budget)
            throw new BudgetExceeded();
        const extra = bytes - reservation.bytes;
        if (this.usedBytes() + extra > this.budget)
            await this.evict(extra);
        if (this.usedBytes() + (bytes - reservation.bytes) > this.budget &&
            this.options.onReclaimablePressure) {
            await this.options.onReclaimablePressure();
            await this.evict(bytes - reservation.bytes);
        }
        // Checked and taken in one step, so concurrent reservations cannot both claim the room.
        if (this.usedBytes() + (bytes - reservation.bytes) > this.budget)
            throw new BudgetExceeded();
        reservation.bytes = Math.max(reservation.bytes, bytes);
    }
    unreserve(state) {
        if (state.reservation)
            this.reservations.delete(state.reservation);
        state.reservation = null;
    }
    /** Make room for `extra` more bytes. Runs one eviction at a time. */
    evict(extra = 0) {
        const run = this.evicting.then(() => this.evictNow(extra));
        this.evicting = run.catch(() => undefined);
        return run;
    }
    /**
     * Least recently used idle copy first. The victim is chosen and unpublished in one step, so a
     * copy leased again while an earlier deletion was awaited is never chosen.
     */
    async evictNow(extra) {
        while (this.usedBytes() + extra > this.budget) {
            let victim = null;
            for (const entry of this.entries.values()) {
                if (entry.leases === 0 && (!victim || entry.lastUsed < victim.lastUsed))
                    victim = entry;
            }
            if (!victim)
                return;
            this.drop(victim);
            await removeQuietly(victim.dir);
        }
    }
    ensureRoot() {
        this.ready ?? (this.ready = (async () => {
            // Copies from an earlier run have no live owner and may be of revisions long gone.
            await rm(this.options.root, { recursive: true, force: true });
            await mkdir(this.options.root, { recursive: true, mode: 0o700 });
            await chmod(this.options.root, 0o700);
        })());
        return this.ready;
    }
}

/**
 * Real-path lookups over the host's data channel, authorized against the persisted project root
 * (never against a workspace named by the request).
 */
export function createSshRealPathResolver(deps) {
    return async ({ runtimeId, workspaceDir, filePath, signal, contentDigest, contentDigestBytes, }) => {
        const projectId = sshProjectIdFromRuntimeId(runtimeId);
        const project = projectId
            ? deps.projects.list().find((candidate) => candidate.id === projectId)
            : undefined;
        if (!project)
            return { status: 'unavailable' };
        const target = path.posix.join(workspaceDir, filePath);
        if (!isWithinRemote(project.workspaceDir, target))
            return { status: 'outside_workspace' };
        try {
            const plane = deps.planes.forHost(project.host);
            if (!plane)
                return { status: 'unavailable' };
            if (contentDigest) {
                const digest = await plane.digestRealFile(project.workspaceDir, target, signal, contentDigestBytes);
                return {
                    status: 'resolved',
                    realPath: digest.realPath,
                    sha256: digest.sha256,
                    sizeBytes: digest.sizeBytes,
                };
            }
            const real = await plane.interactive().resolveRealPath(project.workspaceDir, target, signal);
            return real.resolved
                ? { status: 'resolved', realPath: real.realPath }
                : { status: 'unresolved_link' };
        }
        catch (error) {
            // The real-path script is denied only for leaving the workspace. The digest script is also
            // denied for an unreadable file, so its refusal says nothing about where the file is.
            if (!contentDigest && error instanceof RemoteFileError && error.code === 'denied')
                return { status: 'outside_workspace' };
            // A loop or a link to nothing stays that way; a retry cannot help.
            if (error instanceof RemoteFileError && error.code === 'broken_link')
                return { status: 'broken_link' };
            return { status: 'unavailable' };
        }
    };
}
function isWithinRemote(root, target) {
    const base = path.posix.normalize(root).replace(/(.)\/+$/u, '$1');
    const normalized = path.posix.normalize(target);
    if (base === '/')
        return normalized.startsWith('/');
    return normalized === base || normalized.startsWith(`${base}/`);
}
/** Only a content hash identifies bytes; `stat:` revisions repeat for an in-place same-size edit. */
function isContentRevision(revision) {
    return SshMemoryReadCache.cacheable(revision);
}
/** Windows has one read-only attribute, which `lstat` reports as 0444 whatever `chmod` asked. */
function isReadOnlyCopy(mode) {
    return process.platform === 'win32' ? (mode & 0o222) === 0 : (mode & 0o777) === COPY_MODE;
}
async function sha256OfFile(file, signal) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, signal ? { signal } : {}))
        hash.update(chunk);
    return hash.digest('hex');
}
/** Make a finished copy read-only and record what it looks like on disk. */
async function sealCopy(file) {
    await chmod(file, COPY_MODE);
    const stats = await lstat(file, { bigint: true });
    return { size: stats.size, mtimeNs: stats.mtimeNs, ino: stats.ino, dev: stats.dev };
}
/** Resolves with `promise`, or with null as soon as `signal` aborts. */
function untilAborted(promise, signal) {
    if (!signal)
        return promise;
    if (signal.aborted)
        return Promise.resolve(null);
    return new Promise((resolve, reject) => {
        const onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}
/** Hashed so no remote name reaches the disk path. */
function cacheKey(host, realPath, fileName, revision) {
    return createHash('sha256')
        .update(`${host}\u0000${realPath}\u0000${fileName}\u0000${revision}`)
        .digest('hex')
        .slice(0, 40);
}
async function removeQuietly(target) {
    try {
        await rm(target, { recursive: true, force: true });
    }
    catch (error) {
        recordSshPerf('materialize.cleanupFailed', { lane: 'materialize', reason: String(error) });
    }
}
/**
 * The copy's directory becomes a workspace root; a traversal segment would escape the remote one.
 * The path is one on the POSIX host, whatever this Desktop runs on: only `/` separates segments
 * and a backslash is an ordinary character of a name, even the first one.
 */
export function isSafeRelativePath(value) {
    if (!value || value.length > 4096)
        return false;
    if (/[\u0000-\u001f\u007f]/u.test(value))
        return false;
    if (value.startsWith('/'))
        return false;
    return !value.split('/').some((segment) => segment === '..' || segment === '');
}
