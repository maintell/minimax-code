import { AsyncSemaphore, normalizeWorkspaceIndexingConcurrency } from '../scan/async-semaphore.js';
import { resolveWorkspaceCollectionPolicy, } from '../capture/collection-policy.js';
import { KeyedOperationQueue } from '../../../../infra/util/keyed-operation-queue.js';
import { WorkspaceIndexingMetrics } from '../scan/metrics.js';
import { WorkspaceIndexingCancellations } from './revision-cancellation.js';
import { normalizeWorkspaceRevisionSchedule } from './revision-context.js';
import { WorkspaceRevisionPolicyGate } from './revision-policy-gate.js';
import { WorkspaceRevisionRunner } from './revision-runner.js';
/** Default interval between two polls of the durable remote queue. */
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_CONCURRENT_REVISIONS = 2;
const DEFAULT_MAX_CONCURRENT_INSTALLS = 1;
/**
 * Schedules remote indexing work: which Revisions are due, how many run at
 * once, and when a session's work stops. What a due Revision actually does is
 * owned by `WorkspaceRevisionRunner`, so a stage can never reach the in-flight
 * table or the poll timer.
 */
export class WorkspaceIndexingRemoteWorker {
    store;
    isEnabled;
    nowMs;
    metrics;
    getCollectionPolicy;
    policyWorkspaceVersion;
    cancellations = new WorkspaceIndexingCancellations();
    runner;
    revisionSemaphore;
    inFlight = new Map();
    sessionOperations = new KeyedOperationQueue();
    closed = false;
    closePromise;
    timer;
    /** How often `start` polls; a backlog read by a poll stays fresh for two of them. */
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
    scheduledOperations = new Map();
    schedule(operation) {
        const id = Symbol('workspace-indexing-operation');
        this.scheduledOperations.set(id, this.runScheduledOperation(id, operation));
    }
    async runScheduledOperation(id, operation) {
        try {
            await operation();
        }
        catch {
            // Admission and polling are best effort; the next poll can retry work.
        }
        finally {
            this.scheduledOperations.delete(id);
        }
    }
    async indexingEnabled() {
        try {
            return await this.isEnabled();
        }
        catch {
            return false;
        }
    }
    constructor(options) {
        this.store = options.store;
        this.isEnabled = options.isEnabled ?? (async () => true);
        this.nowMs = options.nowMs ?? Date.now;
        this.metrics = options.metrics ?? new WorkspaceIndexingMetrics();
        this.getCollectionPolicy = options.getCollectionPolicy;
        this.policyWorkspaceVersion = resolveWorkspaceCollectionPolicy(this.getCollectionPolicy).workspaceVersion;
        this.revisionSemaphore = new AsyncSemaphore(normalizeWorkspaceIndexingConcurrency(options.maxConcurrentRevisions, DEFAULT_MAX_CONCURRENT_REVISIONS));
        this.runner = new WorkspaceRevisionRunner({
            store: options.store,
            remote: options.remote,
            semanticIndexStore: options.semanticIndexStore,
            installSemaphore: new AsyncSemaphore(normalizeWorkspaceIndexingConcurrency(options.maxConcurrentInstalls, DEFAULT_MAX_CONCURRENT_INSTALLS)),
            policy: new WorkspaceRevisionPolicyGate({
                store: options.store,
                getCollectionPolicy: options.getCollectionPolicy,
                readManifest: options.readManifest,
                ...(options.isAccountOnHold ? { isAccountOnHold: options.isAccountOnHold } : {}),
            }),
            cancellations: this.cancellations,
            metrics: this.metrics,
            schedule: normalizeWorkspaceRevisionSchedule(options),
            isEnabled: this.isEnabled,
            nowMs: this.nowMs,
            createObservationSink: options.createObservationSink,
            onError: options.onError,
        });
    }
    start(intervalMs = DEFAULT_POLL_INTERVAL_MS) {
        if (this.closed || this.timer)
            return;
        this.pollIntervalMs = Math.max(250, intervalMs);
        this.schedule(() => this.processDue());
        this.timer = setInterval(() => this.schedule(() => this.processDue()), this.pollIntervalMs);
        this.timer.unref?.();
    }
    close() {
        this.closed = true;
        this.metrics.clearBacklog();
        clearInterval(this.timer);
        this.timer = undefined;
        for (const active of this.inFlight.values())
            active.controller.abort();
        this.closePromise ??= this.drainActive();
        return this.closePromise;
    }
    async drainActive() {
        if (this.inFlight.size === 0)
            return;
        let timer;
        try {
            await Promise.race([
                Promise.allSettled([...this.inFlight.values()].map((active) => active.done)),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('Workspace indexing drain timed out')), 5_000);
                }),
            ]);
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
    }
    enqueue(revisionId) {
        if (this.closed)
            return;
        this.schedule(async () => {
            if (!(await this.isEnabled()) || this.closed)
                return;
            await this.store.patchRevision(revisionId, {
                nextRetryAtMs: this.nowMs(),
                updatedAtMs: this.nowMs(),
            });
            await this.processRevisionById(revisionId);
        });
    }
    async cancelSession(sessionId) {
        this.cancellations.cancel(sessionId);
        const active = [...this.inFlight.values()].filter((entry) => entry.sessionId === sessionId);
        for (const entry of active)
            entry.controller.abort();
        await Promise.allSettled(active.map((entry) => entry.done));
    }
    resumeSession(sessionId) {
        this.cancellations.resume(sessionId);
    }
    /**
     * Called synchronously after the owner replaces the live policy. Cancel the
     * old Workspace attempt before yielding; the next dispatch rechecks its
     * immutable manifest chain without spending a transport retry.
     */
    notifyCollectionPolicyChanged() {
        const version = resolveWorkspaceCollectionPolicy(this.getCollectionPolicy).workspaceVersion;
        if (version === this.policyWorkspaceVersion)
            return;
        this.policyWorkspaceVersion = version;
        for (const active of this.inFlight.values())
            active.controller.abort();
    }
    async processDue(limit = 10) {
        if (this.closed)
            return;
        if (!(await this.indexingEnabled())) {
            // Nothing works the queue while indexing is off: there is no backlog to observe.
            this.metrics.clearBacklog();
            return;
        }
        if (this.closed)
            return;
        const nowMs = this.nowMs();
        let records;
        try {
            records = await this.store.listRemoteWork(nowMs, limit);
        }
        catch {
            records = [];
        }
        if (this.closed)
            return;
        // Reported from a dedicated count rather than the fetched page, so the
        // gauge does not silently saturate at the batch limit.
        let backlog;
        try {
            const count = await this.store.countRemoteWork(nowMs);
            backlog = { pending: count.pending, oldestCreatedAtMs: count.oldestCreatedAtMs };
        }
        catch {
            backlog = { pending: records.length, oldestCreatedAtMs: undefined };
        }
        if (this.closed)
            return;
        this.metrics.backlog(backlog.pending, backlog.oldestCreatedAtMs === undefined ? 0 : Math.max(0, nowMs - backlog.oldestCreatedAtMs), 2 * this.pollIntervalMs);
        await Promise.all(records
            .filter((record) => !this.cancellations.isSessionCancelled(record.sessionId))
            .map((record) => this.processRevision(record)));
    }
    async processRevisionById(revisionId) {
        if (this.closed || !(await this.indexingEnabled()) || this.closed)
            return;
        const record = await this.store.getRevision(revisionId);
        if (!this.closed && record && !this.cancellations.isSessionCancelled(record.sessionId)) {
            await this.processRevision(record);
        }
    }
    /**
     * Admits one Revision into the dispatch table. A Revision already in flight
     * is joined rather than started twice, and a session runs its Revisions in
     * arrival order so two dispatches never race on the same capture chain.
     */
    processRevision(record) {
        if (this.closed || this.cancellations.isSessionCancelled(record.sessionId)) {
            return Promise.resolve();
        }
        const existing = this.inFlight.get(record.revisionId);
        if (existing)
            return existing.done;
        const controller = new AbortController();
        const done = this.runAdmittedRevision(record, controller);
        this.inFlight.set(record.revisionId, {
            sessionId: record.sessionId,
            controller,
            done,
        });
        this.metrics.inflight('upload', this.inFlight.size);
        return done;
    }
    async runAdmittedRevision(record, controller) {
        try {
            await this.sessionOperations.run(record.sessionId, () => this.runRevisionWithConcurrency(record, controller.signal));
        }
        finally {
            if (this.inFlight.get(record.revisionId)?.controller === controller) {
                this.inFlight.delete(record.revisionId);
                this.metrics.inflight('upload', this.inFlight.size);
            }
        }
    }
    async runRevisionWithConcurrency(record, signal) {
        try {
            await this.revisionSemaphore.run(() => this.runner.run(record, signal), signal);
        }
        catch (error) {
            // Only reachable when the dispatch itself could not run — the runner
            // already resolves every outcome a started attempt can reach.
            if (!this.cancellations.isCancelled(record.sessionId, signal, error)) {
                this.runner.reportError(record, error);
            }
        }
    }
}
//# sourceMappingURL=remote-worker.js.map