import { REVIEW_STOPPED, REVIEW_STOPPED_EN, VERDICT_REVIEW_GAVE_UP_STOPPED_EN, VERDICT_REVIEW_GAVE_UP_STOPPED_ZH, } from '../../../coordinator-text/index.js';
import { readVerdictFacts, verdictFactsOf, } from './verdict-storage.js';
const VIA = ['create', 'send'];
const DISPATCH_STATES = new Set([
    'queued',
    'dispatching',
    'dispatched',
    'dispatch_failed',
    'close_pending',
]);
function readDispatchState(value) {
    if (!value || !DISPATCH_STATES.has(value))
        return null;
    return value;
}
const COMPLETION_STATES = ['completed', 'cancelled', 'taken_over'];
const COMPLETION_ACTORS = ['assigner', 'user'];
const COMPLETION_REASONS = [
    'review_passed',
    'user_marked',
    'user_round',
    'cancelled',
    'taken_over',
    'stalled',
];
/** Spent redelivery of one report; written by review finishes. */
export const REVIEW_REDELIVERED = 'review.redelivered';
/** Replaces the retry budget wholesale: `{ reviewRetries: {...} | null }`. */
export const REVIEW_RETRIES_SET = 'review.retries_set';
/** Replaces the task facts the table has no column for, wholesale: `{ details: {...} }`. */
export const TASK_DETAILS_SET = 'task.details_set';
/** Events the projection folds next to the task row, in sequence order. */
export const PROJECTED_EVENT_TYPES = [
    REVIEW_REDELIVERED,
    REVIEW_RETRIES_SET,
    TASK_DETAILS_SET,
];
export function assignmentTaskId(sessionId) {
    return `tsk_${sessionId}`;
}
export function decodeAssignmentTask(row, facts = {}) {
    const where = `Assignment task ${row.taskId}`;
    return {
        assignerSessionId: row.assignerSessionId,
        assignerAgentName: row.assignerAgentName,
        reportBack: row.reportBack,
        assignedAt: row.assignedAtMs,
        via: requireMember(row.via, VIA, `${where}.via`),
        depth: row.depth,
        ...present('goal', row.goal),
        ...present('doneWhen', row.doneWhen),
        ...present('userWords', row.userWords),
        ...present('originChannel', readOriginChannel(row.originChannel)),
        ...present('review', decodeReview(row, where)),
        ...present('completion', decodeCompletion(row, where, facts.details)),
        ...present('pendingStart', decodePendingStart(row, where, facts.details)),
        ...present('requestId', row.requestId),
        ...present('requestAssignerSessionId', row.requestAssignerSessionId),
        ...present('lastReportedKey', row.lastReportedKey),
        ...present('executorRuntimeId', row.executorRuntimeId && row.executorRuntimeId !== 'local' ? row.executorRuntimeId : null),
        ...present('executorId', row.executorId),
        ...present('dispatchState', readDispatchState(row.dispatchState)),
        ...present('executorViewJson', row.executorViewJson),
        ...present('pendingRemoteDispatchJson', row.pendingRemoteDispatchJson),
        ...present('reviewRetries', facts.reviewRetries),
        ...present('steeredReviewRetries', facts.details?.steeredReviewRetries),
        ...present('restartRetries', facts.details?.restartRetries),
        ...present('reviewError', facts.details?.reviewError),
        ...present('assignerWasRoot', row.assignerWasRoot),
        ...present('reviewTask', facts.details?.reviewTask),
        ...present('verdict', facts.details?.verdict),
        ...present('verdictClaim', facts.details?.verdictClaim),
        ...present('verdictGateReleased', facts.details?.verdictGateReleased),
        ...present('reviewOf', facts.details?.reviewOf),
    };
}
/** An optional projection key, omitted rather than set to null or undefined. */
function present(key, value) {
    return value === null || value === undefined
        ? {}
        : { [key]: value };
}
function decodeReview(row, where) {
    if (row.reviewSessionId === null)
        return undefined;
    return {
        sessionId: row.reviewSessionId,
        turnId: required(row.reviewTurnId, `${where}.review_turn_id`),
        reportKey: required(row.reviewReportKey, `${where}.review_report_key`),
        summary: row.reviewSummary ?? '',
    };
}
function decodeCompletion(row, where, details) {
    if (row.completionState === null)
        return undefined;
    return {
        state: requireMember(row.completionState, COMPLETION_STATES, `${where}.completion_state`),
        by: requireMember(required(row.completionBy, `${where}.completion_by`), COMPLETION_ACTORS, `${where}.completion_by`),
        at: required(row.completionAtMs, `${where}.completion_at_ms`),
        ...(details?.executorTurn ? { executorTurn: details.executorTurn } : {}),
        ...(details?.completionReason ? { reason: details.completionReason } : {}),
        ...(details?.completionAutomatic ? { automatic: true } : {}),
        ...(details?.completionReReviewed ? { reReviewed: true } : {}),
        ...(row.completionSummary === null ? {} : { summary: row.completionSummary }),
        ...(details?.completionArtifacts ? { artifacts: [...details.completionArtifacts] } : {}),
        ...(details ? completionRoles(details) : {}),
        ...(details?.successorSessionId ? { successorSessionId: details.successorSessionId } : {}),
    };
}
/** The artifact roles a closure recorded; absent lists mean it recorded none (older data). */
function completionRoles(details) {
    return {
        ...(details.completionDeliverables
            ? { deliverables: [...details.completionDeliverables] }
            : {}),
        ...(details.completionEvidence ? { evidence: [...details.completionEvidence] } : {}),
        ...(details.completionDeliverablesNamed ? { deliverablesNamed: true } : {}),
    };
}
function decodePendingStart(row, where, details) {
    if (row.pendingStartContent === null)
        return undefined;
    const attachments = readPaths(row.pendingStartAttachments);
    return {
        content: row.pendingStartContent,
        queuedAt: required(row.pendingStartQueuedAtMs, `${where}.pending_start_queued_at_ms`),
        ...(details?.pendingStartMode === 'continuation' ? { mode: 'continuation' } : {}),
        ...(attachments.length ? { attachments } : {}),
    };
}
/** A stored path list; anything that is not a list of non-empty paths reads as none. */
function readPaths(value) {
    if (!Array.isArray(value))
        return [];
    return value.filter((item) => typeof item === 'string' && item.trim() !== '');
}
/** Columns owned by a projection; identity, revision and timestamps are added by the writer. */
export function encodeAssignmentTask(assignment) {
    validateAssignment(assignment);
    return {
        assignerSessionId: assignment.assignerSessionId,
        assignerAgentName: assignment.assignerAgentName,
        assignerWasRoot: assignment.assignerWasRoot ?? null,
        via: assignment.via,
        depth: assignment.depth,
        reportBack: assignment.reportBack,
        assignedAtMs: assignment.assignedAt,
        goal: assignment.goal ?? null,
        doneWhen: assignment.doneWhen ? [...assignment.doneWhen] : null,
        userWords: assignment.userWords ?? null,
        originChannel: assignment.originChannel ? originChannelColumn(assignment.originChannel) : null,
        requestId: assignment.requestId ?? null,
        requestAssignerSessionId: assignment.requestAssignerSessionId ?? null,
        lastReportedKey: assignment.lastReportedKey ?? null,
        ...encodeRemoteColumns(assignment),
        ...encodeGroups(assignment),
    };
}
/** Grouped facts are stored whole or not at all, matching the table checks. */
function encodeRemoteColumns(assignment) {
    return {
        executorRuntimeId: assignment.executorRuntimeId ?? 'local',
        executorId: assignment.executorId ?? null,
        dispatchState: assignment.dispatchState ?? null,
        executorViewJson: assignment.executorViewJson ?? null,
        pendingRemoteDispatchJson: assignment.pendingRemoteDispatchJson ?? null,
    };
}
function encodeGroups({ pendingStart, completion, review }) {
    return {
        pendingStartContent: pendingStart?.content ?? null,
        pendingStartQueuedAtMs: pendingStart?.queuedAt ?? null,
        pendingStartAttachments: pendingStart?.attachments?.length
            ? [...pendingStart.attachments]
            : null,
        ...encodeCompletion(completion),
        reviewSessionId: review?.sessionId ?? null,
        reviewTurnId: review?.turnId ?? null,
        reviewReportKey: review?.reportKey ?? null,
        reviewSummary: review?.summary ?? null,
    };
}
function encodeCompletion(completion) {
    return {
        completionState: completion?.state ?? null,
        completionBy: completion?.by ?? null,
        completionAtMs: completion?.at ?? null,
        completionSummary: completion?.summary ?? null,
    };
}
/**
 * Folds the projected events in sequence order. A redelivery sets the budget
 * spent on its report; a wholesale set (restore, reassignment, a finished
 * review) replaces or clears it. The latest details event holds the details.
 */
