import { ConversationTurnRejectedError } from '@mavis/conversation-contract';
import { verdictIdempotencyKey, } from '../../session-system/index.js';
import { renderVerdictNotice } from './verdict-notice.js';
/**
 * The origin a wake Turn carries: only the chat to answer in, and only when there is
 * one. A desktop task's wake stays exactly as before, with no origin at all. The key
 * is not `assignmentReport`: a wake is not a task report, and its wake reason stays.
 */
function verdictWakeOrigin(channel) {
    return channel ? { verdictWake: { channel: { ...channel } } } : undefined;
}
function channelKey(wake) {
    const channel = wake.originChannel;
    return channel
        ? JSON.stringify([channel.platform, channel.clientName, channel.chatId, channel.threadId ?? ''])
        : '';
}
/** How long a stored verdict waits before it wakes its assigner. */
const VERDICT_WAKE_DELAY_MS = 2000;
/** Task history type marking one verdict as already woken. */
const VERDICT_DELIVERED = 'task.verdict_delivered';
/**
 * Verdict wakes: a stored verdict reaches its assigner as a Turn of its own, so Bunny
 * reads the verdict, tells the user, and only then concludes the task.
 *
 * A stored verdict is written to Bunny's inbox as a `verdict_recorded` event; the processor
 * registered here wakes the assigner with every waiting verdict of one chat. Separate from report
 * batches: a verdict wake is not a task report and never carries a report origin; a task from an
 * IM chat carries only `verdictWake.channel`. A verdict already marked delivered in task history
 * is never woken again, so a retry after a crash cannot produce a second Turn.
 */
