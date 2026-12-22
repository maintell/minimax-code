/**
 * A task report as it travels through Bunny's inbox (event-driven spec 2.12, 3.5): the round a
 * report stands for, its `turn_ended` event payload, and the checks that decide whether it still
 * reports. Pure data and functions; the report service and the batch delivery share them.
 */
import { stoppedByRestart, } from '../../session-system/index.js';
import { classifyFinishStepError } from '@mavis/shared/llm-error-classifier';
import { deliveredArtifacts, } from '../contracts.js';
import { checkedByBunny } from '../state/origin-routing.js';
export function sameAssignment(current, expected) {
    return (current !== undefined &&
        current.assignedAt === expected.assignedAt &&
        current.assignerSessionId === expected.assignerSessionId);
}
/** A report's inbox event: pointers to its round and the facts its delivery checks again. */
export function reportPayload(pending, signal, holdUntilMs) {
    return {
        turnId: pending.turnId,
        state: pending.item.state,
        key: pending.key,
        initiator: pending.item.initiator,
        checked: checkedByBunny(pending),
        ...(pending.assignment.assignedAt === undefined
            ? {}
            : { assignedAt: pending.assignment.assignedAt }),
        assignerSessionId: pending.assignment.assignerSessionId,
        ...(signal.detail ? { detail: signal.detail } : {}),
        ...(signal.interrupted ? { interrupted: true } : {}),
        ...(holdUntilMs === undefined ? {} : { holdUntilMs }),
    };
}
/**
 * The round a reply review is for. One round's reply is one text, however its report is reached:
 * the capture beside the chain and a leftover event's own deferral share one gateway review.
 */
