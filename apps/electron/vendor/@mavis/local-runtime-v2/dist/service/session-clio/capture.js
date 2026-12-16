import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { applySessionClioEvent, classifySessionClioSource, createSessionClioState, EvalQueryTrigger, EvalTurnStatus, isSessionClioSealed, SessionClioContradictionError, } from '@mavis/shared/session-clio';
import { SESSION_CLIO_OUTBOX_RETIRED_AT_MS, } from './contracts.js';
import { deriveBunnyBatchMetadata, isBunnySpaceSessionId, parseBunnySpaceSessionId, } from './bunny/space-id.js';
const DUE_SCAN_LIMIT = 64;
const OUTBOX_CLAIM_LIMIT = 64;
const OUTBOX_BATCH_STEPS = 16;
/** Matches the existing eval report body ceiling for the shared gateway route. */
const OUTBOX_BATCH_BYTES = 6 << 20;
/** Shrunk byte ceiling once any record in the batch already failed an upload attempt. */
const RETRY_OUTBOX_BATCH_BYTES = 128 * 1024;
/** Bounds one single-flight outbox flush round so a slow Session never monopolizes the lane. */
const MAX_FLUSH_ROUND_DURATION_MS = 120_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
/**
 * Attempts one record gets against a server that refuses it before it is discarded.
 *
 * Only a refusal spends budget: the server read these bytes and answered that it will
 * not take them, so keeping the record would hold a flush round and everything behind it
 * forever. Three attempts leave room for a gateway that misjudged one request without
 * turning one bad record into a retry drone.
 */
const DELIVERY_ATTEMPT_LIMIT = 3;
/**
 * Drives the shared Session Clio lifecycle engine from the real desktop runtime
 * paths.
 *
 * Every method is total: a capture failure is reported and dropped rather than
 * propagated, because capture must never change a Turn's outcome. What it must
 * not do is lose a record silently — a state advance and its steps are committed
 * together, and uploads are retried from the durable outbox.
 */
export function createSessionClioCapture(options) {
    const lane = new KeyedOperationLane();
    let flushing;
    // Every flush path funnels through this one single-flight promise. The tick
    // used to call the flush routine directly on its own lane, so a timer flush
    // and an explicit flush could claim the same rows concurrently: both would
    // send, both would defer, and one real failure burned two attempts of the
    // per-record delivery budget.
    const flushShared = () => {
        flushing ??= flushPendingOutbox();
        return flushing;
    };
    const capture = {
        admitQuery: (input) => run(input.sessionId, () => admitQuery(options, lane, input)),
        bindTurn: (input) => run(input.sessionId, () => bindTurn(options, lane, input)),
        finalizeTurn: (input) => run(input.sessionId, () => finalizeTurn(options, lane, input)),
        tick: async () => {
            await run('tick', () => tick(options, lane));
            // Capture and upload are decoupled: a durable record must never wait for a Turn to
            // finish. The removed gate skipped the whole flush whenever any Turn was active,
            // and Bunny's main conversation always is — so its records were never uploaded and
            // nothing said why. Which records may ship is now decided per Session in the store.
            await flushShared();
        },
        flushOutbox: flushShared,
    };
    return capture;
    async function flushPendingOutbox() {
        try {
            await run('outbox', () => flushOutbox(options));
        }
        finally {
            flushing = undefined;
        }
    }
    async function run(sessionId, operation) {
        if (!options.enabled())
            return;
        try {
            await operation();
        }
        catch (error) {
            report(options, sessionId, error);
        }
    }
}
/**
 * Admits a genuine Query at its real submission, and — when the same moment is
 * also its consumption — binds it to the consuming turn in the same transaction.
 *
 * A queued Query must be admitted here at enqueue, never at dispatch: a query
 * that is enqueued and then expires, is cancelled, or dies with a failed batch
 * never dispatches, and nothing later in the Session would ever reveal it. Such
 * a Query is materialized at the seal as an Unfinished turn, which is the honest
 * "the user asked and the system never answered" record.
 */