export class VerdictWakeDelivery {
    deps;
    constructor(deps) {
        this.deps = deps;
        deps.options.inbox.register('verdict_recorded', {
            batch: true,
            process: (events) => deps.serialized(() => this.deliver(events)),
            gaveUp: (event) => deps.serialized(() => this.writeAgain(event)),
        });
    }
    /**
     * A review verdict was stored: wake the checked task's assigner in a Turn of its own.
     *
     * Call this only for a verdict the store actually applied. Redelivery safety does not
     * rely on that: a verdict already marked delivered in task history is never woken
     * again, so a retry after a crash cannot produce a second Turn.
     */
    recorded(sessionId, verdict) {
        // A switched-off gate wakes nobody: there is no conclusion for the assigner to read and
        // act on, and the sweep releases whatever link is left instead.
        if (this.deps.options.verdictGate?.() !== true)
            return;
        this.deps.track(async () => {
            const assignment = await this.deps.options.tasks.get(sessionId);
            if (!assignment)
                return;
            if (await this.write(sessionId, assignment, verdict))
                this.deps.onDelivered?.(sessionId);
        });
    }
    /**
     * Every held wake is read again; used by the backstop and by terminal events. One waiting for
     * its assigner to go idle keeps waiting for that Session's idle signal, except at the backstop.
     */
    retryAll(options = {}) {
        // The backstop (spec 4.2) also takes up the wakes that wait for their assigner to go idle.
        if (options.backstop)
            this.deps.options.inbox.retryWaiting({ type: 'verdict_recorded' });
        this.deps.options.inbox.recheckAll('verdict_recorded');
    }
    /**
     * Startup reconciliation, run again by the five-minute backstop: a stored verdict whose event
     * was never written gets one now, and one whose event was given up (abandoned) is written again,
     * as the wake was retried until it went out and rebuilt at startup before (spec 3.6). A verdict
     * task history already records as delivered is dropped when its event is processed, so this
     * never produces a second Turn.
     */
    async recover() {
        if (this.deps.isClosed() || this.deps.options.verdictGate?.() !== true)
            return;
        for (const { sessionId, assignment } of await this.deps.options.tasks.list({
            archived: false,
        })) {
            const verdict = assignment.verdict;
            if (!verdict || assignment.completion)
                continue;
            await this.write(sessionId, assignment, verdict, { renew: true });
        }
    }
    /**
     * A wake the inbox gave up is written again under the next generation of its key, due after the
     * wake delay, and tried as before until it goes out, as the wake was retried every two seconds
     * before (spec 3.6). A verdict since concluded, superseded or already woken is not written again.
     */
    async writeAgain(event) {
        const sessionId = event.taskSessionId;
        if (!sessionId || this.deps.isClosed() || this.deps.options.verdictGate?.() !== true)
            return;
        const wake = await this.wakeOf(sessionId, event);
        if (!wake || (await this.alreadyWoken(wake)))
            return;
        await this.write(sessionId, wake.assignment, wake.verdict, { renew: true });
    }
    /**
     * Writes the wake's event; false when it was already written or has no assigner. `renew` writes
     * again one given up before (given up, recovery, backstop).
     */
    async write(sessionId, assignment, verdict, options = {}) {
        const target = await this.deps.reportTarget(assignment);
        if (!target)
            return false;
        const key = keyOf(verdict);
        return (this.deps.options.inbox.append({
            type: 'verdict_recorded',
            producer: 'worker',
            targetSessionId: target,
            taskSessionId: sessionId,
            dedupeKey: `verdict_recorded:${key}`,
            notBeforeMs: this.wakeAt(target, options.renew === true),
            payload: { key, reviewTaskId: verdict.reviewTaskId, revision: verdict.revision },
        }, options) !== undefined);
    }
    /**
     * A wake joins the wakes collecting for its assigner and goes out with them: the delay runs
     * from the first of them, as the in-memory batch's one timer did. With none collecting it
     * starts a batch of its own.
     *
     * A wake written again after one was given up keeps its own delay from now, whatever is
     * collecting for its assigner: it may go out with a batch that comes later, never with one
     * already due sooner, so a given-up wake is never re-sent before its two seconds (spec 3.6).
     */
    wakeAt(target, writtenAgain) {
        const at = this.deps.options.nowMs() + VERDICT_WAKE_DELAY_MS;
        if (writtenAgain)
            return at;
        const collecting = this.deps.options.inbox.collectingUntil({
            type: 'verdict_recorded',
            targetSessionId: target,
        });
        return collecting ?? at;
    }
    /**
     * The inbox processor: every waiting verdict wake of one assigner. Wakes whose assigner's main
     * conversation was replaced since they were written go to the current one, as reports do. A
     * busy assigner is never interrupted; its wakes wait for that Turn to end. One Turn answers one
     * chat: wakes of tasks from other chats wait for the next Turn.
     */
    async deliver(events) {
        const outcomes = new Map();
        const answer = () => events.map((event) => outcomes.get(event.seq) ?? { kind: 'wait' });
        const target = events[0].targetSessionId;
        const all = await this.collectPending(events, outcomes);
        const moved = await this.movedTarget(target, all);
        if (moved)
            return events.map((event) => outcomes.get(event.seq) ?? { kind: 'retarget', sessionId: moved });
        const targetSession = await this.deps.options.sessions.get(target);
        if (!targetSession || targetSession.status === 'started')
            return answer();
        const first = all[0];
        const pending = first ? all.filter((wake) => channelKey(wake) === channelKey(first)) : [];
        const nowMs = this.deps.options.nowMs();
        for (const wake of all)
            if (!pending.includes(wake))
                outcomes.set(wake.seq, { kind: 'later', atMs: nowMs + VERDICT_WAKE_DELAY_MS });
        if (pending.length)
            await this.handOver(target, pending, outcomes, nowMs);
        return answer();
    }
    /**
     * Where the wakes belong now, when not where they were written: the assigner's current main
     * conversation when the assigner was one, else the assigner (the rule of a report batch).
     */
    async movedTarget(target, wakes) {
        const wake = wakes.find((pending) => pending.assignment.assignerWasRoot) ?? wakes[0];
        const current = wake && (await this.deps.reportTarget(wake.assignment));
        return current && current !== target ? current : undefined;
    }
    /**
     * One Turn for the wakes of one chat. Done as soon as the submit names that Turn: the delivery
     * never waits for the Turn to start or end (spec 3.5).
     */
    async handOver(target, pending, outcomes, nowMs) {
        const turnId = await this.submit(target, pending);
        if (!turnId) {
            // Refused for now (the Session is compacting, closing, or a Turn raced in): tried again
            // after the beat, as the wake batch was before.
            for (const wake of pending)
                outcomes.set(wake.seq, { kind: 'later', atMs: nowMs + VERDICT_WAKE_DELAY_MS });
            return;
        }
        await this.markDelivered(pending);
        for (const wake of pending)
            outcomes.set(wake.seq, { kind: 'done' });
    }
    /**
     * The events' still-unwoken verdicts, one per task: a newer verdict of the task, one already
     * woken, or a task gone or closed makes an event stale.
     */
    async collectPending(events, outcomes) {
        const pending = [];
        const seen = new Set();
        for (const event of [...events].reverse()) {
            const sessionId = event.taskSessionId;
            const newest = Boolean(sessionId) && !seen.has(sessionId);
            if (sessionId)
                seen.add(sessionId);
            const wake = newest ? await this.wakeOf(sessionId, event) : undefined;
            if (!wake || (await this.alreadyWoken(wake))) {
                outcomes.set(event.seq, { kind: 'skipped', reason: 'superseded' });
                continue;
            }
            pending.unshift(wake);
        }
        return pending;
    }
    /**
     * The wake an event still stands for: its open task's current verdict, when it is the event's.
     * A task closed since (cancelled, taken over, concluded) has nothing left to wake for, as
     * {@link recover} reads it (spec 3.4).
     */
    async wakeOf(sessionId, event) {
        if (this.deps.options.worklines.isDeletedSpaceTask?.(sessionId))
            return undefined;
        const assignment = await this.deps.options.tasks.get(sessionId);
        const verdict = assignment?.verdict;
        if (!verdict || assignment.completion || keyOf(verdict) !== event.payload['key'])
            return undefined;
        return {
            sessionId,
            verdict,
            key: keyOf(verdict),
            seq: event.seq,
            assignment,
            ...(assignment.originChannel ? { originChannel: assignment.originChannel } : {}),
        };
    }
    /** Marks each delivered verdict in task history. */
    async markDelivered(pending) {
        for (const wake of pending) {
            // The delivered marker is deduped by the verdict's own idempotency key, so a
            // second flush, a retry or a restart cannot wake the assigner twice.
            await this.deps.options.tasks.appendEvent(wake.sessionId, {
                type: 'task.verdict_delivered',
                payload: {
                    key: wake.key,
                    reviewTaskId: wake.verdict.reviewTaskId,
                    revision: wake.verdict.revision,
                    outcome: wake.verdict.outcome,
                },
                dedupeKey: `${VERDICT_DELIVERED}:${wake.key}`,
            });
            this.deps.onDelivered?.(wake.sessionId);
        }
    }
    /** Whether task history already records this verdict as woken. */
    async alreadyWoken(wake) {
        try {
            const events = await this.deps.options.tasks.listEvents({
                sessionId: wake.sessionId,
                types: [VERDICT_DELIVERED],
            });
            return events.some((event) => event.payload.key === wake.key);
        }
        catch (error) {
            this.deps.options.logger.warn({
                sessionId: wake.sessionId,
                error: error instanceof Error ? error.message : String(error),
            }, 'Verdict delivery history unreadable; sending the wake again');
            return false;
        }
    }
    /** One Turn carrying every pending verdict of one chat; its Turn ID, none when refused. */
    async submit(target, pending) {
        const origin = verdictWakeOrigin(pending[0]?.originChannel);
        try {
            const result = await this.deps.options.conversation.ingress.submit({
                sessionId: target,
                source: 'communication',
                allowQueue: false,
                message: {
                    content: pending.map((wake) => renderVerdictNotice(wake)).join('\n\n'),
                    attachments: [],
                    ...(origin ? { origin } : {}),
                },
            });
            if ('accepted' in result && result.accepted === false)
                return undefined;
            return 'turnId' in result ? result.turnId : undefined;
        }
        catch (error) {
            if (!(error instanceof ConversationTurnRejectedError))
                throw error;
            return undefined;
        }
    }
}
function keyOf(verdict) {
    return verdictIdempotencyKey({ reviewTaskId: verdict.reviewTaskId, revision: verdict.revision });
}
//# sourceMappingURL=verdict-wake.js.map