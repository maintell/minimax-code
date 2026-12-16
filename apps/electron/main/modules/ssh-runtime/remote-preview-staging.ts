import { startSshPerfSpan, sshPerfPathKey, recordSshPerf } from "./perf";
import { isSafeRelativePath } from "./ssh-materialization-cache";
/**
 * Materializes a remote SSH workspace file as a local file so the existing
 * document-preview pipeline can treat it as an ordinary local document.
 *
 * The preview pipeline is path-based end to end: workspace authority, the
 * source registry, the OOXML sanitizer, LibreOffice and QuickLook all need a
 * real local file. Staging is what lets every one of those stay unchanged,
 * rather than teaching each of them to speak SSH.
 *
 * Each staged copy lives in its own private directory so it can become the
 * preview workspace root without exposing any sibling file.
 */
export class SshRemotePreviewStaging {
    constructor(options) {
        this.options = options;
        this.staged = new Map();
        this.inFlight = new Map();
        this.bySender = new Map();
        this.disposed = false;
    }
    /**
     * Stage `filePath` from a remote workspace, reusing a previous copy when the
     * remote revision is unchanged. Returns `null` when the workspace is not a
     * known SSH project or the file could not be read.
     */
    async stage(input) {
        if (this.disposed || input.signal?.aborted)
            return null;
        const projectId = this.options.registry.projectIdForWorkspace(input.runtimeId, input.workspaceDir);
        if (!projectId)
            return null;
        if (!isSafeRelativePath(input.filePath))
            return null;
        const key = `${input.runtimeId}\u0000${input.workspaceDir}\u0000${input.filePath}`;
        let owner = this.bySender.get(input.senderId);
        if (!owner) {
            owner = new Set();
            this.bySender.set(input.senderId, owner);
        }
        const consumer = { senderId: input.senderId, owner, signal: input.signal };
        let attempt = this.inFlight.get(key);
        if (!attempt) {
            attempt = {
                controller: new AbortController(),
                consumers: new Set(),
                promise: Promise.resolve(null),
            };
            const current = attempt;
            // Register consumers before work starts, including synchronous failures.
            current.promise = Promise.resolve()
                .then(() => this.stageUncached(key, input, current))
                .catch((error) => {
                if (current.controller.signal.aborted)
                    return null;
                throw error;
            })
                .finally(() => {
                if (this.inFlight.get(key) === current)
                    this.inFlight.delete(key);
            });
            this.inFlight.set(key, current);
        }
        attempt.consumers.add(consumer);
        const onAbort = () => this.cancelUnownedAttempts();
        input.signal?.addEventListener('abort', onAbort, { once: true });
        try {
            const result = await attempt.promise;
            return this.isConsumerCurrent(consumer) ? result : null;
        }
        finally {
            attempt.consumers.delete(consumer);
            input.signal?.removeEventListener('abort', onAbort);
        }
    }
    async stageUncached(key, input, attempt) {
        const span = startSshPerfSpan('preview.stageRemoteSource', {
            lane: 'document-preview',
            target: sshPerfPathKey(`${input.workspaceDir}:${input.filePath}`),
        });
        if (!this.hasConsumers(attempt))
            return null;
        let file = null;
        let published = false;
        try {
            file = await this.options.materialize({ ...input, signal: attempt.controller.signal });
            if (!file || !this.hasConsumers(attempt)) {
                span.end({ outcome: file ? 'cancelled' : 'error' });
                return null;
            }
            span.mark('downloaded');
            const existing = this.staged.get(key);
            // Only the very same cached copy is reused. A weak revision, or a copy the cache replaced
            // after an app changed it, arrives in a new directory even when the revision is equal.
            if (existing && existing.source.workspaceDir === file.dir) {
                this.trackConsumers(attempt, existing);
                span.end({ outcome: 'cached', bytes: file.sizeBytes });
                return existing.source;
            }
            const source = { workspaceDir: file.dir, filePath: file.fileName };
            // Register ownership before publication; releaseSender must see a copy
            // even in the microtask between materializing it and resolving the caller.
            const entry = { key, source, revision: file.revision, release: file.release };
            this.trackConsumers(attempt, entry);
            this.staged.set(key, entry);
            published = true;
            // A path can have several live revisions. A newer download must not
            // remove a file still used by another preview, including in this window.
            if (existing && !this.isReferenced(existing))
                await this.discard(existing);
            span.end({ outcome: 'ok', bytes: file.sizeBytes });
            return source;
        }
        catch (error) {
            this.options.logger?.warn(`[SshPreviewStaging] failed to stage a remote document: ${String(error)}`);
            span.end({ outcome: 'error' });
            return null;
        }
        finally {
            if (file && !published)
                await this.releaseQuietly(file.release);
        }
    }
    /** Revoke this renderer's pending work and copies without cancelling other consumers. */
    async releaseSender(senderId) {
        const entries = this.bySender.get(senderId);
        this.bySender.delete(senderId);
        this.cancelUnownedAttempts();
        if (!entries)
            return;
        for (const entry of entries) {
            if (this.isReferenced(entry))
                continue;
            await this.discard(entry);
        }
    }
    /** Stop admission immediately. Uncancellable I/O cleans its own late directory before returning. */
    async dispose() {
        this.disposed = true;
        const entries = new Set([
            ...this.staged.values(),
            ...[...this.bySender.values()].flatMap((owned) => [...owned]),
        ]);
        this.bySender.clear();
        this.cancelUnownedAttempts();
        for (const entry of entries)
            await this.discard(entry);
    }
    isConsumerCurrent(consumer) {
        return (!this.disposed &&
            !consumer.signal?.aborted &&
            this.bySender.get(consumer.senderId) === consumer.owner);
    }
    hasConsumers(attempt) {
        return (!attempt.controller.signal.aborted &&
            [...attempt.consumers].some((consumer) => this.isConsumerCurrent(consumer)));
    }
    trackConsumers(attempt, entry) {
        for (const consumer of attempt.consumers) {
            if (this.isConsumerCurrent(consumer))
                consumer.owner.add(entry);
        }
    }
    cancelUnownedAttempts() {
        for (const [key, attempt] of this.inFlight) {
            if (this.hasConsumers(attempt))
                continue;
            attempt.controller.abort();
            this.inFlight.delete(key);
        }
    }
    isReferenced(entry) {
        for (const entries of this.bySender.values()) {
            if (entries.has(entry))
                return true;
        }
        return false;
    }
    async discard(entry) {
        if (this.staged.get(entry.key) === entry)
            this.staged.delete(entry.key);
        await this.releaseQuietly(entry.release);
    }
    async releaseQuietly(release) {
        try {
            await release();
        }
        catch (error) {
            recordSshPerf('preview.stageRemoteSource.cleanupFailed', {
                lane: 'document-preview',
                reason: String(error),
            });
        }
    }
}

