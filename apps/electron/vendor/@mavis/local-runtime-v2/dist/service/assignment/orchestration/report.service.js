import { executionLocationLabel } from './execution-location.js';
import { BUNNY_AGENT_NAME } from '../../bunny/index.js';
import { resolveRoundInterruptedByRestart } from '../../coordinator-text/index.js';
import { stoppedByRestart, stoppedByUser, } from '../../session-system/index.js';
import { refusalCooldownMs } from '@mavis/agent-core/pi-turn-runner';
import { deliveredArtifacts, } from '../contracts.js';
import { reviewConclusionHeld } from '../state/conclusion-facts.js';
import { reportDeliveries } from '../review-checks/review-block.js';
import { OffChainReviews, renderTaskReport, reviewedReport, } from '../text-review/report-reply.js';
import { lastReply, markReviewSummaryChecked } from '../text-review/task-text.js';
import { assignmentReportOrigin, checkedByBunny } from '../state/origin-routing.js';
import { isVerdictGated } from '../verdict/verdict-gate.js';
import { VerdictWakeDelivery } from '../verdict/verdict-wake.js';
import { MainTurnEnds } from '../report-inbox/main-turn-ends.js';
import { ReportBatchDelivery } from '../report-inbox/report-delivery.js';
import { ReviewedReplyCache } from '../report-inbox/reviewed-reply-cache.js';
import { HELD_REVIEW_END, isSkipEvent, isTerminalEvent, newestPerTask, readReportPayload, recordReports, reportKey, reportPayload, reportRound, reportSignal, REVIEW_RESULT, ROUND_STATE, roundEnded, roundErrorKind, } from '../report-inbox/report-events.js';
import { ReportVerdictWiring } from '../verdict/verdict-wiring.js';
import { givenUpError, MAX_REVIEW_RETRIES, reviewErrorFor, reviewRetry, } from '../verdict/review-give-up.js';
/**
 * The backstop for a report or review that an event should have moved on and
 * did not. Every few minutes the service looks for a finished task whose report
 * never went out or whose review never closed, and tries once more, at most
 * MAX_BACKSTOP_RETRIES times per report. A question still waiting for its answer
 * spends nothing: it is not a miss, and its answer or dismissal moves the task on.
 * The count is process memory; a restart recovers these tasks through `ready`.
 */
const BACKSTOP_INTERVAL_MS = 5 * 60_000;
const MAX_BACKSTOP_RETRIES = 6;
const MAX_REVIEWED_REPLIES = 256;
/** Fallback wake when an uncached report reply is reviewed off-chain; `dueNow` wakes it at once. */
const UNREVIEWED_RETRY_MS = 5_000;
/**
 * The round a reply review is for. One round's reply is one text, however its report is reached:
 * the capture beside the chain and a leftover event's own deferral share one gateway review.
 */
function roundKey(sessionId, turnId) {
    return `${sessionId}:${turnId ?? ''}`;
}
/**
 * Owns observation, restart recovery, coalescing and delivery. A finished round is written to
 * Bunny's inbox as a `turn_ended` event; the processor this service registers there delivers
 * them. A coordinator gets its reports as a Turn of their own: while it runs a Turn they wait in
 * the inbox and go out once that Turn has ended (3.3), never into it.
 */