export function projectTaskFacts(events) {
    let reviewRetries;
    let details;
    for (const event of events) {
        if (event.type === REVIEW_REDELIVERED) {
            const reportKey = event.payload.reportKey;
            const attempt = event.payload.attempt;
            reviewRetries =
                typeof reportKey === 'string' && isCount(attempt)
                    ? { reportKey, count: attempt }
                    : undefined;
        }
        else if (event.type === REVIEW_RETRIES_SET) {
            reviewRetries = readRetries(event.payload.reviewRetries);
        }
        else if (event.type === TASK_DETAILS_SET) {
            details = readDetails(event.payload.details);
        }
    }
    return {
        ...(reviewRetries ? { reviewRetries } : {}),
        ...(details ? { details } : {}),
    };
}
/** The facts of `assignment` that `task.details_set` stores. */
export function taskDetails(assignment) {
    const reason = assignment?.completion?.reason;
    const automatic = assignment?.completion?.automatic;
    const reReviewed = assignment?.completion?.reReviewed;
    const artifacts = assignment?.completion?.artifacts;
    const successor = assignment?.completion?.successorSessionId;
    const reviewError = assignment?.reviewError;
    return {
        ...(reason ? { completionReason: reason } : {}),
        ...(automatic ? { completionAutomatic: true } : {}),
        ...(reReviewed ? { completionReReviewed: true } : {}),
        ...(artifacts?.length ? { completionArtifacts: [...artifacts] } : {}),
        ...(assignment?.completion?.executorTurn
            ? { executorTurn: assignment.completion.executorTurn }
            : {}),
        ...roleDetails(assignment?.completion),
        ...(successor ? { successorSessionId: successor } : {}),
        ...(reviewError
            ? {
                reviewError: {
                    reportKey: reviewError.reportKey,
                    reason: reviewError.reason,
                    at: reviewError.at,
                    ...(reviewError.stopped ? { stopped: true } : {}),
                },
            }
            : {}),
        ...retryAndStartDetails(assignment),
        ...verdictFactsOf(assignment),
    };
}
function retryAndStartDetails(assignment) {
    const steered = assignment?.steeredReviewRetries;
    const restart = assignment?.restartRetries;
    const mode = assignment?.pendingStart?.mode;
    return {
        ...(steered
            ? { steeredReviewRetries: { reportKey: steered.reportKey, count: steered.count } }
            : {}),
        ...(restart
            ? { restartRetries: { assignedAt: restart.assignedAt, count: restart.count } }
            : {}),
        ...(mode === 'continuation' ? { pendingStartMode: 'continuation' } : {}),
    };
}
function roleDetails(completion) {
    return {
        ...(completion?.deliverables ? { completionDeliverables: [...completion.deliverables] } : {}),
        ...(completion?.evidence ? { completionEvidence: [...completion.evidence] } : {}),
        ...(completion?.deliverablesNamed ? { completionDeliverablesNamed: true } : {}),
    };
}
/** Details are always built by {@link taskDetails}, so equal facts serialize the same. */
export function sameTaskDetails(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}
function readDetails(value) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    const reason = Reflect.get(value, 'completionReason');
    const automatic = Reflect.get(value, 'completionAutomatic');
    const reReviewed = Reflect.get(value, 'completionReReviewed');
    const artifacts = readArtifacts(Reflect.get(value, 'completionArtifacts'));
    const successor = Reflect.get(value, 'successorSessionId');
    const reviewError = Reflect.get(value, 'reviewError');
    return {
        ...(reason === undefined
            ? {}
            : {
                completionReason: requireMember(String(reason), COMPLETION_REASONS, 'task.details_set.completionReason'),
            }),
        ...(automatic === true ? { completionAutomatic: true } : {}),
        ...(reReviewed === true ? { completionReReviewed: true } : {}),
        ...(artifacts?.length ? { completionArtifacts: artifacts } : {}),
        ...readExecutorTurn(Reflect.get(value, 'executorTurn')),
        ...readRoleDetails(value),
        ...(typeof successor === 'string' && successor ? { successorSessionId: successor } : {}),
        ...(reviewError === undefined ? {} : { reviewError: readReviewError(reviewError) }),
        ...readRestartDetails(value),
        ...readVerdictFacts(value),
    };
}
function readRestartDetails(value) {
    const steeredReviewRetries = readRetries(Reflect.get(value, 'steeredReviewRetries'));
    const restartRetries = Reflect.get(value, 'restartRetries');
    const pendingStartMode = Reflect.get(value, 'pendingStartMode');
    return {
        ...(steeredReviewRetries ? { steeredReviewRetries } : {}),
        ...(restartRetries === undefined ? {} : { restartRetries: readRestartRetries(restartRetries) }),
        ...(pendingStartMode === 'continuation' ? { pendingStartMode: 'continuation' } : {}),
    };
}
function readExecutorTurn(value) {
    if (!value || typeof value !== 'object')
        return {};
    const at = Reflect.get(value, 'at');
    const id = Reflect.get(value, 'id');
    return isCount(at)
        ? { executorTurn: { at, ...(typeof id === 'string' && id ? { id } : {}) } }
        : {};
}
function readRoleDetails(value) {
    const deliverables = readRolePaths(value, 'completionDeliverables');
    const evidence = readRolePaths(value, 'completionEvidence');
    const named = Reflect.get(value, 'completionDeliverablesNamed');
    return {
        ...(deliverables ? { completionDeliverables: deliverables } : {}),
        ...(evidence ? { completionEvidence: evidence } : {}),
        ...(named === true ? { completionDeliverablesNamed: true } : {}),
    };
}
/** A role list may be empty (the closure named none), unlike the artifacts list. */
function readRolePaths(value, key) {
    const list = Reflect.get(value, key);
    if (list === undefined)
        return undefined;
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || !item))
        throw new Error(`task.details_set.${key} is malformed`);
    return list;
}
function readArtifacts(value) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item))
        throw new Error('task.details_set.completionArtifacts is malformed');
    return value;
}
function readRestartRetries(value) {
    const field = (key) => typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
    const assignedAt = field('assignedAt');
    const count = field('count');
    if (typeof assignedAt !== 'number' ||
        !Number.isFinite(assignedAt) ||
        typeof count !== 'number' ||
        !Number.isInteger(count) ||
        count < 0)
        throw new Error('task.details_set.restartRetries is malformed');
    return { assignedAt, count };
}
function readReviewError(value) {
    const field = (key) => typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
    const reportKey = field('reportKey');
    const reason = field('reason');
    const at = field('at');
    const stopped = field('stopped');
    if (typeof reportKey !== 'string' || typeof reason !== 'string' || typeof at !== 'number')
        throw new Error('task.details_set.reviewError is malformed');
    return {
        reportKey,
        reason,
        at,
        ...(stopped === true || stoppedHeadline(reason) ? { stopped: true } : {}),
    };
}
/**
 * Whether a stored give-up reason is one the user stopped, for records written before the
 * `stopped` fact existed.
 *
 * Both give-up paths used to write only a reason, and both led it with their own stopped headline:
 * the report path with `REVIEW_STOPPED`, the verdict path with `VERDICT_REVIEW_GAVE_UP.stopped`. A
 * record like that reads back today with no `stopped`, which is exactly the fact the conclusion
 * path needs to refuse concluding a task the user deliberately stopped checking — so an upgraded
 * runtime would let Bunny close it on its own reading. Reading the headline back here keeps every
 * reader of a stored reason agreeing with what the user was told on the card.
 *
 * Only the first line is read, and only as a prefix: the headline is followed on that same line by
 * the way out, and a diagnostic detail may follow on a line of its own. No other give-up headline
 * starts with either string, so a review that merely failed is never mistaken for a stopped one.
 */