async function admitQuery(options, lane, input) {
    const identity = options.identity.current();
    if (!identity)
        return;
    const kind = classifySessionClioSource(input.source);
    if (kind === 'internal')
        return;
    // A manual Query is what the user actually authored; an automatic one is the
    // preset instruction exactly as configured. Neither is the assembled prompt.
    const text = kind === 'manual' ? input.genuineUserQueryText : input.originalInstructionText;
    if (text.length === 0)
        return;
    await lane.run(laneKey(identity, input.sessionId), async () => {
        const opened = await openState(options, identity, input);
        if (!opened)
            return;
        const now = options.nowMs();
        // A producer retry is the same admission, not fresh user activity. Preserve
        // its original clock; the reducer still rejects changed text or provenance.
        const occurredAtMs = opened.state.queries.find((query) => query.query_id === input.queryId)?.occurred_at_ms ??
            input.occurredAtMs;
        const emitted = advance(opened.state, [
            {
                kind: 'query',
                query_id: input.queryId,
                text,
                occurred_at_ms: occurredAtMs,
                trigger: kind === 'manual' ? EvalQueryTrigger.Manual : EvalQueryTrigger.Automatic,
            },
            ...(input.turnId
                ? [
                    {
                        kind: 'turn',
                        turn_id: input.turnId,
                        query_ids: [input.queryId],
                        occurred_at_ms: occurredAtMs,
                    },
                ]
                : []),
            // The reducer checks the Query's actual submission against the cutoff
            // first. Processing latency must not erase timely activity; the final
            // tick still seals expired automatic inputs and retries without extending
            // their original clock.
            { kind: 'tick', now_ms: now },
        ]);
        options.store.commit({
            identity,
            sessionId: input.sessionId,
            trajectoryId: emitted.state.scope.trajectory_id,
            captureOrigin: options.captureOrigin,
            ...emitted,
            nowMs: now,
        });
    });
}
/**
 * Binds already-admitted Queries to the turn that actually consumed them, in
 * consumption order. Repeated calls for one turn append; they never mint a
 * second turn record.
 *
 * Query ids the capture never admitted are skipped rather than invented — a
 * queue item enqueued before this Session was enrolled has no admitted Query,
 * and fabricating one would break the `query_index` 1 attestation.
 */