/** Round end states that report back to the assigner. */
const REPORTED_ROUND_STATES = new Set([
    'completed',
    'failed',
    'stopped',
]);
export class AssignmentReportService {
    options;
    onDelivered;
    /** Verdict wakes: separate from report batches, a wake is not a task report. */
    verdicts;
    /** The verdict path's report-side wiring; see verdict/verdict-wiring.ts. */
    verdictWiring;
    reported = new Set();
    /**
     * Bunny sessions that asked a questionnaire in the turn now running. A session
     * runs one turn at a time, so an ask seen since its last start belongs to the
     * turn that finishes next. Only such a question holds that review open.
     */
    askedThisTurn = new Set();
    /**
     * Failed rounds of Bunny's tasks whose report reached Bunny: the task and the Bunny Turn
     * handling its error. A failure has no review to record; process memory only, like a held report.
     */
    handling = new Map();
    /** Backstop retries spent per report; only reports still outstanding stay here. */
    backstopRetries = new Map();
    backstopTimer;
    /** Report batches out of the inbox; see report-inbox/report-delivery.ts. */
    delivery;
    /** Main-conversation Turn ends; see report-inbox/main-turn-ends.ts. */
    mainTurnEnds;
    unsubscribe;
    /** Reviewed replies remembered by reportKey so delivery never calls the gateway on the chain. */
    replyCache = new ReviewedReplyCache(MAX_REVIEWED_REPLIES);
    writeRetryTimers = new Map();
    work = Promise.resolve();
    offChain;
    closed = false;
    constructor(options, onDelivered) {
        this.options = options;
        this.onDelivered = onDelivered;
        this.offChain = new OffChainReviews(options.logger);
        this.verdicts = new VerdictWakeDelivery({
            options,
            reportTarget: (assignment) => this.reportTarget(assignment),
            track: (run) => this.track(run),
            serialized: (run) => this.serialized(run),
            isClosed: () => this.closed,
            onDelivered,
        });
        this.delivery = new ReportBatchDelivery({
            options,
            reported: this.reported,
            reportable: (sessionId) => this.reportable(sessionId),
            // A report read back from its event carries its reply reviewed again (see deliveredReport).
            makePending: (session, assignment, signal, initiator) => this.deliveredReport({ session, assignment }, signal, initiator),
            currentTarget: (assigner) => this.currentTarget(assigner),
            message: (items) => this.reportMessage(items),
            acknowledge: (pending, target, turnId) => this.acknowledge(pending, target, turnId),
        });
        this.mainTurnEnds = new MainTurnEnds(options, BUNNY_AGENT_NAME);
        // Reports leave the inbox one batch per coordinator, in this service's own order of work.
        options.inbox.register('turn_ended', {
            batch: true,
            process: (events) => this.processReportEvents(events),
        });
        // The one startup scan (2.15): rounds the last process left unreported become events.
        options.inbox.addReconciliation('task-reports', () => this.reconcile());
        this.unsubscribe = options.events.subscribe({
            next: (event) => this.track(() => this.observe(event)),
        });
        this.verdictWiring = new ReportVerdictWiring({
            options: this.options,
            reviewTimeoutMs: MAX_BACKSTOP_RETRIES * BACKSTOP_INTERVAL_MS,
            userTurn: (signal) => this.userTurn(signal),
            lastReply: (messages) => lastReply(messages),
            track: (run) => this.track(run),
            offChainInOrder: (task, review, apply) => this.offChain.inOrder(task, review, apply),
        });
    }
    restartContinuation;
    /** @see ReportVerdictWiring.bind */
    bindVerdictPort(port) {
        this.verdictWiring.bind(port);
    }
    bindRestartContinuation(fn) {
        this.restartContinuation = fn;
    }
    /** A round that ended outside a terminal event: a failed queued start, or a background stop. */
    ended(signal, state) {
        this.captureOffChain({ ...signal, state });
    }
    /** Whether this task's finished round has a report the coordinator has not received yet. */
    awaiting(sessionId) {
        return this.openReports(sessionId).length > 0;
    }
    /**
     * Whether Bunny is about to check or is handling this task's last round: its report waits to
     * reach Bunny, or the failed round's report is in Bunny's Turn. A round the user started is not
     * Bunny's to check. The review of a finished round is on the task itself.
     */
    reviewing(sessionId) {
        if (this.handling.has(sessionId))
            return true;
        return this.openReports(sessionId).some((event) => event.payload['checked'] === true);
    }
    /** The task's report events still waiting in the inbox; none when it cannot be read. */
    openReports(sessionId) {
        try {
            const open = this.options.inbox.open({ type: 'turn_ended', taskSessionId: sessionId });
            return this.delivery.waiting(open);
        }
        catch (error) {
            this.options.logger.warn({ sessionId, error: error instanceof Error ? error.message : String(error) }, 'Assignment report inbox unreadable');
            return [];
        }
    }
    /** @see MainTurnEnds.settled and MainTurnEnds.freeWaiting */
    settled(sessionId, turnId) {
        this.mainTurnEnds.settled(sessionId, turnId);
        this.track(() => this.mainTurnEnds.freeWaiting(sessionId, turnId));
    }
    /**
     * A review verdict was stored: wake the checked task's assigner in a Turn of its own,
     * so Bunny reads the verdict, tells the user, and only then concludes the task.
     *
     * Call this only for a verdict the store actually applied. Redelivery safety does not
     * rely on that: a verdict already marked delivered in task history is never woken
     * again, so a retry after a crash cannot produce a second Turn.
     */
    verdictRecorded(sessionId, verdict) {
        this.verdicts.recorded(sessionId, verdict);
    }
    /** Startup recovery; the rounds left unreported are reconciled by the inbox's recovery. */
    async ready() {
        this.startBackstop();
    }
    /**
     * The startup scan: every task's last round the previous process did not report, and every
     * stored verdict nobody woke, become inbox events. One already written is not written again.
     */
    async reconcile() {
        for (const { sessionId, assignment } of await this.options.tasks.list({ archived: false })) {
            if (assignment.reportBack)
                await this.reconcileTask(sessionId, assignment);
        }
        await this.verdicts.recover();
        await this.verdictWiring.sweep();
    }
    async reconcileTask(sessionId, assignment) {
        const session = await this.options.sessions.get(sessionId);
        if (!session || session.archived || session.status === 'started')
            return;
        if (!isVerdictGated(assignment) &&
            assignment.review &&
            !(await this.recoverReview({ session, assignment })))
            return;
        if (await this.delivery.recoverInterruptedDelivery(session, assignment))
            return;
        if (await this.tryRestartContinuation(session))
            return;
        await this.recoverRound(session, undefined, { settled: true });
    }
    async tryRestartContinuation(session) {
        if (!stoppedByRestart(session) || !this.restartContinuation)
            return false;
        return (await this.restartContinuation(session.sessionId)) !== 'fallback';
    }
    /**
     * Reports the task's last round if the previous process did not. A round the
     * app's restart cut off goes back to Bunny as a failed round, once for its
     * Turn; it is never run again by itself.
     */
    async recoverRound(session, detail, { backstop = false, settled = false } = {}) {
        const last = await this.options.facts.lastTurn(session.sessionId);
        if (!last)
            return;
        const interrupted = stoppedByRestart(session);
        if (interrupted)
            await this.appendRound(session.sessionId, last.turnId, 'interrupted');
        const signal = {
            sessionId: session.sessionId,
            turnId: last.turnId,
            state: last.state,
            key: `${session.sessionId}:${last.turnId}:${last.state}`,
            ...(interrupted ? { detail: resolveRoundInterruptedByRestart(), interrupted } : {}),
            ...(!interrupted && detail ? { detail } : {}),
        };
        // At startup the session's state is settled: most last rounds reported long ago, and only one
        // that still reports is reviewed. The review runs beside the chain, so verdicts recover at once.
        this.captureOffChain(signal, backstop ? { backstop } : {}, settled);
    }
    startBackstop() {
        if (this.closed || this.backstopTimer)
            return;
        this.backstopTimer = setInterval(() => this.track(() => this.runBackstop()), BACKSTOP_INTERVAL_MS);
        this.backstopTimer.unref?.();
    }
    async runBackstop() {
        const outstanding = new Set();
        for (const { sessionId, assignment } of await this.options.tasks.list({ archived: false })) {
            if (!assignment.reportBack)
                continue;
            try {
                const key = await this.retryTask(sessionId, assignment);
                if (key)
                    outstanding.add(key);
            }
            catch (error) {
                this.options.logger.warn({ sessionId, error: error instanceof Error ? error.message : String(error) }, 'Assignment report retry failed');
            }
        }
        for (const key of this.backstopRetries.keys())
            if (!outstanding.has(key))
                this.backstopRetries.delete(key);
        for (const coordinatorId of new Set([...this.handling.values()].map((e) => e.coordinatorId)))
            if (await this.heldReviewEnd(coordinatorId))
                this.releaseHandling(coordinatorId);
        // A review that will never report releases the gate it holds, so no task waits for good.
        await this.verdictWiring.sweep();
        // A verdict wake held by a busy assigner is retried here too, and one given up is written
        // again: the wake was retried until it went out (spec 3.6).
        await this.verdicts.recover();
        this.verdicts.retryAll({ backstop: true });
    }
    /** One task's backstop retry. Returns the key of the report still outstanding. */
    async retryTask(sessionId, assignment) {
        const session = await this.options.sessions.get(sessionId);
        if (!session || session.archived)
            return undefined;
        // Same as in ready(): the verdict sweep owns a gated task's review, not this retry. An
        // undelivered report of a gated task is still retried below like any other.
        if (!isVerdictGated(assignment) && assignment.review) {
            const task = { session, assignment };
            const end = await this.heldReviewEnd(task.assignment.review.sessionId);
            if (!end || (await this.options.facts.status(session)).pendingQuestionCount)
                return undefined;
            const key = task.assignment.review.reportKey;
            if (this.spendBackstopRetry(sessionId, key))
                await this.closeHeldReview(task, end);
            return key;
        }
        const key = await this.unreportedRound(session, assignment);
        if (key && this.spendBackstopRetry(sessionId, key))
            await this.recoverRound(session, session.errorMessage, { backstop: true });
        return key;
    }
    spendBackstopRetry(sessionId, key) {
        const spent = this.backstopRetries.get(key) ?? 0;
        if (spent >= MAX_BACKSTOP_RETRIES)
            return false;
        this.backstopRetries.set(key, spent + 1);
        if (spent + 1 === MAX_BACKSTOP_RETRIES)
            this.options.logger.warn({ sessionId, reportKey: key }, 'Assignment report retries are spent; it waits for the next event or restart');
        return true;
    }
    /**
     * The key of the task's last round when it finished and never reported. Null
     * when a report for it went out, the task moved on, or something still holds
     * it: a question or approval waiting for the user, or a next round in the queue.
     */
    async unreportedRound(session, assignment) {
        const last = await this.settledRound(session, assignment);
        if (!last)
            return undefined;
        // A failure is news once per assignment (reportKey), whatever its error reads now.
        const reported = assignment.lastReportedKey;
        const failurePrefix = `${session.sessionId}:${assignment.assignedAt}:failed:`;
        if (last.state === 'failed' &&
            !stoppedByRestart(session) &&
            reported?.startsWith(failurePrefix))
            return undefined;
        const key = `${session.sessionId}:${last.turnId}:${last.state}`;
        return reported === key || this.reported.has(key) ? undefined : key;
    }
    /** The task's last round, when it finished and nothing still holds the task. */
    async settledRound(session, assignment) {
        if (assignment.pendingStart || !roundEnded(session))
            return undefined;
        if (assignment.completion && assignment.completion.reason !== 'user_round')
            return undefined;
        const last = await this.options.facts.lastTurn(session.sessionId);
        if (!last || !(await this.allowsSettledBackstopRound(session.sessionId, assignment, last)))
            return undefined;
        const status = await this.options.facts.status(session);
        return status.state === last.state && !status.pendingQuestionCount ? last : undefined;
    }
    async allowsSettledBackstopRound(sessionId, assignment, last) {
        if (last.state !== 'completed' && last.state !== 'failed')
            return false;
        if (!assignment.completion)
            return true;
        return last.state === 'completed' && (await this.userTurn({ sessionId, turnId: last.turnId }));
    }
    /**
     * How a review held after its Turn ended comes out, once its coordinator is
     * idle with no question left to wait for. A running Turn ends it by event.
     */
    async heldReviewEnd(coordinatorId) {
        const coordinator = await this.options.sessions.get(coordinatorId);
        if (!coordinator || coordinator.status === 'started')
            return undefined;
        if ((await this.options.facts.status(coordinator)).pendingQuestionCount)
            return undefined;
        const last = await this.options.facts.lastTurn(coordinatorId);
        return last && HELD_REVIEW_END[last.state];
    }
    closeHeldReview(task, type) {
        return this.finishReview(task, { type, payload: { turnId: task.assignment.review.turnId } });
    }
    /** A failure Bunny did not handle before its Turn ended now waits for the user. */
    releaseHandling(coordinatorId) {
        for (const entry of [...this.handling.values()])
            if (entry.coordinatorId === coordinatorId)
                this.endHandling(coordinatorId, entry.turnId);
    }
    /**
     * The user skipped a question, so what it held moves on now: a coordinator's
     * reviews close, and a finished task reports. An answer needs none of this: it
     * starts a Turn of its own, whose events carry the task on.
     */
    async questionDismissed(sessionId) {
        const session = await this.options.sessions.get(sessionId);
        if (!session)
            return;
        if (session.agentName === BUNNY_AGENT_NAME)
            await this.closeHeldReviews(session.sessionId);
        const assignment = await this.options.tasks.get(sessionId);
        if (!assignment?.reportBack || session.archived)
            return;
        if (assignment.review)
            return this.closeHeldReviews(assignment.review.sessionId);
        if (await this.unreportedRound(session, assignment))
            await this.recoverRound(session, session.errorMessage);
    }
    async closeHeldReviews(coordinatorId) {
        const end = await this.heldReviewEnd(coordinatorId);
        if (!end)
            return;
        for (const task of await this.reviewingTasks(coordinatorId))
            await this.closeHeldReview(task, end);
        this.releaseHandling(coordinatorId);
    }
    /**
     * The previous process ended this review before it finished. Returns whether
     * the report should be captured again; a review still running is left alone.
     */
    async recoverReview(task) {
        const coordinator = await this.options.sessions.get(task.assignment.review.sessionId);
        if (coordinator?.status === 'started')
            return false;
        const retry = this.reviewRetryFor(task, true);
        await this.options.tasks.finishReview(task.session.sessionId, {
            ...(retry.reviewRetries ? { reviewRetries: retry.reviewRetries } : {}),
            ...(retry.gaveUp
                ? {
                    reviewError: reviewErrorFor(task.assignment.review, { restart: true }, this.options.nowMs()),
                }
                : {}),
            clearReportedKey: retry.retry,
            result: 'failed',
        });
        return retry.retry;
    }
    async close() {
        this.closed = true;
        this.unsubscribe();
        if (this.backstopTimer)
            clearInterval(this.backstopTimer);
        for (const timer of this.writeRetryTimers.values())
            clearTimeout(timer);
        this.writeRetryTimers.clear();
        await this.offChain.settled();
        await this.work;
    }
    track(run, skipped) {
        const previous = this.work;
        this.work = (async () => {
            await previous;
            if (this.closed) {
                skipped?.();
                return;
            }
            try {
                await run();
            }
            catch (error) {
                this.options.logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Assignment report operation failed');
            }
        })();
    }
    /** Runs `run` in this service's order of work and answers what it answers, or its error. */
    serialized(run) {
        return new Promise((resolve, reject) => {
            this.track(async () => {
                try {
                    resolve(await run());
                }
                catch (error) {
                    reject(error);
                }
            }, () => reject(new Error('Assignment report service is closed')));
        });
    }
    /**
     * Reviews a round's reply beside the chain, then captures its report on it, a task's rounds in
     * the order they ended. Capture checks there whether the round still reports.
     */
    captureOffChain(signal, options = {}, settled = false) {
        this.offChain.inOrderOnce({
            key: roundKey(signal.sessionId, signal.turnId),
            task: signal.sessionId,
            review: () => this.reviewRound(signal, settled),
            apply: (reviewed) => this.track(() => this.capture(signal, options, reviewed)),
        });
    }
    /**
     * The round's reply as its report would carry it; nothing for a round that never reports, so no
     * reply of a concluded or reported round is sent for review. Unless the session's state is
     * `settled`, only the task record is asked: an event can arrive before its session reads ended.
     */
    async reviewRound(signal, settled) {
        const gate = settled ? await this.reportGate(signal) : await this.recordGate(signal);
        if (!gate)
            return undefined;
        const messages = signal.turnId
            ? await this.options.facts.messages(signal.sessionId, signal.turnId)
            : [];
        const completed = signal.state === 'completed';
        const targetSessionId = 'target' in gate ? gate.target : await this.safeReportTarget(gate.task.assignment);
        const reply = await reviewedReport(this.options.writeReview, lastReply(messages), gate.task.session.sessionId, { completed, targetSessionId });
        return { targetSessionId, reply };
    }
    async observe(event) {
        // A new round of a task leaves the error Bunny was handling behind.
        if (event.type === 'session.start')
            this.handling.delete(event.payload.sessionId);
        if (isSkipEvent(event))
            return this.questionDismissed(event.payload.sessionId);
        if (isTerminalEvent(event))
            await this.recordRound(event);
        if (isTerminalEvent(event))
            await this.verdictWiring.reviewVerdict(event);
        await this.reviewEvent(event);
        if (isTerminalEvent(event))
            await this.mainTurnEnds.ended(event);
        const signal = reportSignal(event);
        if (signal)
            this.captureOffChain(signal);
        // Every held report and verdict wake is read again, as before; one that waits for its
        // Session to go idle keeps waiting for that Session's idle signal (spec 3.7).
        if (isTerminalEvent(event)) {
            this.options.inbox.recheckAll('turn_ended');
            this.verdicts.retryAll();
        }
    }
    /** Every finished round of a task enters its history once, whoever started it. */
    async recordRound(event) {
        const { sessionId, turnId } = event.payload;
        if (!turnId)
            return;
        const state = ROUND_STATE[event.type];
        const written = await this.appendRound(sessionId, turnId, state, roundErrorKind(event));
        // The stop reaches the panel and timeline here; its report goes out through capture().
        if (written && state === 'aborted')
            this.onDelivered?.(sessionId);
    }
    async appendRound(sessionId, turnId, state, errorKind) {
        const initiator = (await this.userTurn({ sessionId, turnId })) ? 'user' : 'assigner';
        return this.options.tasks.appendEvent(sessionId, {
            type: 'task.round_ended',
            payload: { turnId, state, initiator, ...(errorKind ? { errorKind } : {}) },
            dedupeKey: `round:${sessionId}:${turnId}`,
        });
    }
    async reviewEvent(event) {
        if (event.type === 'questionnaire.ask')
            return this.noteAsk(event);
        if (event.type !== 'session.start' && !isTerminalEvent(event))
            return;
        const coordinator = await this.options.sessions.get(event.payload.sessionId);
        if (coordinator?.agentName !== BUNNY_AGENT_NAME)
            return;
        const asked = this.askedThisTurn.delete(coordinator.sessionId);
        const tasks = await this.reviewingTasks(coordinator.sessionId);
        if (event.type === 'session.start') {
            this.resumeHandling(coordinator.sessionId, event.payload.turnId);
            return this.resumeReview(tasks, event.payload.turnId);
        }
        // Only a question asked in this turn waits for its answer. An older question still
        // pending from an earlier turn has nothing to do with this review and must not hold it.
        if (event.type === 'session.finish' &&
            asked &&
            (await this.options.facts.status(coordinator)).pendingQuestionCount > 0)
            return;
        for (const task of tasks)
            await this.finishReview(task, event);
        this.endHandling(coordinator.sessionId, event.payload.turnId);
    }
    /** The answer to Bunny's question carries the handling of a failure on in a new Turn. */
    resumeHandling(coordinatorId, turnId) {
        if (!turnId)
            return;
        for (const entry of this.handling.values())
            if (entry.coordinatorId === coordinatorId)
                entry.turnId = turnId;
    }
    /**
     * Bunny's Turn ended without sending the task on or closing it: the error is
     * one Bunny did not handle, and it now waits for the user.
     */
    endHandling(coordinatorId, turnId) {
        for (const [sessionId, entry] of this.handling) {
            if (entry.coordinatorId !== coordinatorId || entry.turnId !== turnId)
                continue;
            this.handling.delete(sessionId);
            this.onDelivered?.(sessionId);
        }
    }
    /** A recovery redelivery after restart re-shows an old question; it was not asked now. */
    async noteAsk(event) {
        if (event.payload.deliveryReason === 'recovery')
            return;
        const session = await this.options.sessions.get(event.payload.sessionId);
        if (session?.agentName === BUNNY_AGENT_NAME)
            this.askedThisTurn.add(session.sessionId);
    }
    /** Open tasks whose report this coordinator is reviewing. */
    async reviewingTasks(coordinatorId) {
        const tasks = [];
        for (const { sessionId, assignment } of await this.options.tasks.list({
            archived: false,
            reviewSessionId: coordinatorId,
        })) {
            if (assignment.review?.sessionId !== coordinatorId || assignment.completion)
                continue;
            const session = await this.options.sessions.get(sessionId);
            if (session && !session.archived)
                tasks.push({ session, assignment: assignment });
        }
        return tasks;
    }
    async resumeReview(tasks, turnId) {
        if (!turnId)
            return;
        // A questionnaire answer resumes review in a new Turn without a duplicate report.
        for (const task of tasks)
            await this.options.tasks.resumeReview(task.session.sessionId, turnId);
    }
    /**
     * A successful review closes the task. A failed review redelivers a bounded
     * number of times, then gives up. A stopped review did not get done either:
     * it gives up at once, since the user stopped it (R6.4). A review that gave
     * up keeps the task open with its report marked as delivered: the report is
     * already in the coordinator's history, so nothing restarts it, here or after
     * a restart, and the task waits for the user with the reason.
     */
    async finishReview(task, event) {
        const assignment = task.assignment;
        const review = assignment.review;
        if (review.turnId !== event.payload.turnId)
            return;
        const success = event.type === 'session.finish';
        if (success && (await this.options.facts.status(task.session)).state !== 'completed')
            return;
        const { retry, reviewRetries, gaveUp } = this.reviewRetryFor(task, event.type === 'session.error');
        const sessionId = task.session.sessionId;
        if (await reviewConclusionHeld(assignment, success, sessionId, this.options.facts)) {
            await this.options.tasks.finishReview(sessionId, {
                clearReportedKey: false,
                result: REVIEW_RESULT[event.type],
            });
            this.onDelivered?.(sessionId);
            return;
        }
        await this.completeReview(task, event, { retry, reviewRetries, gaveUp });
    }
    async completeReview(task, event, { retry, reviewRetries, gaveUp }) {
        const sessionId = task.session.sessionId;
        const review = task.assignment.review;
        const success = event.type === 'session.finish';
        const reviewError = givenUpError(review, event, gaveUp === true, this.options.nowMs());
        const closed = await this.options.tasks.finishReview(sessionId, {
            ...(reviewRetries ? { reviewRetries } : {}),
            ...(success ? { completion: await this.reviewedCompletion(task) } : {}),
            ...(reviewError ? { reviewError } : {}),
            clearReportedKey: retry,
            result: REVIEW_RESULT[event.type],
        });
        if (success && closed) {
            this.options.onReviewConcluded?.({ sessionId, coordinatorSessionId: review.sessionId });
        }
        this.onDelivered?.(sessionId);
        if (retry)
            await this.redeliver(sessionId, review.reportKey, {
                retryCount: reviewRetries?.count ?? 0,
                cooldownMs: reviewCooldownMs(event),
            });
    }
    /**
     * Bunny's review ended without a conclusion: the report's summary stands for it. The
     * closure is marked automatic, so a background result the task started that finishes
     * later reopens the task instead of only telling Bunny.
     */
    async reviewedCompletion(task) {
        return {
            state: 'completed',
            by: 'assigner',
            at: this.options.nowMs(),
            reason: 'review_passed',
            automatic: true,
            summary: task.assignment.review.summary,
            ...(await deliveredArtifacts(this.options.assets, task.session.sessionId)),
        };
    }
    /** The retry decision for one review attempt, logging once the retries are spent. */
    reviewRetryFor(task, unfinished) {
        const retry = reviewRetry(task.assignment, unfinished);
        if (retry.gaveUp)
            this.options.logger.warn({ sessionId: task.session.sessionId, reportKey: task.assignment.review.reportKey }, 'Assignment review kept failing; the report waits for the user');
        return retry;
    }
    /**
     * A failed review's report goes out again as an event of its own, keyed by its retry count; a
     * refusal cool-down that failed it is its earliest processing time (spec 4.2).
     */
    async redeliver(sessionId, deliveredKey, retry) {
        const { retryCount, cooldownMs } = retry;
        this.reported.delete(deliveredKey);
        const last = await this.options.facts.lastTurn(sessionId);
        const nowMs = this.options.nowMs();
        if (last)
            this.captureOffChain({
                sessionId,
                turnId: last.turnId,
                state: last.state,
                key: `${sessionId}:${last.turnId}:${last.state}`,
            }, {
                // The delivered report's event ended; its retry is an event of its own.
                generation: `retry-${retryCount}`,
                ...(cooldownMs === undefined ? {} : { holdUntilMs: nowMs + cooldownMs }),
            });
    }
    /**
     * Every finished, failed or stopped round reports back, marked with who started it. A round the
     * user started in the task is never reviewed: it closes here as completed by the user (R5.3). A
     * reviewed round is already on its way, so the user marking the task done keeps its report.
     */
    async capture(signal, options, reviewed) {
        const gate = await this.reportGate(signal, true);
        if (!gate)
            return;
        const { task, key, initiator, target } = gate;
        const { session } = task;
        this.replyCache.remember(key, reviewed);
        const made = await this.makePending(task, { ...signal, key }, initiator, reviewed.reply);
        const pending = await this.closeUserRound(made);
        let written = false;
        try {
            written = this.delivery.write({
                type: 'turn_ended',
                producer: 'worker',
                targetSessionId: target,
                taskSessionId: session.sessionId,
                payload: reportPayload(pending, signal, options.holdUntilMs),
            }, `turn_ended:${key}${options.generation ? `:${options.generation}` : ''}`, options.backstop === true);
        }
        catch (error) {
            this.scheduleReportWriteRetry(session.sessionId, pending.assignment);
            throw error;
        }
        // The task now waits for its report to reach the assigner; its status shows that.
        if (written)
            this.onDelivered?.(session.sessionId);
    }
    /** What the task record alone says of whether a round reports. */
    async recordGate(signal, alreadyPending = false) {
        if (!REPORTED_ROUND_STATES.has(signal.state))
            return undefined;
        const task = await this.reportable(signal.sessionId);
        if (!task)
            return undefined;
        const key = reportKey(task.assignment, signal);
        const initiator = (await this.userTurn(signal)) ? 'user' : 'assigner';
        const gate = { key, reported: this.reported, initiator, state: signal.state, alreadyPending };
        return recordReports(task, gate) ? { task, key, initiator } : undefined;
    }
    /** Whether a round reports now and to whom; background work still running holds it back. */
    async reportGate(signal, alreadyPending = false) {
        const gate = await this.recordGate(signal, alreadyPending);
        if (!gate || !roundEnded(gate.task.session, signal.state))
            return undefined;
        const { state, pendingQuestionCount } = await this.options.facts.status(gate.task.session);
        if (pendingQuestionCount || (state === 'running' && signal.state !== 'stopped'))
            return;
        const target = await this.reportTarget(gate.task.assignment);
        return target ? { ...gate, target } : undefined;
    }
    /** Where a report goes: the assigner, or the current root when it was the root. */
    async reportTarget(assignment) {
        const assigner = await this.options.sessions.get(assignment.assignerSessionId);
        if (!assigner)
            return undefined;
        return assignment.assignerWasRoot
            ? this.options.agents.currentRoot(assignment.assignerAgentName)
            : this.currentTarget(assigner);
    }
    async safeReportTarget(assignment) {
        try {
            return await this.reportTarget(assignment);
        }
        catch (error) {
            this.options.logger.warn({ assignerSessionId: assignment.assignerSessionId, error }, 'Assignment report target unreadable; reviewing the reply in full');
            return undefined;
        }
    }
    async currentReportTarget(sessionId, fallback) {
        const task = await this.reportable(sessionId);
        return task ? this.safeReportTarget(task.assignment) : fallback;
    }
    /** Whether the user typed this round's input in the task; an unreadable source reads as Bunny's. */
    async userTurn(signal) {
        if (!signal.turnId)
            return false;
        try {
            return (await this.options.facts.startedByUser?.(signal.sessionId, signal.turnId)) === true;
        }
        catch (error) {
            this.options.logger.warn({ error: error instanceof Error ? error.message : String(error), ...signal }, 'Assignment round source unreadable; reporting it as the assigner round');
            return false;
        }
    }
    /** The user's own round ended normally: the task is done, by the user. */
    async closeUserRound(pending) {
        const { assignment, item } = pending;
        if (item.initiator !== 'user' || item.state !== 'completed' || assignment.completion)
            return pending;
        const closed = await this.options.tasks.close(item.sessionId, {
            state: 'completed',
            by: 'user',
            at: this.options.nowMs(),
            reason: 'user_round',
            summary: pending.summary,
            ...(await deliveredArtifacts(this.options.assets, item.sessionId)),
        });
        return closed ? { ...pending, assignment: closed } : pending;
    }
    async reportable(sessionId) {
        const session = await this.options.sessions.get(sessionId);
        const assignment = session && (await this.options.tasks.get(sessionId));
        return session && assignment ? { session, assignment } : undefined;
    }
    /**
     * Delivers due `turn_ended` events. An uncached reply (an event left from before a restart) is
     * reviewed off-chain first and deferred until `dueNow`, so neither `serialized` nor the target's
     * inbox lane waits on a write-review gateway call.
     */
    scheduleReportWriteRetry(sessionId, assignment) {
        if (this.closed || this.writeRetryTimers.has(sessionId))
            return;
        const timer = setTimeout(() => {
            this.writeRetryTimers.delete(sessionId);
            if (this.closed)
                return;
            this.track(async () => {
                const latest = (await this.options.tasks.get(sessionId)) ?? assignment;
                await this.retryTask(sessionId, latest);
            });
        }, 1_000);
        timer.unref?.();
        this.writeRetryTimers.set(sessionId, timer);
    }
    async processReportEvents(events) {
        if (!this.options.writeReview) {
            return this.serialized(() => this.delivery.deliverReports(events));
        }
        const outcomes = new Map();
        const unpins = [];
        try {
            const ready = await this.collectReadyReportEvents(events, outcomes, unpins);
            if (ready.length > 0) {
                const readyOutcomes = await this.serialized(() => this.delivery.deliverReports(ready));
                ready.forEach((event, index) => {
                    outcomes.set(event.seq, readyOutcomes[index] ?? { kind: 'wait' });
                });
            }
            return events.map((event) => outcomes.get(event.seq) ?? { kind: 'wait' });
        }
        finally {
            for (const unpin of unpins)
                unpin();
        }
    }
    async collectReadyReportEvents(events, outcomes, unpins) {
        const ready = [];
        const newestSeqs = new Set([...newestPerTask(events).newest.values()].map((item) => item.seq));
        const pendingWarm = [];
        const parsed = events.map((rawEvent) => {
            if (!newestSeqs.has(rawEvent.seq))
                return undefined;
            const event = this.delivery.currentEvent(rawEvent);
            const sessionId = event.taskSessionId;
            const payload = sessionId ? readReportPayload(event.payload) : undefined;
            if (sessionId && !payload)
                this.options.logger.warn({ seq: event.seq, taskSessionId: sessionId }, 'Report event payload is unreadable; its review is skipped');
            if (!sessionId || !payload)
                return undefined;
            if (this.replyCache.has(payload.key))
                unpins.push(this.replyCache.pinOne(payload.key));
            return { event, sessionId, payload };
        });
        const targets = await Promise.all(parsed.map((item) => item ? this.currentReportTarget(item.sessionId, item.event.targetSessionId) : undefined));
        events.forEach((rawEvent, index) => {
            const item = parsed[index];
            const currentTarget = targets[index];
            if (!item || this.hasReviewedForTarget(item.payload.key, currentTarget)) {
                ready.push(rawEvent);
                return;
            }
            pendingWarm.push(async () => {
                const failed = this.replyCache.takeFailure(item.payload.key);
                if (failed.found)
                    return void outcomes.set(rawEvent.seq, { kind: 'failed', error: failed.error });
                if (!(await this.delivery.stillCurrent(item.sessionId, item.payload)))
                    return void ready.push(rawEvent);
                this.warmReplyReview(item.sessionId, item.payload, item.event, currentTarget);
                outcomes.set(rawEvent.seq, { kind: 'later', atMs: this.options.nowMs() + UNREVIEWED_RETRY_MS });
            });
        });
        await Promise.all(pendingWarm.map((run) => run()));
        return ready;
    }
    warmReplyReview(sessionId, payload, event, targetSessionId) {
        const dedupeKeys = this.replyCache.beginReview(payload.key, event.dedupeKey);
        if (!dedupeKeys)
            return;
        const key = roundKey(sessionId, payload.turnId);
        // Startup recovery reviews this very round beside the chain: one gateway call serves both,
        // and the row that waited for it hears the answer at once.
        this.offChain.inOrderOnce({
            key,
            task: key,
            review: () => this.reviewUncachedReply(sessionId, payload, targetSessionId),
            apply: (reviewed) => this.replyCache.remember(payload.key, reviewed),
            after: () => this.reviewedOffChain(payload.key, dedupeKeys),
        });
    }
    /** The reply a leftover report carries, reviewed; a failure is kept for its next deferral. */
    async reviewUncachedReply(sessionId, payload, targetSessionId) {
        try {
            const messages = payload.turnId
                ? await this.options.facts.messages(sessionId, payload.turnId)
                : [];
            const reply = await reviewedReport(this.options.writeReview, lastReply(messages), sessionId, {
                completed: payload.state === 'completed',
                targetSessionId,
            });
            return { targetSessionId, reply };
        }
        catch (error) {
            this.replyCache.recordFailure(payload.key, error);
            throw error;
        }
    }
    /** A reply reviewed beside the chain: every row that waited for it is due now. */
    reviewedOffChain(key, dedupeKeys) {
        this.replyCache.finishReview(key);
        if (this.closed)
            return;
        for (const dedupeKey of dedupeKeys)
            this.options.inbox.dueNow(dedupeKey);
    }
    hasReviewedForTarget(key, targetSessionId) {
        const cached = this.replyCache.get(key);
        return cached !== undefined && cached.targetSessionId === targetSessionId;
    }
    /**
     * A report read back from its inbox event at delivery: uses the reply reviewed off-chain at
     * capture or by `warmReplyReview` before entering `serialized`.
     */
    async deliveredReport(task, signal, initiator) {
        const targetSessionId = await this.safeReportTarget(task.assignment);
        const cached = this.replyCache.get(signal.key);
        if (cached && cached.targetSessionId === targetSessionId) {
            return this.makePending(task, signal, initiator, cached.reply);
        }
        const messages = signal.turnId
            ? await this.options.facts.messages(signal.sessionId, signal.turnId)
            : [];
        const reply = await reviewedReport(this.options.writeReview, lastReply(messages), task.session.sessionId, {
            completed: signal.state === 'completed',
            targetSessionId,
        });
        return this.makePending(task, signal, initiator, reply);
    }
    async makePending({ session, assignment }, signal, initiator, reply) {
        const item = {
            worklineId: this.options.worklines.sessionSpace(session.sessionId),
            sessionId: session.sessionId,
            title: session.title ?? '',
            projectName: executionLocationLabel(session),
            state: signal.state,
            initiator,
            ...(signal.detail ? { detail: signal.detail } : {}),
            ...(signal.state === 'stopped' && stoppedByUser(session)
                ? { stoppedByUser: true }
                : {}),
        };
        const spaceName = item.worklineId
            ? ((await this.options.worklines.list()).find((space) => space.id === item.worklineId)
                ?.name ?? item.worklineId)
            : undefined;
        return {
            ...(await reportDeliveries(this.options, session, assignment, { ...signal, initiator })),
            item,
            turnId: signal.turnId,
            assignment,
            key: signal.key,
            // The reply re-enters the coordinator's history and the task row: reviewed as input.
            text: reply.text,
            summary: reply.summary,
            spaceName,
        };
    }
    currentTarget(assigner) {
        if (assigner.sessionType === 'root' || assigner.origin === 'root-repair')
            return this.options.agents.currentRoot(assigner.agentName);
        return Promise.resolve(assigner.sessionId);
    }
    reportMessage(items) {
        const reports = items.map(renderTaskReport);
        return {
            content: reports.map((report) => report.content).join('\n\n'),
            displayContent: reports.map((report) => report.displayContent).join('\n\n'),
            attachments: [],
            origin: assignmentReportOrigin(items, MAX_REVIEW_RETRIES),
        };
    }
    async acknowledge(pending, target, turnId) {
        this.reported.add(pending.key);
        if (this.reported.size > 1000) {
            const oldest = this.reported.values().next().value;
            if (oldest)
                this.reported.delete(oldest);
        }
        const checked = checkedByBunny(pending);
        // A verdict-gated task is checked by its own review task, not by Bunny's turn: writing
        // assignment.review here would hand the automatic conclusion path a task the gate owns.
        const gated = isVerdictGated(pending.assignment);
        // Only the round this report was made for records it; a newer send keeps its own state.
        await this.options.tasks.recordReport(pending.item.sessionId, pending.assignment, {
            reportKey: pending.key,
            ...reportRound(pending),
            // Only Bunny's own round is reviewed; the user's round is not an approval to check.
            ...(checked && !gated && pending.item.state === 'completed'
                ? {
                    review: markReviewSummaryChecked({
                        sessionId: target,
                        turnId,
                        reportKey: pending.key,
                        summary: pending.summary,
                    }),
                }
                : {}),
        });
        if (checked && pending.item.state === 'failed')
            this.handling.set(pending.item.sessionId, { coordinatorId: target, turnId });
        this.onDelivered?.(pending.item.sessionId);
    }
}
/** The refusal cool-down a failed review names, if any (dogfood fixes spec 5.4). */
function reviewCooldownMs(event) {
    return event.type === 'session.error' ? refusalCooldownMs(event.payload.error) : undefined;
}
//# sourceMappingURL=report.service.js.map