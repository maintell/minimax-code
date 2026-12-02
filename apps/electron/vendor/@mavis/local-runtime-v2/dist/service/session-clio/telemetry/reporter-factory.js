import { logger } from '../../../infra/logging/logger.js';
import { recordEvalSnapshotDropped } from './metrics.js';
import { buildClioStepsBody, LocalEvalCaptureGaps, localEvalCaptureLimits, settleWithin, } from './payload.js';
import { LocalEvalReporter, } from './reporter.js';
import { LocalEvalRuntimeEventBuffer } from './runtime-event-buffer.js';
import { uploadLocalEvalRequest, readLocalEvalAccessToken, collectLocalEvalMetaInfo, uploadLocalClioSteps, } from './transport.js';
/** Snapshot body characters queued or uploading at once; newer snapshots are dropped above it. */
const MAX_IN_FLIGHT_SNAPSHOT_CHARS = 32 * 1024 * 1024;
/**
 * Step batch bodies queued or uploading at once, in characters. A batch that would exceed
 * it is dropped and counted as lost: while the server keeps answering 5xx, each batch
 * holds the head of its Session's queue through its retries and the rest pile up behind.
 */
const MAX_IN_FLIGHT_STEPS_CHARS = 32 * 1024 * 1024;
/**
 * Waits before the second and third attempt of a step batch: at most two retries, so one
 * batch holds its Session's upload queue for three request timeouts plus 1.25 s at worst.
 * Short on purpose: later batches of the Session wait in memory behind the retried one.
 * No retry starts once a bounded flush has run out; see flush().
 */
const STEPS_UPLOAD_RETRY_BACKOFF_MS = [250, 1_000];
/** Sessions whose unreported capture-gap counts are kept; the oldest is forgotten above it. */
const MAX_SESSIONS_WITH_CAPTURE_GAPS = 256;
/**
 * Exponential cooldown after a snapshot (or step batch) hits a transport timeout or
 * network error, so multi-megabyte diagnostic snapshots stop contending with live model
 * requests on constrained uplinks while keeping durable Session Clio / eval steps intact.
 */