async function bindTurn(options, lane, input) {
    const identity = options.identity.current();
    if (!identity)
        return;
    await lane.run(laneKey(identity, input.sessionId), () => {
        const row = options.store.read(identity.identityKey, input.sessionId);
        if (!row || row.eligibility !== 'enrolled' || !row.state)
            return Promise.resolve();
        if (isSessionClioSealed(row.state))
            return Promise.resolve();
        const admitted = new Set(row.state.queries.map((query) => query.query_id));
        const queryIds = input.queryIds.filter((queryId) => admitted.has(queryId));
        if (queryIds.length === 0)
            return Promise.resolve();
        const now = options.nowMs();
        const emitted = advance(row.state, [
            { kind: 'tick', now_ms: now },
            { kind: 'turn', turn_id: input.turnId, query_ids: queryIds, occurred_at_ms: now },
        ]);
        options.store.commit({
            identity,
            sessionId: input.sessionId,
            trajectoryId: emitted.state.scope.trajectory_id,
            captureOrigin: options.captureOrigin,
            ...emitted,
            nowMs: now,
        });
        return Promise.resolve();
    });
}
async function finalizeTurn(options, lane, input) {
    const identity = options.identity.current();
    if (!identity)
        return;
    await lane.run(laneKey(identity, input.sessionId), async () => {
        const row = options.store.read(identity.identityKey, input.sessionId);
        if (!row || row.eligibility !== 'enrolled' || !row.state)
            return;
        if (isSessionClioSealed(row.state))
            return;
        if (!row.state.turns.some((turn) => turn.turn_id === input.turnId))
            return;
        const answer = await options.finalAnswer.read(input);
        const hasVisibleResponse = answer.text.trim().length > 0;
        const effectiveStatus = input.status === EvalTurnStatus.Completed && !hasVisibleResponse
            ? EvalTurnStatus.Unfinished
            : input.status;
        const now = options.nowMs();
        const emitted = advance(row.state, [
            { kind: 'tick', now_ms: now },
            {
                kind: 'terminal',
                turn_id: input.turnId,
                turn_status: effectiveStatus,
                ...(hasVisibleResponse ? { final_response: answer.text } : {}),
                ...(answer.messageIds.length > 0 ? { final_message_ids: [...answer.messageIds] } : {}),
                occurred_at_ms: now,
            },
        ]);
        options.store.commit({
            identity,
            sessionId: input.sessionId,
            trajectoryId: emitted.state.scope.trajectory_id,
            captureOrigin: options.captureOrigin,
            ...emitted,
            nowMs: now,
        });
    });
}
async function tick(options, lane) {
    const due = options.store.listDue(options.nowMs(), DUE_SCAN_LIMIT, { filter: 'standard' });
    for (const candidate of due) {
        if (isBunnySpaceSessionId(candidate.sessionId))
            continue;
        await lane.run(laneKey({ identityKey: candidate.identityKey }, candidate.sessionId), () => {
            const row = options.store.read(candidate.identityKey, candidate.sessionId);
            if (!row || row.eligibility !== 'enrolled' || !row.state)
                return Promise.resolve();
            if (isSessionClioSealed(row.state))
                return Promise.resolve();
            const now = options.nowMs();
            const emitted = advance(row.state, [{ kind: 'tick', now_ms: now }]);
            if (emitted.steps.length === 0)
                return Promise.resolve();
            options.store.commit({
                // A Session seals under the identity that captured it, never the live one.
                identity: { identityKey: candidate.identityKey, userId: 0, bizId: candidate.bizId },
                sessionId: candidate.sessionId,
                trajectoryId: emitted.state.scope.trajectory_id,
                captureOrigin: options.captureOrigin,
                ...emitted,
                nowMs: now,
            });
            return Promise.resolve();
        });
    }
    // No flush here: the capture facade chains the shared single-flight flush
    // after every tick, so timer-driven and explicit flushes never claim the
    // same rows twice.
}
async function flushOutbox(options) {
    const identity = options.identity.current();
    if (!identity) {
        diagnose(options, { event: 'flush_skipped', reason: 'no-identity' });
        return;
    }
    if (!options.transport.ready()) {
        diagnose(options, {
            event: 'flush_skipped',
            reason: 'transport-not-ready',
            detail: { identityKey: identity.identityKey },
        });
        return;
    }
    const claimed = options.store.claimReady({
        identityKey: identity.identityKey,
        nowMs: options.nowMs(),
        limit: OUTBOX_CLAIM_LIMIT,
    });
    // Nothing claimable is the normal steady state — unsealed Bunny spaces are parked by
    // design and their waits are reported by the coordinator — so it is not logged here.
    if (claimed.length === 0)
        return;
    await deliverClaimedBatches(options, identity.identityKey, claimed);
}
/**
 * Uploads the claimed batches of one flush round, in claim order.
 *
 * A Session whose batch just failed must not have its later batches sent in the same round:
 * records travel in seq order, and delivering past a failure would create exactly the hole
 * the claim gate exists to prevent.
 */
