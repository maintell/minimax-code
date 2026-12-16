import { settleInBackground } from '../../infra/async/settle.js';
import { USER_INPUT_KINDS } from '../../infra/conversation/user-input-inbox.js';
import { BUNNY_IDLE_EVENT_TYPES, BunnyInboxGaveUpError } from './contracts.js';
/** Delivery tries per event before it is given up (spec 3.6). */
const MAX_ATTEMPTS = 5;
/** The delay before each retry; the last one repeats. */
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000];
/** How long a claim holds; a delivery still running then is given up for this try (spec 3.3). */
const CLAIM_LEASE_MS = 5 * 60_000;
/** The shortest `later`: a delivery can never make the Worker spin. */
const MIN_LATER_MS = 50;
/** The longest delay one timer takes; a later event re-arms it. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The wait after a pass over a target that the store failed; it doubles up to the maximum. */
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
/**
 * The user's own inputs (spec 5), the kinds the entries write: their delivery runs the rest of the
 * entry that wrote them, and one that fails is never tried again (spec 3.6). Typed as inbox event
 * types, so a kind that is not one does not compile.
 */
const USER_INPUT_TYPES = USER_INPUT_KINDS;
const USER_INPUT = new Set(USER_INPUT_TYPES);
const IDLE_SIGNALS = new Set(BUNNY_IDLE_EVENT_TYPES);
/** The types the Worker takes up without a registered delivery. */
const OWN_TYPES = [...BUNNY_IDLE_EVENT_TYPES];
/**
 * The Worker (spec 3). Events are taken up per target Session: within a Session, the events
 * that can be processed now (due, not waiting for idle) go one at a time in sequence order, and
 * one that waits or is not due yet holds nothing behind it; Sessions run in parallel. It is woken,
 * never polled: by a write, by an idle signal, by the earliest due time (one timer) and by
 * startup. Every wake reads the table again, so a missed signal loses no event.
 */
