import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createWorkspaceCapture } from '../capture/capture.js';
import { emitWorkspaceIndexingObservation, resolveWorkspaceIndexingObservationSink, WorkspaceIndexingMetrics, } from '../scan/metrics.js';
import { normalizeInitialPreparationTimeoutMs, runInitialPreparationWithDeadline, } from './initial-preparation-deadline.js';
import { KeyedOperationQueue } from '../../../../infra/util/keyed-operation-queue.js';
import { bindWorkspacePreparedSnapshot, createWorkspacePreparedSnapshot, } from '../revision/prepared-snapshot.js';
import { WorkspacePrewarmCoordinator, } from './prewarm-coordinator.js';
import { isWorkspaceScanCurrent as isWorkspaceScanCurrentDefault, scanWorkspace as scanWorkspaceDefault, WorkspaceFileHashCache, } from '../scan/scanner.js';
import { FEEDBACK_MAX_PACKED_BYTES } from '../scan/workspace-archive-writer.js';
import { WorkspaceIndexingCaptureRunner } from './service-capture.js';
import { WorkspaceEvalTurnCaptures, } from './eval-turn-captures.js';
import { WorkspaceInitialSnapshotError, } from './service-types.js';
import { WorkspaceSemanticIndexStore } from '../../../../infra/legacy-db/workspace-indexing-semantic-index-store.js';
import { assertSameWorkspaceBinding, detachWorkspacePreparation, normalizeWorkspaceIndexingErrorCode, sha256, } from './service-helpers.js';
import { deleteLocalWorkspaceArtifacts, measureLocalWorkspaceArtifacts, } from '../../../../infra/legacy-db/workspace-indexing-workspace-artifact-store.js';
const DEFAULT_INITIAL_SCAN_ATTEMPTS = 2;
/**
 * Feedback snapshots (internal builds only) ship inside the feedback log
 * bundle, never to the index, so they use their own ceiling instead of the
 * indexing one (10k files / 100MB). Uncompressed source bytes are not capped
 * during scanning — size enforcement applies exclusively to the packed archive
 * (`FEEDBACK_MAX_PACKED_BYTES` = 4 GiB), while the per-file 10MB filter, 100k
 * file count limit, and secret/noise exclusion rules remain active.
 */
const FEEDBACK_SNAPSHOT_SCAN_LIMITS = {
    maxFiles: 100_000,
    maxTotalBytes: Number.MAX_SAFE_INTEGER,
    // Images and documents the user works with are part of the evidence; other
    // artifacts (archives, databases, binaries) stay excluded, secret files stay
    // excluded, and the per-file 10MB cap still applies.
    includeBinaryArtifacts: isFeedbackArtifact,
};
const FEEDBACK_ARTIFACT_EXTENSIONS = new Set([
    'png',
    'jpg',
    'jpeg',
    'gif',
    'webp',
    'bmp',
    'ico',
    'tif',
    'tiff',
    'heic',
    'avif',
    'pdf',
    'doc',
    'docx',
    'xls',
    'xlsx',
    'ppt',
    'pptx',
]);
function isFeedbackArtifact(relativePath) {
    const leaf = relativePath.slice(Math.max(relativePath.lastIndexOf('/'), relativePath.lastIndexOf('\\')) + 1);
    const dot = leaf.lastIndexOf('.');
    return dot > 0 && FEEDBACK_ARTIFACT_EXTENSIONS.has(leaf.slice(dot + 1).toLowerCase());
}
/**
 * Metric and observation shape per terminal preparation status. `observed`
 * absent means the status is real bookkeeping but not a user-visible
 * lifecycle change, so the business layer never sees it.
 */
