import { isAssignedByBunny, originChannelColumn, stoppedByRestart, } from '../../session-system/index.js';
import { isVerdictGated } from '../verdict/verdict-gate.js';
/** Bunny checks its own rounds of its own tasks; the user's round is not Bunny's to check. */
export function checkedByBunny(pending) {
    return (!pending.assignment.completion &&
        isAssignedByBunny(pending.assignment) &&
        pending.item.initiator === 'assigner');
}
/**
 * The reports that share the first report's chat, in batch order; one Turn answers one
 * chat. Reports from other chats wait in the batch and go out once this Turn has ended.
 */
export function sameOrigin(items) {
    const first = items[0];
    if (!first)
        return [];
    const key = originKey(first);
    return items.filter((pending) => originKey(pending) === key);
}
/**
 * The `assignmentReport` origin of a report Turn. A report from an IM chat names the chat,
 * so the channel reply observer answers there, and is marked when a failure of this Turn
 * would be retried: the chat hears only the last one.
 *
 * Each item carries the task's goal as Bunny wrote it. The report text no longer repeats it,
 * so the conversation search index reads it here; the model never sees the origin.
 */
export function assignmentReportOrigin(items, maxReviewRetries) {
    const channel = items[0]?.assignment.originChannel;
    const retried = (pending) => reviewRetriedOnFailure(pending, maxReviewRetries);
    return {
        assignmentReport: {
            items: items.map(({ item, assignment, key }) => ({
                ...item,
                goal: assignment.goal ?? '',
                reportKey: key,
            })),
            ...(channel ? { channel: { ...channel } } : {}),
            ...(channel && items.some(retried) ? { retriedOnFailure: true } : {}),
        },
    };
}
/**
 * Whether a failed review of this report would deliver it again: the same test
 * `acknowledge` (a review is recorded) and `reviewRetry` (retries are left) apply.
 */
function reviewRetriedOnFailure(pending, maxReviewRetries) {
    if (!checkedByBunny(pending) || isVerdictGated(pending.assignment))
        return false;
    if (pending.item.state !== 'completed')
        return false;
    const retries = pending.assignment.reviewRetries;
    const spent = retries?.reportKey === pending.key ? retries.count : 0;
    return spent < maxReviewRetries;
}
/** Where a report answers: its task's IM chat, or '' for the desktop. */
function originKey(pending) {
    const channel = pending.assignment.originChannel;
    return channel
        ? JSON.stringify([channel.platform, channel.clientName, channel.chatId, channel.threadId ?? ''])
        : '';
}
/** An IM send moves replies to its chat; a desktop send keeps where the task answers. */
export function followUpOrigin(sent, current) {
    const channel = sent ?? current?.originChannel;
    return channel ? { originChannel: originChannelColumn(channel) } : {};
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
export function sameAssignment(current, expected) {
    return (current?.assignedAt === expected.assignedAt &&
        current.assignerSessionId === expected.assignerSessionId);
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
    const error = ((signal.detail ?? '').split(/\r?\n/)[0] ?? '').trim().slice(0, 200);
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
    return (!task.session.archived &&
        assignment.reportBack === true &&
        allowsReportAfterCompletion(assignment.completion, gate) &&
        assignment.lastReportedKey !== gate.key &&
        !gate.reported.has(gate.key));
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
export function isTerminalEvent(event) {
    return (event.type === 'session.finish' ||
        event.type === 'session.error' ||
        event.type === 'session.abort');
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
//# sourceMappingURL=origin-routing.js.map