const SNAPSHOT_COOLDOWN_INITIAL_MS = 60_000;
const SNAPSHOT_COOLDOWN_MAX_MS = 30 * 60_000;
export class LocalEvalReporterFactory {
    options;
    reporters = new Map();
    pending = new Set();
    runtimeReporters = new Map();
    lastStepSequence = 0;
    uploadTailBySession = new Map();
    /**
     * Unreported capture-gap counts by Session. Kept here and not on a reporter because an
     * upload can be lost after its reporter was released, and for the late-event reporter.
     * An entry exists only between the first count and the event that takes it.
     */
    captureGapsBySession = new Map();
    inFlightSnapshotChars = 0;
    inFlightStepsChars = 0;
    snapshotFailures = 0;
    snapshotCooldownUntilMs = 0;
    clioDeferUntilMs = 0;
    /** Set when a bounded flush ran out: the process is exiting and retries stop. */
    retriesStopped = false;
    runtimeEvents;
    fetchImpl;
    nowMs;
    stepsUploadRetryBackoffMs;
    maxInFlightStepsChars;
    constructor(options, 
    /** @internal Test seams for the retry waits and the step queue budget. */
    internal = {}) {
        this.options = options;
        this.stepsUploadRetryBackoffMs =
            internal.stepsUploadRetryBackoffMs ?? STEPS_UPLOAD_RETRY_BACKOFF_MS;
        this.maxInFlightStepsChars = internal.maxInFlightStepsChars ?? MAX_IN_FLIGHT_STEPS_CHARS;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.nowMs = options.nowMs ?? Date.now;
        this.runtimeEvents = new LocalEvalRuntimeEventBuffer(this.nowMs);
    }
    getReporter(context) {
        const existing = this.reporters.get(context.sessionId);
        if (existing) {
            existing.flushPending();
            existing.refreshSessionFields(context);
            return existing;
        }
        this.runtimeReporters.get(context.sessionId)?.flushPending();
        const reporter = this.createReporter(context);
        this.reporters.set(context.sessionId, reporter);
        return reporter;
    }
    createReporter(context) {
        const limits = localEvalCaptureLimits(this.options);
        return new LocalEvalReporter({
            factory: this,
            context,
            nowMs: this.nowMs,
            maxStepFieldBytes: limits.stepBytes,
            maxSnapshotBytes: limits.snapshotBytes,
            metricsClient: this.options.metricsClient,
        });
    }
    /**
     * The reporter that writes events without a Turn of their own — post-turn observations
     * such as `bunny.turn_ended` or a compaction result, and events that arrive with no active
     * Turn at all. It inherits the session fields of the session's own reporter, so these rows
     * carry the same `extra` as the Turn's steps; the fields are copied from the snapshot that
     * reporter already holds, never re-read from a store. Without a snapshot (no Turn has run
     * in this process yet) the rows keep empty `extra`, as before.
     */
    getRuntimeReporter(sessionId) {
        let reporter = this.runtimeReporters.get(sessionId);
        if (reporter) {
            this.inheritSessionFields(reporter, sessionId);
            return reporter;
        }
        if (this.runtimeReporters.size >= 128)
            this.runtimeReporters.values().next().value?.flushPending();
        reporter = this.createReporter({ sessionId, workspaceDir: '' });
        this.runtimeReporters.set(sessionId, reporter);
        this.inheritSessionFields(reporter, sessionId);
        return reporter;
    }
    inheritSessionFields(reporter, sessionId) {
        const source = this.reporters.get(sessionId);
        if (!source)
            return;
        reporter.inheritSessionMetadata(source.lastSessionMetadata);
    }
    /**
     * 每次调用都重新求值的开关读取。
     *
     * 宿主传 getter 时会自己 fail-open 到默认值；这里的 try/catch 只是最后一道
     * 防线 —— eval 上报是 best-effort，绝不允许因为读开关失败而把异常抛回业务链路。
     */
    isEnabled() {
        const { enabled } = this.options;
        if (typeof enabled !== 'function')
            return enabled;
        try {
            return enabled() === true;
        }
        catch {
            return false;
        }
    }
    nextStepIndex(timestampMs) {
        const base = timestampMs * 1_000;
        this.lastStepSequence = Math.max(base, this.lastStepSequence + 1);
        return this.lastStepSequence - base;
    }
    releaseRuntimeReporter(sessionId, reporter) {
        if (this.runtimeReporters.get(sessionId) === reporter)
            this.runtimeReporters.delete(sessionId);
    }
    releaseReporter(sessionId) {
        const reporter = this.reporters.get(sessionId);
        reporter?.flushPending();
        this.reporters.delete(sessionId);
        this.runtimeEvents.clear(sessionId);
    }
    canReport() {
        return this.isEnabled() && Boolean(readLocalEvalAccessToken(this.options));
    }
    isSnapshotCoolingDown() {
        return this.nowMs() < this.snapshotCooldownUntilMs;
    }
    shouldDeferClioFlush() {
        const now = this.nowMs();
        return now < this.snapshotCooldownUntilMs || now < this.clioDeferUntilMs;
    }
    reportRuntimeEvent(sessionId, input) {
        if (!this.isEnabled())
            return 'skipped_disabled';
        if (!readLocalEvalAccessToken(this.options))
            return 'skipped_no_token';
        const reporter = this.reporters.get(sessionId);
        if (input.origin) {
            (reporter?.hasActiveTurn()
                ? reporter
                : this.getRuntimeReporter(sessionId)).reportRuntimeEvent(input);
            return 'queued';
        }
        if (reporter?.hasFinishedTurn()) {
            // A late background observation has no trustworthy Turn snapshot. Do not buffer it
            // into a later Turn, where it could inherit unrelated SessionRecord fields.
            this.getRuntimeReporter(sessionId).reportRuntimeEvent(input, true);
            return 'queued';
        }
        return this.runtimeEvents.report(sessionId, input, (event) => {
            const current = this.reporters.get(sessionId);
            return current?.hasActiveTurn() ? current.reportRuntimeEvent(event) : false;
        });
    }
    /**
     * Session Clio 开关的每次求值读取，与 `isEnabled()` 同一套 fail-safe 约定：
     * 宿主 getter 自己 fail-open 到默认值，这里的 try/catch 只兜底 getter 抛错，
     * 绝不让读开关失败把异常抛回采集/上传链路。
     */
    isClioEnabled() {
        const enabled = this.options.clio?.enabled;
        if (typeof enabled !== 'function')
            return enabled === true;
        try {
            return enabled() === true;
        }
        catch {
            return false;
        }
    }
    /**
     * Whether Session Clio capture is switched on at all.
     *
     * Deliberately independent of both raw Eval capture and the access token:
     * capture records durably to disk and uploads later, so a momentarily missing
     * token must not silently drop a user's Query.
     */
    isClioCaptureEnabled() {
        return this.isClioEnabled();
    }
    /**
     * Whether an upload may run right now: capture on, the desktop owner's
     * receiving capabilities ready, and a usable access token present.
     */
    canReportClio() {
        const clio = this.options.clio;
        if (!clio || !this.isClioEnabled())
            return false;
        try {
            if (clio.isReady && !clio.isReady())
                return false;
        }
        catch {
            return false;
        }
        return Boolean(readLocalEvalAccessToken(this.options));
    }
    async reportClioSteps(input) {
        const clio = this.options.clio;
        if (!clio || !this.isClioEnabled())
            return { status: 'skipped', reason: 'disabled' };
        try {
            if (clio.isReady && !clio.isReady())
                return { status: 'skipped', reason: 'not-ready' };
        }
        catch {
            return { status: 'skipped', reason: 'not-ready' };
        }
        const accessToken = readLocalEvalAccessToken(this.options);
        if (!accessToken)
            return { status: 'skipped', reason: 'no-token' };
        if (input.steps.length === 0)
            return { status: 'reported' };
        const outcome = await uploadLocalClioSteps({
            body: buildClioStepsBody({
                trajectoryId: input.trajectoryId,
                captureOrigin: input.captureOrigin,
                steps: input.steps,
            }),
            sessionId: input.sessionId,
            options: this.options,
            fetchImpl: this.fetchImpl,
            accessToken,
        });
        if (outcome.status === 'reported') {
            this.clioDeferUntilMs = 0;
        }
        else if (isRetryableTransportClioFailure(outcome)) {
            this.clioDeferUntilMs = Math.max(this.clioDeferUntilMs, this.nowMs() + SNAPSHOT_COOLDOWN_INITIAL_MS);
        }
        return outcome;
    }
    drainRuntimeEvents(sessionId, reporter) {
        reporter.reportBufferedRuntimeEvents(this.runtimeEvents.drain(sessionId));
    }
    captureGaps(sessionId) {
        let gaps = this.captureGapsBySession.get(sessionId);
        if (!gaps) {
            if (this.captureGapsBySession.size >= MAX_SESSIONS_WITH_CAPTURE_GAPS) {
                const oldest = this.captureGapsBySession.keys().next().value;
                if (oldest !== undefined)
                    this.captureGapsBySession.delete(oldest);
            }
            gaps = new LocalEvalCaptureGaps();
            this.captureGapsBySession.set(sessionId, gaps);
        }
        return gaps;
    }
    takeCaptureGaps(sessionId) {
        const gaps = this.captureGapsBySession.get(sessionId);
        this.captureGapsBySession.delete(sessionId);
        return gaps?.take();
    }
    /**
     * Counts a step batch the server never confirmed and puts back the counts its
     * `eval.capture_gaps` event carried, so a later event reports both. Snapshots are
     * sampled diagnostics and are not counted.
     */
    recordLostUpload(request, sessionId, carriedGaps) {
        if (request.kind !== 'steps')
            return;
        const gaps = this.captureGaps(sessionId);
        gaps.recordLostUpload(request.stepCount ?? 0);
        if (carriedGaps)
            gaps.restore(carriedGaps);
    }
    /**
     * Reporting is switched off: the batch is discarded and is not a loss, but the counts
     * its `eval.capture_gaps` event carried describe earlier losses and go back, so they
     * are reported once reporting is on again.
     */
    returnCarriedGaps(sessionId, carriedGaps) {
        if (carriedGaps)
            this.captureGaps(sessionId).restore(carriedGaps);
    }
    /** Counts a step batch as lost and says why; the log line carries no row content. */
    dropStepsBatch(request, sessionId, carriedGaps, fields) {
        this.recordLostUpload(request, sessionId, carriedGaps);
        if (request.kind !== 'steps')
            return;
        logger.warn({ sessionId, steps: request.stepCount, ...fields }, '[eval-capture] dropped a local eval_steps batch');
    }
    enqueue(request, sessionId, carriedGaps) {
        const accessToken = this.admitToken(request, sessionId, carriedGaps);
        if (!accessToken)
            return;
        if (request.kind === 'snapshot' && this.isSnapshotCoolingDown()) {
            recordEvalSnapshotDropped(this.options.metricsClient, 'upload_cooldown');
            return;
        }
        // The batch belongs to the account signed in now; see upload().
        const account = this.readAccount(accessToken);
        const snapshotChars = request.kind === 'snapshot' ? request.body.length : 0;
        if (this.inFlightSnapshotChars + snapshotChars > MAX_IN_FLIGHT_SNAPSHOT_CHARS) {
            // Uploads are serialized per Session, so slow uploads must not let queued bodies pile up.
            recordEvalSnapshotDropped(this.options.metricsClient, 'in_flight_limit');
            return;
        }
        const stepsChars = request.kind === 'steps' ? request.body.length : 0;
        if (stepsChars > 0 && this.inFlightStepsChars + stepsChars > this.maxInFlightStepsChars) {
            this.dropStepsBatch(request, sessionId, carriedGaps, {
                cause: 'queue_over_budget',
                queuedChars: this.inFlightStepsChars,
                maxChars: this.maxInFlightStepsChars,
            });
            return;
        }
        this.inFlightSnapshotChars += snapshotChars;
        this.inFlightStepsChars += stepsChars;
        const previous = this.uploadTailBySession.get(sessionId);
        const upload = this.queueUpload(previous, { request, sessionId, carriedGaps, account });
        this.uploadTailBySession.set(sessionId, upload);
        this.addPending(upload, () => {
            this.inFlightSnapshotChars -= snapshotChars;
            this.inFlightStepsChars -= stepsChars;
            if (this.uploadTailBySession.get(sessionId) === upload) {
                this.uploadTailBySession.delete(sessionId);
            }
        });
    }
    async queueUpload(previous, batch) {
        if (previous)
            await previous;
        await this.upload(batch);
    }
    addPending(operation, onSettled) {
        // observePending awaits before settling, so the callback never runs before assignment.
        const tracked = this.observePending(operation, () => {
            this.pending.delete(tracked);
            onSettled?.();
        });
        this.pending.add(tracked);
    }
    async observePending(operation, onSettled) {
        try {
            await operation;
        }
        catch (error) {
            logger.warn({ error }, '[eval-capture] pending operation failed');
        }
        finally {
            onSettled();
        }
    }
    enqueueMetaInfo(reporter, workspaceDir, sessionMetadata) {
        const report = this.collectAndQueueMetaInfo(reporter, workspaceDir, sessionMetadata);
        this.addPending(report);
    }
    async collectAndQueueMetaInfo(reporter, workspaceDir, sessionMetadata) {
        try {
            const value = await collectLocalEvalMetaInfo(this.options, workspaceDir);
            if (!value)
                return;
            reporter.reportMetaInfo(value, sessionMetadata);
            reporter.flushPending();
        }
        catch (error) {
            logger.warn({ error }, '[eval-capture] metadata collection failed');
        }
    }
    /**
     * Waits for queued uploads. With `timeoutMs` it is the exit path (its callers are the
     * desktop utility process shutdown and the terminal client's Runtime shutdown): when the
     * time runs out, no further retry is started and a batch still waiting for one is counted
     * as lost. A request already in flight is left to finish, and batches that never had a
     * first attempt are still sent, both as before retries existed.
     */
    async flush(timeoutMs) {
        const boundedTimeoutMs = normalizeFlushTimeout(timeoutMs);
        const deadline = boundedTimeoutMs === undefined ? undefined : Date.now() + boundedTimeoutMs;
        for (const reporter of [...this.reporters.values(), ...this.runtimeReporters.values()])
            reporter.flushPending();
        while (this.pending.size > 0) {
            const pending = [...this.pending];
            if (deadline === undefined) {
                await Promise.all(pending);
            }
            else {
                const remainingMs = deadline - Date.now();
                if (remainingMs <= 0 || !(await settleWithin(pending, remainingMs))) {
                    this.retriesStopped = true;
                    logger.warn({ pendingCount: this.pending.size, timeoutMs: boundedTimeoutMs }, '[eval-capture] local eval flush deadline exceeded');
                    return;
                }
            }
            for (const reporter of [...this.reporters.values(), ...this.runtimeReporters.values()])
                reporter.flushPending();
        }
    }
    /**
     * Uploads one queued request. A step batch that ran into its own request timeout or was
     * asked to come back (HTTP 5xx, 408, 429) is sent again, at most twice, after
     * STEPS_UPLOAD_RETRY_BACKOFF_MS. Other thrown errors are not retried: the desktop host
     * recycles the Runtime after three consecutive requests that throw for a reason other
     * than an abort or a timeout, and a batch retried twice would get there alone (see
     * EvalUploadResult). Every attempt sends the same serialized body, byte for byte, so the
     * server sees a replay of one request: its rows keep their `seq`, which is what the
     * receiving route keys an immutable row on (see buildClioStepsBody).
     *
     * Every attempt, the first included, goes out only while the account that was signed in
     * when the batch was queued still is: if the user signed out or switched accounts while
     * the batch waited in the queue or for a retry, the batch is lost instead of being sent
     * under another account. Each attempt uses the token current at its start, so a token
     * refreshed within the same account does not lose the batch (see sameAccount()).
     *
     * The retry runs inside this Session's queue slot, so the Session's batches still arrive
     * in order; it is off the Turn path, and none starts once a bounded flush has run out.
     * Snapshots are sampled diagnostics and get one attempt.
     */
    async upload(batch) {
        const { request, sessionId, carriedGaps } = batch;
        const retries = request.kind === 'steps' ? this.stepsUploadRetryBackoffMs : [];
        for (let attempt = 0;; attempt += 1) {
            const accessToken = this.admitAttempt(batch, attempt);
            if (!accessToken)
                return;
            const result = await uploadLocalEvalRequest({
                request,
                sessionId,
                options: this.options,
                fetchImpl: this.fetchImpl,
                accessToken,
            });
            if (result.outcome === 'success') {
                // Only a snapshot upload proves the uplink can carry large snapshot payloads;
                // small step batches succeed even on narrow (~6 KB/s) uplinks.
                if (request.kind === 'snapshot') {
                    this.snapshotFailures = 0;
                    this.snapshotCooldownUntilMs = 0;
                }
                return;
            }
            if (result.outcome === 'timeout' || result.outcome === 'network_error') {
                this.recordSnapshotTransportFailure(request.kind);
            }
            if (!(await this.waitForRetry(result, retries[attempt]))) {
                this.dropStepsBatch(request, sessionId, carriedGaps, {
                    cause: this.retriesStopped ? 'flush_deadline' : 'upload_failed',
                    attempts: attempt + 1,
                    outcome: result.outcome,
                });
                return;
            }
        }
    }
    /**
     * The token this attempt goes out under, or undefined once the batch is settled without
     * being sent: reporting is off, there is no token, or another account is signed in than
     * the one the batch was queued under.
     */
    admitAttempt(batch, attempt) {
        const { request, sessionId, carriedGaps } = batch;
        // 同一 session 的上传在 uploadTailBySession 上串行排队，队尾项可能已经等了很久。
        // enqueue() 的检查只代表入队那一刻，用户在等待期间关掉开关后这些还没发出的队列项
        // 必须丢弃 —— 否则「关掉开关」对一个上传较慢的 session 不会立刻生效。
        const accessToken = this.admitToken(request, sessionId, carriedGaps);
        if (!accessToken)
            return undefined;
        if (request.kind === 'snapshot' && this.isSnapshotCoolingDown()) {
            recordEvalSnapshotDropped(this.options.metricsClient, 'upload_cooldown');
            return undefined;
        }
        if (!sameAccount(this.readAccount(accessToken), batch.account)) {
            this.dropStepsBatch(request, sessionId, carriedGaps, {
                cause: 'account_changed',
                attempts: attempt,
            });
            return undefined;
        }
        return accessToken;
    }
    /**
     * The token a batch may go out under now, or undefined once the batch is settled: with
     * reporting switched off nothing is uploaded and nothing counts as lost, but the counts
     * the batch carried go back; with reporting on and no token (signed out) it is lost.
     * Both the hand-over and every attempt decide through here.
     */
    admitToken(request, sessionId, carriedGaps) {
        if (!this.isEnabled()) {
            this.returnCarriedGaps(sessionId, carriedGaps);
            return undefined;
        }
        const accessToken = readLocalEvalAccessToken(this.options);
        if (!accessToken)
            this.recordLostUpload(request, sessionId, carriedGaps);
        return accessToken;
    }
    /** What is known now about the signed-in account; see sameAccount(). */
    readAccount(accessToken) {
        let identity;
        try {
            identity = this.options.getAccountIdentity?.();
        }
        catch {
            identity = undefined;
        }
        const account = identity?.account?.trim();
        const loginEpoch = identity?.loginEpoch?.trim();
        return {
            accessToken,
            ...(account ? { account } : {}),
            ...(loginEpoch ? { loginEpoch } : {}),
        };
    }
    recordSnapshotTransportFailure(kind) {
        if (kind === 'snapshot') {
            this.snapshotFailures += 1;
        }
        const failures = Math.max(1, this.snapshotFailures);
        const backoffMs = Math.min(SNAPSHOT_COOLDOWN_INITIAL_MS * 2 ** (failures - 1), SNAPSHOT_COOLDOWN_MAX_MS);
        this.snapshotCooldownUntilMs = Math.max(this.snapshotCooldownUntilMs, this.nowMs() + backoffMs);
    }
    /** Waits out the backoff before another attempt; false when no further attempt may start. */
    async waitForRetry(result, backoffMs) {
        if (!result.retryable || backoffMs === undefined || this.retriesStopped)
            return false;
        await waitBeforeRetry(backoffMs);
        return !this.retriesStopped;
    }
}
/**
 * Whether two moments have the same account signed in. Each side may lack the account for
 * a while (a refreshed token whose profile is still being fetched), so compare what both
 * know: the account, else the sign-in, else the token.
 */
function isRetryableTransportClioFailure(outcome) {
    return (outcome.status === 'failed' && outcome.retryable && outcome.reason.startsWith('transport:'));
}
function sameAccount(a, b) {
    if (a.account && b.account)
        return a.account === b.account;
    if (a.loginEpoch && b.loginEpoch)
        return a.loginEpoch === b.loginEpoch;
    return a.accessToken === b.accessToken;
}
/** The timer is unref'd: a pending retry must never keep the process from exiting. */
function waitBeforeRetry(delayMs) {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
    });
}
function normalizeFlushTimeout(timeoutMs) {
    if (timeoutMs === undefined)
        return undefined;
    if (!Number.isFinite(timeoutMs))
        return 0;
    return Math.max(0, Math.floor(timeoutMs));
}
//# sourceMappingURL=reporter-factory.js.map