async function deliverClaimedBatches(options, identityKey, claimed) {
    const round = {
        startedAtMs: options.nowMs(),
        attempted: false,
        sentBatches: 0,
        failedSessionId: undefined,
    };
    for (const batch of batchBySession(claimed)) {
        const first = batch[0];
        if (!first || first.sessionId === round.failedSessionId)
            continue;
        if (round.attempted && options.nowMs() - round.startedAtMs >= MAX_FLUSH_ROUND_DURATION_MS) {
            diagnose(options, {
                event: 'flush_stopped',
                reason: 'round-budget-exhausted',
                detail: { ...roundDetail(claimed, round), roundMs: options.nowMs() - round.startedAtMs },
            });
            return;
        }
        round.attempted = true;
        const stepOutcome = await deliverClaimedBatch(options, identityKey, first, batch);
        if (stepOutcome === 'stop')
            return;
        if (stepOutcome === 'session_failed')
            round.failedSessionId = first.sessionId;
        else
            round.sentBatches += 1;
    }
    diagnose(options, { event: 'flush_round', detail: roundDetail(claimed, round) });
}
function roundDetail(claimed, round) {
    return {
        claimedRecords: claimed.length,
        sentBatches: round.sentBatches,
        ...(round.failedSessionId ? { failedSessionId: round.failedSessionId } : {}),
    };
}
async function deliverClaimedBatch(options, identityKey, first, batch) {
    // Re-check before every request: signing in as someone else mid-flush must
    // not ship one identity's records under another's credentials.
    if (options.identity.current()?.identityKey !== identityKey) {
        diagnose(options, {
            event: 'flush_stopped',
            reason: 'identity-changed',
            sessionId: first.sessionId,
            detail: { identityKey, records: batch.length },
        });
        return 'stop';
    }
    const seqs = batch.map((record) => record.seq);
    const result = await sendOutboxBatch(options, first, batch);
    if (result.status === 'skipped') {
        diagnose(options, {
            event: 'flush_send_skipped',
            sessionId: first.sessionId,
            reason: result.reason,
            detail: batchDetail(batch),
        });
        return 'stop';
    }
    if (result.status === 'sent') {
        options.store.deleteSent({ identityKey, sessionId: first.sessionId, seqs });
        return 'ok';
    }
    diagnose(options, {
        event: 'flush_send_failed',
        sessionId: first.sessionId,
        reason: result.reason,
        detail: {
            ...batchDetail(batch),
            retryable: result.retryable,
            serverRejected: result.serverRejected,
            ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
            ...(result.responseBody ? { responseBody: result.responseBody } : {}),
        },
    });
    settleFailedBatch(options, { identityKey, batch, result });
    return result.retryable ? 'session_failed' : 'stop';
}
/** Counts that make one upload decision reproducible from a log line. */
function batchDetail(batch) {
    return {
        records: batch.length,
        firstSeq: batch[0]?.seq,
        lastSeq: batch.at(-1)?.seq,
        attempts: batch.reduce((max, record) => Math.max(max, record.attempts), 0),
    };
}
/**
 * Settles a failed batch: defers what may still be delivered, discards what the server refused.
 *
 * A record the server refused in `DELIVERY_ATTEMPT_LIMIT` attempts is deleted from
 * the outbox. Parking it instead — retired on an unreachable timestamp — left it inside the
 * claim gate, and the gate refuses to claim a record while an earlier record of the same
 * Session is still waiting: one undeliverable record then blocked its Session's healthy
 * records forever, and nothing in the queue said why. The records behind a poisoned one are
 * worth more than the poisoned one.
 *
 * Only a refusal spends budget. A transport error, a timeout, a rate limit, an auth failure
 * or a server-side error says nothing about these bytes, so such a failure defers the record
 * however many attempts it already burned: an offline hour must not delete a queue.
 *
 * The budget is spent per record, not per batch: a claim round can put a fresh record in the
 * same batch as one that already burned two attempts, and discarding the newcomer on its
 * batch-mate's history would drop a record that never got a delivery attempt of its own.
 */
function settleFailedBatch(options, input) {
    const { identityKey, batch, result } = input;
    const first = batch[0];
    if (!first)
        return;
    const retired = [];
    const deferred = [];
    let deferredAttempts = 0;
    for (const record of batch) {
        if (result.serverRejected && record.attempts + 1 >= DELIVERY_ATTEMPT_LIMIT) {
            retired.push(record);
            continue;
        }
        deferred.push(record.seq);
        deferredAttempts = Math.max(deferredAttempts, record.attempts);
    }
    if (deferred.length > 0) {
        options.store.deferSent({
            identityKey,
            sessionId: first.sessionId,
            seqs: deferred,
            // The longest history in the group sets the pace, so a retry storm
            // cannot be reset by a young batch-mate.
            nextAttemptAtMs: options.nowMs() + backoffMs(deferredAttempts),
            reason: result.reason,
        });
    }
    if (retired.length > 0) {
        options.store.deferSent({
            identityKey,
            sessionId: first.sessionId,
            seqs: retired.map((record) => record.seq),
            nextAttemptAtMs: SESSION_CLIO_OUTBOX_RETIRED_AT_MS,
            reason: result.reason,
        });
        // Retain the row in the outbox (never delete) while parking it on the retired sentinel
        // so the per-session sequence gate ignores it and later records keep shipping.
        for (const record of retired) {
            diagnose(options, {
                event: 'outbox_record_retired',
                sessionId: first.sessionId,
                reason: result.reason,
                detail: {
                    seq: record.seq,
                    stepType: record.stepType,
                    attempts: record.attempts + 1,
                    ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
                    ...(result.responseBody ? { responseBody: result.responseBody } : {}),
                },
            });
        }
    }
    report(options, first.sessionId, new Error(`clio upload failed: ${result.reason}`));
}
/**
 * Reads or creates state for a Session.
 *
 * A Session that already had history when capture first saw it is durably
 * excluded and never reconsidered: `query_index` 1 is the source's attestation
 * that nothing earlier was missed, so opting in mid-history would be a lie.
 *
 * A Session another identity has already decided about is excluded for the same
 * reason. Signing in as someone else does not make an existing conversation a
 * new one, and the runtime tables alone cannot see that it was already captured.
 */