function stoppedHeadline(reason) {
    const headline = reason.split('\n', 1)[0] ?? '';
    return (headline.startsWith(REVIEW_STOPPED) ||
        headline.startsWith(REVIEW_STOPPED_EN) ||
        headline.startsWith(VERDICT_REVIEW_GAVE_UP_STOPPED_ZH) ||
        headline.startsWith(VERDICT_REVIEW_GAVE_UP_STOPPED_EN));
}
export function sameReviewRetries(left, right) {
    return left?.reportKey === right?.reportKey && left?.count === right?.count;
}
function readRetries(value) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    const reportKey = Reflect.get(value, 'reportKey');
    const count = Reflect.get(value, 'count');
    return typeof reportKey === 'string' && isCount(count) ? { reportKey, count } : undefined;
}
function isCount(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
const ORIGIN_REQUIRED = ['platform', 'clientName', 'chatId', 'chatType'];
/**
 * Keeps only address fields, so nothing else a caller put on the object (such
 * as a WeChat context token) reaches the column.
 */
export function originChannelColumn(origin) {
    return {
        platform: origin.platform,
        clientName: origin.clientName,
        chatId: origin.chatId,
        chatType: origin.chatType,
        ...presentText('senderId', origin.senderId),
        ...presentText('threadId', origin.threadId),
        ...presentText('sourceMessageId', origin.sourceMessageId),
    };
}
function presentText(key, value) {
    if (typeof value !== 'string' || !value.trim())
        return {};
    const field = {};
    field[key] = value;
    return field;
}
/** A malformed or partial address reads as none: the task just stays on the desktop. */
export function readOriginChannel(value) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    for (const key of ORIGIN_REQUIRED) {
        const field = Reflect.get(value, key);
        if (typeof field !== 'string' || !field.trim())
            return undefined;
    }
    return originChannelColumn(value);
}
function validateOriginChannel(origin) {
    if (origin &&
        ORIGIN_REQUIRED.some((key) => {
            const field = origin[key];
            return typeof field !== 'string' || !field.trim();
        }))
        throw new Error('assignment.originChannel must name platform, client, chat and chat type');
}
function validateAssignment(assignment) {
    requireMember(assignment.via, VIA, 'assignment.via');
    // Only Bunny assigns, and its tasks never assign further: every task is one level deep.
    if (assignment.depth !== 1)
        throw new Error('assignment.depth must be 1');
    if (!assignment.assignerSessionId.trim() || !assignment.assignerAgentName.trim())
        throw new Error('assignment assigner must not be empty');
    if (!Number.isSafeInteger(assignment.assignedAt))
        throw new Error('assignment.assignedAt must be a safe integer');
    if (assignment.doneWhen?.some((item) => typeof item !== 'string' || !item.trim()))
        throw new Error('assignment.doneWhen must contain non-empty strings');
    validateOriginChannel(assignment.originChannel);
    if (assignment.pendingStart?.attachments?.some((item) => typeof item !== 'string' || !item.trim()))
        throw new Error('pendingStart.attachments must contain non-empty paths');
    if (assignment.completion)
        validateCompletion(assignment.completion);
}
function validateCompletion(completion) {
    requireMember(completion.state, COMPLETION_STATES, 'completion.state');
    requireMember(completion.by, COMPLETION_ACTORS, 'completion.by');
    if (completion.reason !== undefined)
        requireMember(completion.reason, COMPLETION_REASONS, 'completion.reason');
    for (const key of ['artifacts', 'deliverables', 'evidence'])
        if (completion[key]?.some((item) => typeof item !== 'string' || !item.trim()))
            throw new Error(`completion.${key} must contain non-empty paths`);
}
function requireMember(value, allowed, field) {
    if (!allowed.includes(value))
        throw new Error(`${field} has unsupported value ${value}`);
    return value;
}
function required(value, field) {
    if (value === null)
        throw new Error(`${field} is missing`);
    return value;
}
//# sourceMappingURL=codec.js.map