export function roundKey(sessionId, turnId) {
    return `${sessionId}:${turnId ?? ''}`;
}
export function isReportedRoundState(state) {
    return state === 'completed' || state === 'failed' || state === 'stopped';
}
/** A report event's payload, or undefined for one this version cannot read. */
function nonEmptyString(value) {
    return typeof value === 'string' && value ? value : undefined;
}
export function readReportPayload(payload) {
    const core = readReportCore(payload);
    if (!core)
        return undefined;
    const detail = nonEmptyString(payload['detail']);
    const deliveredToSessionId = nonEmptyString(payload['deliveredToSessionId']);
    const deliveredToTurnId = nonEmptyString(payload['deliveredToTurnId']);
    return {
        ...core,
        checked: payload['checked'] === true,
        ...(typeof payload['assignedAt'] === 'number' ? { assignedAt: payload['assignedAt'] } : {}),
        ...(detail ? { detail } : {}),
        ...(payload['interrupted'] === true ? { interrupted: true } : {}),
        ...(deliveredToSessionId ? { deliveredToSessionId } : {}),
        ...(deliveredToTurnId ? { deliveredToTurnId } : {}),
        ...(payload['deliveryInterrupted'] === true ? { deliveryInterrupted: true } : {}),
    };
}
/** The fields every report event has, or undefined when one is missing or unknown. */
function readReportCore(payload) {
    const { turnId, state, key, initiator, assignerSessionId } = payload;
    const known = typeof turnId === 'string' &&
        isReportedRoundState(state) &&
        typeof key === 'string' &&
        (initiator === 'user' || initiator === 'assigner') &&
        typeof assignerSessionId === 'string';
    if (!known)
        return undefined;
    return { turnId, state, key, initiator, assignerSessionId };
}
/** A Turn's end: finished, failed or aborted. */
export function isTerminalEvent(event) {
    return (event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort');
}
/** Each task's newest event; the older ones of a task, and events of no task, are stale. */
export function newestPerTask(events) {
    const newest = new Map();
    const stale = [];
    for (const event of events) {
        const sessionId = event.taskSessionId;
        if (!sessionId) {
            stale.push(event);
            continue;
        }
        const older = newest.get(sessionId);
        if (older)
            stale.push(older);
        newest.set(sessionId, event);
    }
    return { newest, stale };
}
/** Until when a report event holds its batch back; 0 for none. */
export function holdOf(payload) {
    const hold = payload['holdUntilMs'];
    return typeof hold === 'number' && Number.isFinite(hold) ? hold : 0;
}
/**
 * A completion is news on every turn. A failure is news once: the same error repeated by later
 * turns of the same assignment would only make the assigner say "nothing new". A new follow-up
 * (new assignedAt) makes the same error news again. A round the restart cut off is news once for
 * its Turn: another restart does not report it again, a later interrupted round does.
 */
export function reportKey(assignment, signal) {
    const assignedAt = assignment?.assignedAt;
    if (signal.state !== 'failed' || signal.interrupted || assignedAt === undefined)
        return signal.key;
    const error = (signal.detail ?? '').split(/\r?\n/)[0].trim().slice(0, 200);
    return `${signal.sessionId}:${assignedAt}:failed:${error}`;
}
function allowsReportAfterCompletion(completion, gate) {
    if (!completion)
        return true;
    if (gate.initiator === 'user' && completion.reason === 'user_round')
        return true;
    return (gate.alreadyPending === true &&
        gate.state === 'completed' &&
        completion.state === 'completed' &&
        completion.reason === 'user_marked');
}
/** An open task reports; so does the user's round that just closed it. */
export function canReport(task, gate) {
    return !!task && roundEnded(task.session, gate.state) && recordReports(task, gate);
}
/** What the task record says: a task that reports back, not archived, with this round unreported. */
export function recordReports(task, gate) {
    const assignment = task.assignment;
    const alreadyReported = !gate.deliveryInterrupted &&
        (assignment.lastReportedKey === gate.key || gate.reported.has(gate.key));
    return (!task.session.archived &&
        assignment.reportBack === true &&
        allowsReportAfterCompletion(assignment.completion, gate) &&
        !alreadyReported);
}
/**
 * Whether the task's last round ended and reports. A completed or failed round ended by itself,
 * or by the app's restart when nobody stopped it. A stopped round ended the moment its abort
 * event arrived, so a state read that still sees the admitted Turn does not hold its report
 * back; the app's own restart is the one stop that stays out, since `recoverRound` reports that
 * round as a failed one at startup.
 */
export function roundEnded(session, state) {
    if (state === 'stopped')
        return !stoppedByRestart(session);
    if (session.status === 'started')
        return false;
    if (session.status === 'aborted' || session.status === 'interrupted')
        return stoppedByRestart(session);
    return true;
}
/**
 * The round a report carries in the task's own history. A stopped round has none: `recordRound`
 * already wrote it as `aborted`, so recording it again here would double the entry.
 */
export function reportRound(pending) {
    const state = pending.item.state;
    if (!pending.turnId || (state !== 'completed' && state !== 'failed'))
        return {};
    return { round: { turnId: pending.turnId, state } };
}
export function reportSignal(event) {
    switch (event.type) {
        case 'session.finish':
            return terminalSignal(event.payload, 'completed');
        case 'session.error':
            return terminalSignal(event.payload, 'failed');
        // A stopped round reports too: without this the assigner never learns the task
        // stopped and its card waits for a conclusion that never comes.
        case 'session.abort':
            return terminalSignal(event.payload, 'stopped');
        default:
            return undefined;
    }
}
function terminalSignal(payload, state) {
    return {
        sessionId: payload.sessionId,
        turnId: payload.turnId,
        state,
        key: `${payload.sessionId}:${payload.turnId}:${state}`,
        ...(payload.error ? { detail: payload.error } : {}),
    };
}
/**
 * A v2 skip: the question stays pending and answerable but has `dismissedAt`
 * set, so it no longer holds the task. Later state events of the same question
 * (answered, injected) also carry `dismissedAt`; only a pending one is the skip.
 */
export function isSkipEvent(event) {
    return (event.type === 'questionnaire.state' &&
        event.payload.state.status === 'pending' &&
        event.payload.state.dismissedAt !== undefined);
}
export const REVIEW_RESULT = {
    'session.finish': 'passed',
    'session.error': 'failed',
    'session.abort': 'stopped',
};
/** The terminal event a review held past its Turn would have seen, by how that Turn ended. */
export const HELD_REVIEW_END = {
    completed: 'session.finish',
    failed: 'session.error',
    stopped: 'session.abort',
};
export const ROUND_STATE = {
    'session.finish': 'completed',
    'session.error': 'failed',
    'session.abort': 'aborted',
};
/**
 * Why a failed round failed, kept in its history only as a closed enum: `network` when the
 * error reads as a lost connection, nothing otherwise. The error text itself is not stored.
 */
export function roundErrorKind(event) {
    if (event.type !== 'session.error')
        return undefined;
    const { error, errorCode } = event.payload;
    const reason = classifyFinishStepError({
        ...(typeof error === 'string' ? { errorMessage: error } : {}),
        ...(typeof errorCode === 'number' ? { statusCode: errorCode } : {}),
    });
    return reason === 'network' ? 'network' : undefined;
}
export async function isUserStartedRound(options, signal) {
    if (!signal.turnId)
        return false;
    try {
        return (await options.facts.startedByUser?.(signal.sessionId, signal.turnId)) === true;
    }
    catch (error) {
        options.logger.warn({ error: error instanceof Error ? error.message : String(error), ...signal }, 'Assignment round source unreadable; reporting it as the assigner round');
        return false;
    }
}
export async function closeCompletedUserRound(options, pending) {
    const { assignment, item } = pending;
    if (item.initiator !== 'user' || item.state !== 'completed' || assignment.completion)
        return pending;
    const closed = await options.tasks.close(item.sessionId, {
        state: 'completed',
        by: 'user',
        at: options.nowMs(),
        reason: 'user_round',
        summary: pending.summary,
        ...(await deliveredArtifacts(options.assets, item.sessionId)),
    });
    return closed ? { ...pending, assignment: closed } : pending;
}
//# sourceMappingURL=report-events.js.map