async function openState(options, identity, input) {
    const existing = options.store.read(identity.identityKey, input.sessionId);
    if (existing) {
        if (existing.eligibility !== 'enrolled' || !existing.state)
            return undefined;
        return isSessionClioSealed(existing.state) ? undefined : { state: existing.state };
    }
    const trajectoryId = options.trajectoryId(input.sessionId);
    if (options.store.hasForeignIdentity(identity.identityKey, input.sessionId) ||
        (await options.eligibility.hasHistoryBefore(input))) {
        options.store.exclude({
            identity,
            sessionId: input.sessionId,
            trajectoryId,
            captureOrigin: options.captureOrigin,
            nowMs: options.nowMs(),
        });
        return undefined;
    }
    return {
        state: createSessionClioState({
            user_id: identity.userId,
            biz_id: identity.bizId,
            capture_origin: options.captureOrigin,
            trajectory_id: trajectoryId,
        }),
    };
}
/**
 * Folds events through the pure engine. A contradiction propagates: it means the
 * caller bound something the source cannot honestly attest, and committing a
 * partial fold would corrupt the record set.
 */
function advance(initial, events) {
    let state = initial;
    const steps = [];
    for (const event of events) {
        const applied = applySessionClioEvent(state, event);
        state = applied.state;
        steps.push(...applied.steps);
    }
    return { state, steps };
}
/**
 * Groups claimed records into per-Session, sequence-ordered upload batches.
 *
 * A batch is bounded by both step count and serialized bytes so one large QA
 * turn cannot push a request past what the gateway route accepts. A single
 * record always gets its own batch rather than being dropped.
 */
function batchBySession(records) {
    const batches = [];
    let current = [];
    let currentBytes = 0;
    for (const record of records) {
        const head = current[0];
        const bytes = Buffer.byteLength(record.payloadJson, 'utf8');
        const byteLimit = head && (head.attempts > 0 || record.attempts > 0)
            ? RETRY_OUTBOX_BATCH_BYTES
            : OUTBOX_BATCH_BYTES;
        if (head &&
            (head.sessionId !== record.sessionId ||
                current.length >= OUTBOX_BATCH_STEPS ||
                currentBytes + bytes > byteLimit)) {
            batches.push(current);
            current = [];
            currentBytes = 0;
        }
        current.push(record);
        currentBytes += bytes;
    }
    if (current.length > 0)
        batches.push(current);
    return batches;
}
function backoffMs(attempts) {
    return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts, 8));
}
function sendOutboxBatch(options, first, batch) {
    const sessionMetadata = deriveBunnyBatchMetadata(first.sessionId, batch);
    return options.transport.send({
        trajectoryId: first.trajectoryId,
        captureOrigin: first.captureOrigin,
        sessionId: first.sessionId,
        records: batch,
        ...(sessionMetadata ? { sessionMetadata } : {}),
    });
}
function laneKey(identity, sessionId) {
    return `${identity.identityKey}\u0000${sessionId}`;
}
/**
 * Reports a non-failure decision. A Bunny space epoch id also yields its space id, so a
 * log line names the 事项 without the reader having to parse the session id.
 */
function diagnose(options, input) {
    try {
        const parsed = input.sessionId ? parseBunnySpaceSessionId(input.sessionId) : undefined;
        options.diagnose?.(parsed ? { ...input, spaceId: input.spaceId ?? parsed.spaceId } : input);
    }
    catch {
        // Diagnostics must never become the failure they are reporting.
    }
}
function report(options, sessionId, error) {
    const prefix = error instanceof SessionClioContradictionError
        ? `session_clio_contradiction:${error.code}`
        : 'session_clio_capture_failed';
    try {
        const detail = error instanceof Error ? error.message : String(error);
        options.reportFailure?.(sessionId, `${prefix}:${detail}`);
    }
    catch {
        // Diagnostics must never become the failure they are reporting.
    }
}
//# sourceMappingURL=capture.js.map