export class BunnyInboxService {
    options;
    repo;
    processors = new Map();
    reconciliations = [];
    lanes = new Map();
    dirty = new Set();
    /** Events this process claimed and is delivering now, or whose answer it has yet to record. */
    held = new Set();
    /** Answers the store refused to record; their target's next pass records them first. */
    unrecorded = new Map();
    /** Events whose delivery the inbox closed under; that delivery's answer still ends them. */
    late = new Set();
    /** Those deliveries, each settling its events once it answers. */
    settling = new Map();
    lateRuns = 0;
    waiters = new Map();
    /** Targets whose last pass the store failed: the wait before their next pass. */
    backoffMs = new Map();
    /** Their timers; until one fires, nothing else wakes its target. */
    backoffTimers = new Map();
    timer;
    /** Events up to this seq were written before this process got ready; recovery takes them up. */
    bootSeq = Number.POSITIVE_INFINITY;
    started = false;
    recovered = false;
    closed = false;
    stopClosing = () => undefined;
    /** Settles on close, so a delivery that never returns does not hold close up. */
    closing = new Promise((resolve) => {
        this.stopClosing = () => resolve('closed');
    });
    constructor(options) {
        this.options = options;
        this.repo = options.repository;
    }
    append(input, options = {}) {
        if (this.closed)
            throw new Error('Bunny inbox is closed');
        let event;
        try {
            this.options.fault?.beforeWrite(input.type);
            const nowMs = this.options.nowMs();
            event = options.renew
                ? this.repo.insertOrRenew(input, nowMs)
                : this.repo.insert(input, nowMs);
        }
        catch (error) {
            this.report((telemetry) => telemetry.failure(error));
            throw error;
        }
        if (event)
            this.wake(event.targetSessionId);
        return event;
    }
    appendAndWait(input) {
        let event;
        try {
            event = this.append(input) ?? this.repo.byDedupeKey(input.dedupeKey);
        }
        catch (error) {
            return Promise.reject(error);
        }
        if (!event)
            return Promise.reject(new Error('Bunny inbox event was not written'));
        const ended = terminal(event.status);
        if (ended)
            return Promise.resolve({ status: ended });
        const seq = event.seq;
        return new Promise((resolve, reject) => {
            const list = this.waiters.get(seq) ?? [];
            list.push({ resolve, reject });
            this.waiters.set(seq, list);
        });
    }
    handled(type) {
        return this.processors.has(type) || OWN_TYPES.includes(type);
    }
    register(type, processor) {
        if (OWN_TYPES.includes(type))
            throw new Error(`Bunny inbox takes ${type} up itself`);
        this.processors.set(type, processor);
        for (const target of this.started ? this.guard(() => this.repo.openTargets(type), []) : [])
            this.wake(target);
    }
    addReconciliation(name, run) {
        this.reconciliations.push({ name, run });
    }
    recheck(sessionId) {
        this.wake(sessionId);
    }
    wakeIdle(sessionId) {
        if (this.closed)
            return;
        this.guard(() => this.repo.wakeIdle(sessionId, this.options.nowMs()), undefined);
        this.wake(sessionId);
    }
    recheckAll(type) {
        if (this.closed)
            return;
        for (const target of this.guard(() => this.repo.openTargets(type), []))
            this.wake(target);
    }
    retryWaiting(query) {
        if (this.closed)
            return;
        const nowMs = this.options.nowMs();
        for (const target of this.guard(() => this.repo.retryWaiting(query, nowMs), []))
            this.wake(target);
    }
    dueNow(dedupeKey) {
        if (this.closed)
            return;
        const event = this.guard(() => this.repo.dueNow(dedupeKey, this.options.nowMs()), undefined);
        if (event)
            this.wake(event.targetSessionId);
    }
    find(dedupeKey) {
        return this.repo.byDedupeKey(dedupeKey);
    }
    replaceOpenPayload(dedupeKey, payload) {
        if (this.closed)
            return undefined;
        return this.guard(() => this.repo.replaceOpenPayload(dedupeKey, payload, this.options.nowMs()), undefined);
    }
    get(seq) {
        return this.repo.get(seq);
    }
    open(query) {
        return this.repo.openForTask(query.type, query.taskSessionId);
    }
    latestDoneForTask(query) {
        return this.guard(() => this.repo.latestDoneForTask(query.type, query.taskSessionId, query.dedupeKeyPrefix), undefined);
    }
    collectingUntil(query) {
        const nowMs = this.options.nowMs();
        return this.guard(() => this.repo.collectingUntil(query.type, query.targetSessionId, nowMs), undefined);
    }
    bypass(seq) {
        if (this.closed)
            return false;
        const event = this.repo.get(seq);
        if (!event)
            return false;
        return this.settle(event, 'bypassed', { attempted: false, from: ['pending'] }, {});
    }
    ready(options = {}) {
        if (this.started || this.closed)
            return;
        // An unreadable store has no older events to hold back from.
        this.bootSeq = options.storeEmpty ? 0 : this.guard(() => this.repo.maxSeq(), 0);
        this.started = true;
    }
    async recover(signal) {
        if (this.closed || signal?.aborted)
            return;
        this.ready();
        const nowMs = this.options.nowMs();
        this.guard(() => this.repo.releaseClaims({ heldHere: this.held, nowMs }), []);
        // Nothing runs in the Sessions after a restart: what waited for idle is due again.
        this.guard(() => this.repo.wakeIdle(undefined, nowMs), undefined);
        this.guard(() => this.abandonUserInput(), undefined);
        for (const { name, run } of this.reconciliations) {
            if (signal?.aborted || this.closed)
                return;
            try {
                await run();
            }
            catch (error) {
                this.options.logger.warn({ reconciliation: name, error: errorText(error) }, 'Bunny inbox startup reconciliation failed');
                this.report((telemetry) => telemetry.failure(error));
            }
        }
        this.recovered = true;
        for (const target of this.guard(() => this.repo.openTargets(), []))
            this.wake(target);
        this.armTimer();
    }
    async close() {
        this.closed = true;
        this.stopClosing();
        if (this.timer)
            clearTimeout(this.timer.handle);
        this.timer = undefined;
        for (const handle of this.backoffTimers.values())
            clearTimeout(handle);
        this.backoffTimers.clear();
        await Promise.allSettled([...this.lanes.values()]);
        for (const seq of [...this.waiters.keys()]) {
            // A delivery already running answers its writer when it ends (settleLate).
            if (this.late.has(seq))
                continue;
            // Never taken up: its writer goes on by itself, so the Worker never hands it out (spec 3.3).
            const event = this.guard(() => this.repo.get(seq), undefined);
            if (!event || !this.settle(event, 'bypassed', { attempted: false, from: ['pending'] }, {}))
                this.rejectWaiters(seq);
        }
    }
    /**
     * A user input the previous process left open is not handed out (spec 5.6): the entry that
     * wrote it is gone with that process, so the event only ends.
     */
    abandonUserInput() {
        const open = USER_INPUT_TYPES.flatMap((type) => this.repo
            .openTargets(type)
            .flatMap((target) => this.repo.open(target).filter((event) => event.type === type)));
        for (const event of open)
            if (event.seq <= this.bootSeq)
                this.settle(event, 'abandoned', { attempted: false }, {});
    }
    eligible(event) {
        return this.recovered || event.seq > this.bootSeq;
    }
    /**
     * Takes up a target's events in its own lane; a wake during a pass runs one more pass. A pass
     * the store failed backs the target off: until its backoff timer fires nothing else wakes it,
     * so a store that keeps failing never spins the Worker.
     */
    wake(target) {
        if (this.closed || !this.started)
            return;
        this.dirty.add(target);
        if (this.lanes.has(target) || this.backoffTimers.has(target))
            return;
        const lane = (async () => {
            let failed = false;
            try {
                while (!failed && !this.closed && this.dirty.delete(target)) {
                    try {
                        await this.drain(target);
                        // An answer left unrecorded fails the pass too: the backoff records it again.
                        failed = this.unrecordedFor(target);
                    }
                    catch (error) {
                        failed = true;
                        this.options.logger.warn({ sessionId: target, error: errorText(error) }, 'Bunny inbox pass failed');
                        this.report((telemetry) => telemetry.failure(error));
                    }
                }
            }
            finally {
                this.lanes.delete(target);
                this.afterPass(target, failed);
            }
        })();
        this.lanes.set(target, lane);
    }
    /** A failed pass backs its target off; a passing one ends the backoff and wakes what came in. */
    afterPass(target, failed) {
        if (failed)
            this.backOff(target);
        else
            this.backoffMs.delete(target);
        if (!failed && !this.closed && this.dirty.has(target))
            this.wake(target);
        else
            this.armTimer();
    }
    /** The target's next pass waits 1 s, doubling after each failed pass in a row up to 30 s. */
    backOff(target) {
        if (this.closed)
            return;
        const delayMs = Math.min(MAX_BACKOFF_MS, (this.backoffMs.get(target) ?? MIN_BACKOFF_MS / 2) * 2);
        this.backoffMs.set(target, delayMs);
        const handle = setTimeout(() => {
            this.backoffTimers.delete(target);
            this.wake(target);
        }, delayMs);
        handle.unref?.();
        this.backoffTimers.set(target, handle);
    }
    /** One pass over a target: its processable events in sequence order (spec 3.2). */
    async drain(target) {
        for (const { event, outcome } of [...this.unrecorded.values()])
            if (event.targetSessionId === target)
                this.record(event, outcome);
        if (this.unrecordedFor(target))
            return;
        const nowMs = this.options.nowMs();
        this.repo.releaseClaims({
            heldHere: this.held,
            targetSessionId: target,
            expiredBeforeMs: nowMs,
            nowMs,
        });
        const pending = this.repo
            .open(target)
            .filter((event) => event.status === 'pending' &&
            !event.awaitingIdle &&
            this.eligible(event) &&
            !this.options.fault?.holds(event.type));
        const seen = new Set();
        for (const event of pending) {
            if (this.closed || this.unrecordedFor(target))
                return;
            if (seen.has(event.seq) || event.notBeforeMs > this.options.nowMs())
                continue;
            await this.take(event, pending, seen);
        }
    }
    /** Takes one due event up, with the rest of its batch when its delivery batches. */
    async take(event, pending, seen) {
        seen.add(event.seq);
        if (IDLE_SIGNALS.has(event.type)) {
            this.consumeIdle(event);
            return;
        }
        const processor = this.processors.get(event.type);
        if (!processor)
            return;
        const group = processor.batch ? batchFrom(event, pending, seen, this.options.nowMs()) : [event];
        for (const member of group)
            seen.add(member.seq);
        await this.process(event.type, processor, group);
    }
    /**
     * An idle signal: what waited for its Session is due again, and it ends done (spec 3.7). A store
     * that cannot take it up fails the pass, which backs the target off.
     */
    consumeIdle(event) {
        const nowMs = this.options.nowMs();
        const ended = this.repo.consumeIdle(event, nowMs);
        this.dirty.add(event.targetSessionId);
        if (ended)
            this.settled(ended, 'done', {}, nowMs);
    }
    async process(type, processor, events) {
        const nowMs = this.options.nowMs();
        const lease = this.options.leaseMs ?? CLAIM_LEASE_MS;
        const claimed = new Set(this.repo.claim(events.map((event) => event.seq), nowMs + lease, nowMs));
        const mine = events.filter((event) => claimed.has(event.seq));
        if (!mine.length)
            return;
        for (const event of mine)
            this.held.add(event.seq);
        const running = this.run(type, processor, mine);
        let answered;
        try {
            // A user input runs its entry for a submitter still waiting: while this process lives it
            // ends when the entry does, never by the lease, and the Session's next row waits for it
            // (spec 3.2, 5.2). Only a restart ends it unrun (5.6).
            answered = await this.deliver(running, USER_INPUT.has(type) ? undefined : lease);
        }
        finally {
            for (const event of mine)
                this.held.delete(event.seq);
        }
        if (answered === 'closed')
            return this.settleLate(type, mine, running);
        this.applyAll(type, mine, answered);
    }
    applyAll(type, events, answered) {
        const outcomes = outcomesOf(type, answered, events.length);
        for (const [index, event] of events.entries())
            this.record(event, outcomes[index] ?? { kind: 'failed', error: new Error('no outcome') });
    }
    /**
     * Records a delivery's answer. One the store refuses stays with this process: it keeps holding
     * the event, so no claim takes it up and delivers it again, a writer waiting for it hears the
     * answer now, and the target's next pass, after its backoff, records it (spec 3.3, 3.6).
     */
    record(event, outcome) {
        try {
            this.apply(event, outcome);
        }
        catch (error) {
            if (!this.unrecorded.has(event.seq))
                this.answerEarly(event, outcome);
            this.held.add(event.seq);
            this.unrecorded.set(event.seq, { event, outcome });
            this.options.logger.warn({
                seq: event.seq,
                type: event.type,
                sessionId: event.targetSessionId,
                error: errorText(error),
            }, 'Bunny inbox could not record an answer; it is recorded again');
            this.report((telemetry) => telemetry.failure(error, event));
            return;
        }
        if (this.unrecorded.delete(event.seq))
            this.held.delete(event.seq);
    }
    unrecordedFor(target) {
        for (const { event } of this.unrecorded.values())
            if (event.targetSessionId === target)
                return true;
        return false;
    }
    /**
     * A writer waiting for an event its answer ends hears that answer though the store has not
     * recorded it yet. It stays listed until the event ends, so recording the answer again decides
     * as the first time did.
     */
    answerEarly(event, outcome) {
        const settlement = this.endOf(event, outcome);
        if (!settlement)
            return;
        for (const waiter of this.waiters.get(event.seq) ?? [])
            waiter.resolve(settlement);
    }
    /** What a writer hears of an answer that ends its event; undefined when it stays open. */
    endOf(event, outcome) {
        switch (outcome.kind) {
            case 'done':
                return outcome.result === undefined
                    ? { status: 'done' }
                    : { status: 'done', result: outcome.result };
            case 'skipped':
            case 'expired':
                return { status: outcome.kind };
            case 'failed':
                return event.attempts + 1 < this.maxAttempts(event, outcome.error)
                    ? undefined
                    : { status: 'abandoned', error: outcome.error };
            default:
                return undefined;
        }
    }
    /**
     * The inbox closed while a delivery ran. Close does not wait for it, but it is not dropped:
     * what it answers still ends its events, so a writer waiting for one gets the answer of the one
     * delivery made and never delivers it again (spec 3.3, 3.5). An event it leaves open stays for
     * the next start; its writer then hears the inbox closed.
     */
    settleLate(type, events, running) {
        for (const event of events)
            this.late.add(event.seq);
        this.lateRuns += 1;
        this.settling.set(this.lateRuns, this.answerLate(this.lateRuns, type, events, running));
    }
    async answerLate(id, type, events, running) {
        try {
            this.applyAll(type, events, await running);
        }
        finally {
            for (const event of events) {
                this.late.delete(event.seq);
                this.rejectWaiters(event.seq);
            }
            this.settling.delete(id);
        }
    }
    rejectWaiters(seq) {
        const waiters = this.waiters.get(seq);
        this.waiters.delete(seq);
        for (const waiter of waiters ?? [])
            waiter.reject(new Error('Bunny inbox closed'));
    }
    /** The delivery's answer, unless its claim ran out (with a lease) or the inbox closed first. */
    async deliver(running, leaseMs) {
        let timer;
        const lapse = new Promise((resolve) => {
            if (leaseMs !== undefined)
                timer = setTimeout(() => resolve('lapsed'), Math.min(leaseMs, MAX_TIMER_MS));
        });
        try {
            return await Promise.race([running, lapse, this.closing]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    /** Runs the delivery; it never rejects, so an answer that comes too late is simply dropped. */
    async run(type, processor, events) {
        try {
            if (this.options.fault?.stalls(type))
                await new Promise(() => undefined);
            this.options.fault?.beforeDeliver(type);
            return await processor.process(events);
        }
        catch (error) {
            return { thrown: error };
        }
    }
    apply(event, outcome) {
        const nowMs = this.options.nowMs();
        switch (outcome.kind) {
            case 'done':
                this.settle(event, 'done', { attempted: true }, outcome.result === undefined ? {} : { result: outcome.result });
                return;
            case 'skipped':
            case 'expired':
                this.settle(event, outcome.kind, { attempted: true }, {});
                return;
            case 'wait':
                this.repo.release(event.seq, { awaitingIdle: true }, nowMs);
                return;
            case 'later':
                this.repo.release(event.seq, { notBeforeMs: Math.max(outcome.atMs, nowMs + MIN_LATER_MS) }, nowMs);
                return;
            case 'retarget':
                this.repo.release(event.seq, { targetSessionId: outcome.sessionId }, nowMs);
                this.wake(outcome.sessionId);
                return;
            case 'failed':
                this.failed(event, outcome.error, nowMs);
        }
    }
    /**
     * Tried again after a delay; once the tries ran out, given up and logged (spec 3.6). A user
     * input is never tried again: its entry already has its answer, or is gone (spec 5.2, 5.6). Nor
     * is a delivery a writer waits for: it runs once, as when the writer called it itself, and the
     * writer gets its error. A lapsed claim is no error of the delivery (spec 3.3): the row of a
     * delivery a writer still waits for goes back to pending without a try, and the next claim
     * takes up that same delivery and its answer.
     */
    failed(event, error, nowMs) {
        if (error instanceof BunnyInboxClaimLapsedError && this.waiters.has(event.seq)) {
            this.rewait(event, nowMs);
            return;
        }
        const attempts = event.attempts + 1;
        const message = errorText(error);
        const fields = {
            seq: event.seq,
            type: event.type,
            sessionId: event.targetSessionId,
            attempts,
            error: message,
        };
        if (attempts < this.maxAttempts(event, error)) {
            this.repo.release(event.seq, { notBeforeMs: nowMs + this.retryDelay(attempts - 1), error: message, attempted: true }, nowMs);
            this.options.logger.warn(fields, 'Bunny inbox event failed; it is tried again');
            this.report((telemetry) => telemetry.retried({ ...event, attempts }));
            return;
        }
        const ended = this.settle(event, 'abandoned', { error: message, attempted: true }, { error });
        this.options.logger.warn(fields, 'Bunny inbox gave up an event');
        this.report((telemetry) => telemetry.failure(new BunnyInboxGaveUpError(event, error), event));
        if (ended)
            this.tellGaveUp(event);
    }
    /**
     * A claim that ran out while its delivery still runs goes back to pending without spending a
     * try: the delay before its next claim is the one its tries so far have earned (spec 3.3).
     */
    rewait(event, nowMs) {
        this.repo.release(event.seq, { notBeforeMs: nowMs + this.retryDelay(event.attempts) }, nowMs);
    }
    /** The delay before the next try of an event that spent `spent` tries. */
    retryDelay(spent) {
        const delays = this.options.retry?.delaysMs ?? RETRY_DELAYS_MS;
        return delays[Math.min(spent, delays.length - 1)] ?? 1_000;
    }
    /** Tells an event's source the event was given up; what it does then never stops the Worker. */
    tellGaveUp(event) {
        const processor = this.processors.get(event.type);
        if (processor?.gaveUp)
            settleInBackground(this.gaveUp(processor.gaveUp.bind(processor), event));
    }
    async gaveUp(tell, event) {
        try {
            await tell(event);
        }
        catch (error) {
            this.options.logger.warn({
                seq: event.seq,
                type: event.type,
                sessionId: event.targetSessionId,
                error: errorText(error),
            }, 'Bunny inbox source could not take up an event it gave up');
            this.report((telemetry) => telemetry.failure(error, event));
        }
    }
    /** One try for a user input, or for a delivery a writer waits for that did not just run out. */
    maxAttempts(event, error) {
        const once = USER_INPUT.has(event.type) ||
            (this.waiters.has(event.seq) && !(error instanceof BunnyInboxClaimLapsedError));
        return once ? 1 : (this.options.retry?.maxAttempts ?? MAX_ATTEMPTS);
    }
    /** Ends an event once; false when it had left the states `from` names already. */
    settle(event, status, patch, settlement) {
        const nowMs = this.options.nowMs();
        const ended = this.repo.finish(event.seq, status, patch, nowMs);
        if (!ended)
            return false;
        this.settled(ended, status, settlement, nowMs);
        return true;
    }
    /** What follows an event ending: its telemetry, and the writers waiting for it hear. */
    settled(ended, status, settlement, nowMs) {
        this.report((telemetry) => telemetry.settled(ended, { waitedMs: Math.max(0, nowMs - ended.createdAtMs) }));
        const waiters = this.waiters.get(ended.seq);
        this.waiters.delete(ended.seq);
        for (const waiter of waiters ?? [])
            waiter.resolve({
                status,
                ...(settlement.result === undefined ? {} : { result: settlement.result }),
                ...(settlement.error === undefined ? {} : { error: settlement.error }),
            });
    }
    /**
     * One timer, for the earliest pending event that waits for a time still to come (not for its
     * target to go idle). An event already due wakes its target at once, unless that target's lane
     * runs: the lane reads its table again when it ends, so a lane busy with a long delivery is
     * never woken over and over (spec 3.1).
     */
    armTimer() {
        if (this.closed || !this.started)
            return;
        const types = [...this.processors.keys(), ...OWN_TYPES].filter((type) => !this.options.fault?.holds(type));
        const read = this.guard(() => this.readDue(types), undefined);
        if (!read)
            return;
        for (const target of read.due)
            if (!this.lanes.has(target))
                this.wake(target);
        this.setTimer(read.next);
    }
    /** The one timer, at `next`, or none. */
    setTimer(next) {
        if (!next) {
            if (this.timer)
                clearTimeout(this.timer.handle);
            this.timer = undefined;
            return;
        }
        if (this.timer && this.timer.atMs <= next.atMs)
            return;
        if (this.timer)
            clearTimeout(this.timer.handle);
        const { atMs, targets } = next;
        const handle = setTimeout(() => {
            this.timer = undefined;
            for (const target of targets)
                this.wake(target);
            this.armTimer();
        }, Math.min(MAX_TIMER_MS, Math.max(0, atMs - this.options.nowMs())));
        handle.unref?.();
        this.timer = { handle, atMs };
    }
    /** The targets due now, and the next time an event comes due. */
    readDue(types) {
        const fromSeq = this.recovered ? 0 : this.bootSeq;
        const nowMs = this.options.nowMs();
        return {
            due: this.repo.dueTargets(fromSeq, types, nowMs),
            next: this.repo.nextDue(fromSeq, types, nowMs),
        };
    }
    /** Runs a store step whose failure is counted and must not stop the Worker. */
    guard(run, fallback) {
        try {
            return run();
        }
        catch (error) {
            this.report((telemetry) => telemetry.failure(error));
            return fallback;
        }
    }
    report(run) {
        const telemetry = this.options.telemetry;
        if (!telemetry)
            return;
        try {
            run(telemetry);
        }
        catch {
            // Telemetry never changes what the inbox does.
        }
    }
}
/**
 * A batch in the target's own order (spec 3.2): `event` and the events of its type that follow
 * it without a processable event of another type in between. Only what is due goes: an event not
 * due yet waits for its own time and, like one waiting for idle, holds nothing back; a due event
 * of another type ends the batch, so it is never passed over.
 */
function batchFrom(event, pending, seen, nowMs) {
    const group = [event];
    for (const other of pending) {
        if (other.seq <= event.seq || seen.has(other.seq) || other.notBeforeMs > nowMs)
            continue;
        if (other.type !== event.type)
            break;
        group.push(other);
    }
    return group;
}
/** One outcome per event: a throw, a lapsed claim or a wrong count fails them all. */
function outcomesOf(type, answered, count) {
    let error;
    if (answered === 'lapsed')
        error = new BunnyInboxClaimLapsedError(type);
    else if ('thrown' in answered)
        error = answered.thrown;
    else if (answered.length === count)
        return answered;
    else
        error = new Error(`Bunny inbox delivery for ${type} answered ${answered.length} of ${count}`);
    return Array.from({ length: count }, () => ({ kind: 'failed', error }));
}
/** A claim that ran out while its delivery still ran; the delivery itself did not fail. */
class BunnyInboxClaimLapsedError extends Error {
    name = 'BunnyInboxClaimLapsedError';
    constructor(type) {
        super(`Bunny inbox claim on ${type} ran out before its delivery returned`);
    }
}
function terminal(status) {
    return status === 'pending' || status === 'claimed' ? undefined : status;
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=inbox.service.js.map