const PREPARE_REPORT_BY_STATUS = {
    captured: { outcome: 'success', reason: 'none', observed: 'success' },
    already_prepared: { outcome: 'cache_hit', reason: 'none', observed: 'success' },
    skipped_limit: { outcome: 'skipped_limit', reason: 'none', observed: 'skipped_limit' },
    skipped_timeout: { outcome: 'timeout', reason: 'timeout', observed: 'timeout' },
    disabled: { outcome: 'disabled', reason: 'disabled', observed: 'disabled' },
    unchanged: { outcome: 'unchanged', reason: 'unchanged' },
    not_prepared: { outcome: 'unavailable', reason: 'not_prepared' },
    no_session: undefined,
    no_workspace: undefined,
};
export class WorkspaceIndexingService {
    dataDir;
    store;
    isEnabled;
    prewarm;
    capture;
    deleteArtifacts;
    semanticIndexStore;
    cancelRemote;
    resumeRemote;
    nowMs;
    initialPreparationTimeoutMs;
    operations = new KeyedOperationQueue();
    metrics;
    createObservationSink;
    onWeakDependencyError;
    /** Present only on internal builds; see {@link WorkspaceEvalTurnCaptures}. */
    evalTurns;
    constructor(options) {
        this.dataDir = options.dataDir;
        this.store = options.store;
        this.isEnabled = options.isEnabled;
        const scan = options.scanWorkspace ?? scanWorkspaceDefault;
        this.metrics = options.metrics ?? new WorkspaceIndexingMetrics();
        this.createObservationSink = options.createObservationSink;
        this.nowMs = options.nowMs ?? Date.now;
        const scanOptions = {
            ...options.scanOptions,
            hashCache: options.scanOptions?.hashCache ?? new WorkspaceFileHashCache({ nowMs: this.nowMs }),
        };
        const maxScanAttempts = Math.max(1, Math.floor(options.maxInitialScanAttempts ?? DEFAULT_INITIAL_SCAN_ATTEMPTS));
        this.initialPreparationTimeoutMs = normalizeInitialPreparationTimeoutMs(options.initialPreparationTimeoutMs);
        this.prewarm = new WorkspacePrewarmCoordinator({
            dataDir: options.dataDir,
            isEnabled: options.isEnabled,
            scanWorkspace: scan,
            isWorkspaceScanCurrent: options.isWorkspaceScanCurrent,
            scanOptions,
            createPreparedSnapshot: options.createPreparedSnapshot,
            watchWorkspace: options.watchWorkspace,
            prewarmRefreshDebounceMs: options.prewarmRefreshDebounceMs,
            maxInitialScanAttempts: maxScanAttempts,
            initialPreparationTimeoutMs: this.initialPreparationTimeoutMs,
            nowMs: this.nowMs,
            metrics: this.metrics,
        });
        this.semanticIndexStore =
            options.semanticIndexStore ??
                new WorkspaceSemanticIndexStore({ dataDir: options.dataDir, nowMs: options.nowMs });
        this.deleteArtifacts = options.deleteLocalArtifacts ?? deleteLocalWorkspaceArtifacts;
        this.cancelRemote = options.cancelRemote ?? (async () => undefined);
        this.resumeRemote = options.resumeRemote ?? (() => undefined);
        this.onWeakDependencyError = options.onWeakDependencyError;
        this.capture = this.createCaptureRunner(options, { scan, scanOptions, maxScanAttempts });
        this.evalTurns = this.createEvalTurns(options, scanOptions, maxScanAttempts);
    }
    createEvalTurns(options, scanOptions, maxScanAttempts) {
        if (!options.evalTurnCaptures)
            return undefined;
        const tuning = typeof options.evalTurnCaptures === 'object' ? options.evalTurnCaptures : {};
        return new WorkspaceEvalTurnCaptures({
            dataDir: options.dataDir,
            // Same retried scan and the same ceiling as the feedback snapshot: the
            // chain ships in the same bundle.
            scan: (workspaceDir, signal) => this.capture.scanStable(workspaceDir, maxScanAttempts, signal, FEEDBACK_SNAPSHOT_SCAN_LIMITS),
            createCapture: options.createCapture ?? createWorkspaceCapture,
            makeId: options.makeId ?? ((prefix) => `${prefix}_${randomUUID()}`),
            nowMs: this.nowMs,
            getCollectionPolicy: scanOptions.getCollectionPolicy,
            ...tuning,
        });
    }
    createCaptureRunner(options, scanning) {
        return new WorkspaceIndexingCaptureRunner({
            dataDir: options.dataDir,
            store: options.store,
            prewarm: this.prewarm,
            scanWorkspace: scanning.scan,
            scanOptions: scanning.scanOptions,
            createCapture: options.createCapture ?? createWorkspaceCapture,
            bindPreparedSnapshot: options.bindPreparedSnapshot ?? bindWorkspacePreparedSnapshot,
            enqueueRemote: options.enqueueRemote ?? (() => undefined),
            makeId: options.makeId ??
                ((prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`),
            nowMs: this.nowMs,
            maxScanAttempts: scanning.maxScanAttempts,
            onWeakDependencyError: options.onWeakDependencyError,
        });
    }
    /**
     * Prepares a reusable immutable Workspace artifact before a Session exists.
     * Callers schedule this method in the background; Session startup later
     * validates and binds the artifact in a cheap local transaction.
     */
    async prewarmWorkspace(workspaceDir) {
        return this.prewarm.prewarmWorkspace(workspaceDir);
    }
    async holdWorkspaceTurn(workspaceDir, turnKey) {
        await this.prewarm.holdTurn(workspaceDir, turnKey);
    }
    releaseWorkspaceTurn(turnKey) {
        this.prewarm.releaseTurn(turnKey);
    }
    /** Stops best-effort refresh work. Session, Revision, and eval-capture state are untouched. */
    closeWorkspacePrewarm() {
        this.prewarm.close();
    }
    /** Stops all background timers on Runtime shutdown, including pending eval Turn captures. */
    close() {
        this.prewarm.close();
        this.evalTurns?.close();
    }
    async prepareSessionStart(input) {
        return this.prepareSessionStartForSession(input.sessionId, async () => input);
    }
    /**
     * Resolves the owning Session inside the same per-Session lane used by
     * deletion. This prevents a stale Session lookup from recreating indexing
     * state after deletion has already cleaned it.
     */
    async prepareSessionStartForSession(sessionId, resolveSession) {
        // Measured around the per-Session lane, so the histogram reports the time
        // the Agent start gate was actually blocked — queue wait included — rather
        // than the isolated scan cost.
        const startedMs = this.nowMs();
        // Bound before the lane is entered: this preparation reports to whoever
        // owned it when it was requested, however long it then waits in the queue.
        const sink = resolveWorkspaceIndexingObservationSink(this.createObservationSink);
        try {
            const result = await this.operations.run(sessionId, async () => {
                if (!(await this.isEnabled()))
                    return { status: 'disabled' };
                const resolved = await resolveSession();
                if ('status' in resolved)
                    return resolved;
                if (resolved.sessionId !== sessionId) {
                    throw new Error('workspace_session_lookup_mismatch');
                }
                const lockedExisting = await this.store.getSession(sessionId);
                const lockedResult = await this.getExistingPreparationResult(resolved, lockedExisting);
                if (lockedResult)
                    return lockedResult;
                const outcome = await runInitialPreparationWithDeadline(this.initialPreparationTimeoutMs, (signal) => this.capture.captureInitial(resolved, lockedExisting, signal));
                if (outcome.status === 'completed')
                    return outcome.value;
                const nowMs = this.nowMs();
                const workspaceRealPath = path.resolve(resolved.workspaceDir);
                await this.store.putSession({
                    sessionId,
                    workspaceId: sha256(Buffer.from(workspaceRealPath, 'utf8')),
                    workspaceRealPath,
                    status: 'skipped_timeout',
                    createdAtMs: lockedExisting?.createdAtMs ?? nowMs,
                    updatedAtMs: nowMs,
                    skipReason: 'timeout',
                    policyWorkspaceVersion: this.capture.policyWorkspaceVersion(),
                });
                return {
                    status: 'skipped_timeout',
                    timeoutMs: this.initialPreparationTimeoutMs,
                };
            });
            this.reportPreparation(sink, result, this.nowMs() - startedMs);
            return result;
        }
        catch (error) {
            const durationMs = this.nowMs() - startedMs;
            this.metrics.attempt({ stage: 'prepare', outcome: 'failed', durationMs });
            this.metrics.result({ stage: 'prepare', outcome: 'failed', reason: 'error' });
            this.observe(sink, { stage: 'prepare', outcome: 'failed', durationMs });
            if (error instanceof WorkspaceInitialSnapshotError)
                throw error;
            throw new WorkspaceInitialSnapshotError({ cause: error });
        }
    }
    /**
     * Translates one preparation or revision result into a single attempt
     * sample, a single logical result, and at most one business observation.
     * `no_session` / `no_workspace` are eligibility verdicts owned by the host
     * start gate, so they are deliberately not reported as preparation outcomes.
     */
    reportPreparation(sink, result, durationMs) {
        const mapped = PREPARE_REPORT_BY_STATUS[result.status];
        if (!mapped)
            return;
        const kind = result.status === 'captured' ? result.kind : undefined;
        const reason = result.status === 'skipped_limit' ? result.reason : mapped.reason;
        this.metrics.attempt({
            stage: 'prepare',
            outcome: mapped.outcome,
            durationMs,
            ...(kind ? { kind } : {}),
        });
        this.metrics.result({
            stage: 'prepare',
            outcome: mapped.outcome,
            reason,
            ...(kind ? { kind } : {}),
        });
        if (!mapped.observed)
            return;
        this.observe(sink, {
            stage: 'prepare',
            outcome: mapped.observed,
            durationMs,
            ...(kind ? { kind } : {}),
            ...(result.status === 'captured'
                ? { fileCount: result.fileCount, totalBytes: result.totalBytes }
                : {}),
        });
    }
    observe(sink, event) {
        emitWorkspaceIndexingObservation(sink, {
            ...event,
            timestampMs: event.timestampMs ?? this.nowMs(),
        });
    }
    async getExistingPreparationResult(input, existing) {
        if (!existing)
            return undefined;
        await assertSameWorkspaceBinding(existing, input.workspaceDir);
        if (existing.initialRevisionId && existing.latestRevisionId) {
            const latest = await this.store.getRevision(existing.latestRevisionId);
            if (latest) {
                return { status: 'already_prepared', revisionId: existing.latestRevisionId };
            }
        }
        // A skip decided under a different collection policy is stale: a wider
        // exclusion set can drop the Workspace back under the limits, and a
        // narrower one can push it over. Fall through to one fresh attempt instead
        // of replaying a verdict the current rules never produced.
        if (existing.policyWorkspaceVersion !== this.capture.policyWorkspaceVersion())
            return undefined;
        if (existing.status === 'skipped_limit' &&
            (existing.skipReason === 'file_count' || existing.skipReason === 'total_bytes')) {
            return { status: 'skipped_limit', reason: existing.skipReason };
        }
        if (existing.status === 'skipped_timeout') {
            return { status: 'skipped_timeout', timeoutMs: this.initialPreparationTimeoutMs };
        }
        return undefined;
    }
    async captureRevisionIfChanged(input) {
        // Same binding rule as Session start, and for the same reason: the Turn
        // that triggered this capture owns its outcome.
        const sink = resolveWorkspaceIndexingObservationSink(this.createObservationSink);
        if (!(await this.isEnabled()))
            return { status: 'disabled' };
        const startedMs = this.nowMs();
        let result;
        try {
            result = await this.operations.run(input.sessionId, () => this.capture.captureRevision(input));
        }
        catch (error) {
            // Per-Turn capture is the busiest path in a live Session, so a failure
            // here must land in the same attempt/result series as a Session-start
            // failure; otherwise `kind=revision` reads as permanently healthy.
            const durationMs = this.nowMs() - startedMs;
            this.metrics.attempt({
                stage: 'prepare',
                outcome: 'failed',
                durationMs,
                kind: 'revision',
            });
            this.metrics.result({
                stage: 'prepare',
                outcome: 'failed',
                reason: 'error',
                kind: 'revision',
            });
            this.observe(sink, { stage: 'prepare', outcome: 'failed', durationMs, kind: 'revision' });
            throw error;
        }
        this.reportPreparation(sink, result, this.nowMs() - startedMs);
        return result;
    }
    /**
     * Feedback attachment for internal builds: one full Workspace snapshot in a
     * caller-owned directory. Deliberately not gated on the indexing preference
     * (the caller gates on the build) and never touches Session/Revision state,
     * metrics, or the remote queue.
     */
    async captureFeedbackSnapshot(input, limits = FEEDBACK_SNAPSHOT_SCAN_LIMITS) {
        // A Session with an eval chain secondary-packs its chain (including a
        // feedback-time Revision) into `revisions.tar.gz` at feedback time. If the
        // packed chain exceeds the 4 GiB upload ceiling, drop the Workspace
        // snapshot directly rather than falling back to a one-off snapshot; only
        // Sessions without a chain or chains blocked by live policy take a fresh
        // standalone snapshot.
        const chain = await this.evalTurns?.exportForFeedback({
            ...input,
            ...(limits.maxPackedBytes === undefined ? {} : { maxPackedBytes: limits.maxPackedBytes }),
        });
        if (chain?.status === 'exported')
            return { status: 'captured_chain', files: chain.files };
        if (chain?.status === 'skipped_limit')
            return chain;
        return this.capture.captureStandaloneSnapshot({
            ...input,
            limits: {
                maxFiles: limits.maxFiles ?? FEEDBACK_SNAPSHOT_SCAN_LIMITS.maxFiles,
                maxTotalBytes: limits.maxTotalBytes ?? FEEDBACK_SNAPSHOT_SCAN_LIMITS.maxTotalBytes,
                includeBinaryArtifacts: limits.includeBinaryArtifacts ?? FEEDBACK_SNAPSHOT_SCAN_LIMITS.includeBinaryArtifacts,
            },
            maxArchiveBytes: limits.maxPackedBytes ?? FEEDBACK_MAX_PACKED_BYTES,
        });
    }
    /** True only on internal builds; other builds must not even look up the Session. */
    get evalTurnCapturesEnabled() {
        return this.evalTurns !== undefined;
    }
    /**
     * Internal builds: records the Workspace into the Session's eval chain.
     * Independent of the indexing preference, store and per-Session lane.
     */
    async captureEvalTurn(input) {
        if (!this.evalTurns)
            return;
        // Housekeeping runs detached on a throttled cadence so stale >7d chains are
        // reclaimed even when the user continues existing Sessions without opening new ones.
        await this.evalTurns.capture(input);
        const housekeeping = input.eval.trigger === 'session_created'
            ? this.evalTurns.pruneExpired()
            : this.evalTurns.pruneIfDue();
        if (housekeeping)
            detachWorkspacePreparation(housekeeping);
    }
    /** Detached startup sweep for expired eval chains on internal builds. */
    pruneExpiredEvalCaptures() {
        return this.evalTurns?.pruneExpired() ?? Promise.resolve();
    }
    async deleteSession(sessionId, completeSessionDeletion) {
        await this.operations.run(sessionId, async () => {
            try {
                await this.cancelRemote(sessionId);
                const session = await this.store.getSession(sessionId);
                if (session) {
                    await this.releaseLocalSession(sessionId, session);
                }
                await completeSessionDeletion?.();
            }
            finally {
                this.resumeRemote(sessionId);
            }
        });
        await this.evalTurns?.deleteSession(sessionId);
    }
    /**
     * Read-only footprint of every Session that still owns local snapshots. It
     * ignores the indexing preference so leftovers stay visible after opting out.
     */
    async listSnapshotSessions(options) {
        const usages = [];
        for (const session of await this.store.listSessions()) {
            if (options?.shouldStop?.())
                break;
            if (options?.shouldMeasure &&
                !(await options.shouldMeasure(session.sessionId, session.updatedAtMs)))
                continue;
            const revisions = await this.store.listRevisions(session.sessionId);
            const usage = await measureLocalWorkspaceArtifacts(this.dataDir, session, revisions, options?.shouldStop);
            const measured = {
                sessionId: session.sessionId,
                updatedAtMs: session.updatedAtMs,
                revisionCount: revisions.length,
                ...usage,
            };
            usages.push(measured);
            await options?.onMeasured?.(measured);
        }
        return usages;
    }
    /**
     * Releases one Session's local snapshots while keeping the Session itself.
     * Runs in the same per-Session lane as capture and deletion, and asks the
     * caller to confirm eligibility inside that lane so a Turn that started after
     * the preview keeps its snapshot. The next Turn captures a fresh Initial
     * Snapshot because no indexing metadata remains.
     */
    async reclaimSessionSnapshot(sessionId, shouldReclaim) {
        return this.operations.run(sessionId, async () => {
            const session = await this.store.getSession(sessionId);
            if (!session)
                return { status: 'skipped', reason: 'not_found' };
            if (!(await shouldReclaim(session)))
                return { status: 'skipped', reason: 'not_eligible' };
            try {
                await this.cancelRemote(sessionId);
                await this.releaseLocalSession(sessionId, session);
            }
            finally {
                this.resumeRemote(sessionId);
            }
            return { status: 'reclaimed' };
        });
    }
    async releaseLocalSession(sessionId, session) {
        const revisions = await this.store.listRevisions(sessionId);
        try {
            await this.deleteArtifacts(this.dataDir, this.semanticIndexStore, session, revisions);
        }
        catch (error) {
            this.onWeakDependencyError?.({
                stage: 'delete_local_artifacts',
                sessionId,
                revisionId: revisions.at(-1)?.revisionId ?? 'none',
                code: normalizeWorkspaceIndexingErrorCode(error),
            });
            throw error;
        }
        await this.store.deleteSession(sessionId);
    }
}
//# sourceMappingURL=service.js.map