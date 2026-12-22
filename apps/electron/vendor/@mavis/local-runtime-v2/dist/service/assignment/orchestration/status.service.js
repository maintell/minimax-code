import { isOrdinaryQuestionnaireResponseOrigin, } from '@mavis/shared/questionnaire';
import { resolveRoundInterruptedByRestart } from '../../coordinator-text/index.js';
import { USER_TYPED_SOURCES, } from '../contracts.js';
import { findSessionAncestor, stoppedByRestart, } from '../../session-system/index.js';
export function createAssignmentFacts(options) {
    const latest = (id) => options.inspection?.latestTurnActivity?.(id);
    const latestExecution = (id) => options.inspection?.latestExecutionTurn
        ? options.inspection.latestExecutionTurn(id)
        : options.inspection?.latestTurnActivity?.(id);
    const background = options.backgroundTasks;
    const runningBackground = async (sessionId) => background !== undefined && (await hasBackgroundWork(background, sessionId));
    const pendingNonShellBackground = async (sessionId) => background !== undefined &&
        ((await hasBackgroundWork(background, sessionId)) ||
            (await hasUndeliveredBackgroundWork(background, sessionId)));
    return {
        async status(session) {
            const [pending, questions, queued, turn, backgroundRunning] = await Promise.all([
                options.permissions.listPending(),
                questionsOfTask(options, session),
                options.sessions.queue.repository.listPendingSessionIds(),
                latest(session.sessionId),
                // Only a round that stopped producing output asks: a running Turn reads as running anyway.
                // An undelivered terminal non-shell subagent also holds the task running until its wake lands.
                roundOver(session) ? pendingNonShellBackground(session.sessionId) : false,
            ]);
            const permissions = await requestsOfTask(options, session.sessionId, pending);
            // An async question does not stop its running owner; a child that stopped still waits.
            const blocking = questions.find(({ question, owner }) => owner.status !== 'started' || question.responseMode !== 'async');
            const waitingDetail = waitingFor(permissions, (blocking ?? questions[0])?.question);
            const state = stateFor(session, {
                queued: queued.includes(session.sessionId),
                permissions: permissions.length,
                question: blocking !== undefined,
                finishedTurn: turn?.completedAtMs !== undefined,
                backgroundRunning,
            });
            return {
                state,
                pendingPermissionCount: permissions.length,
                pendingQuestionCount: questions.length,
                ...(waitingDetail ? { waitingDetail } : {}),
                ...(turn
                    ? {
                        turnStartedAt: turn.acceptedAtMs,
                        ...(turn.completedAtMs !== undefined ? { turnEndedAt: turn.completedAtMs } : {}),
                    }
                    : {}),
                ...errorOf(session),
            };
        },
        async hasPendingQuestion(session) {
            const pending = await options.questionnaires.getPending({
                agentName: session.agentName,
                sessionId: session.sessionId,
                excludeSkipped: true,
            });
            return pending !== undefined;
        },
        async isAttentionRequestPending(query) {
            if (query.waitKind === 'approval') {
                const pending = await options.permissions.listPending();
                return pending.some((item) => item.requestId === query.requestId && item.sessionId === query.sessionId);
            }
            return isQuestionnaireRequestStillWaiting(options.questionnaires, query);
        },
        async lastTurn(id) {
            const [session, turn] = await Promise.all([
                options.sessions.repositories.sessions.get(id),
                latestExecution(id),
            ]);
            if (!session || !turn || turn.completedAtMs === undefined)
                return undefined;
            return { turnId: turn.turnId, state: terminalState(session) };
        },
        latestTurn: async (id) => await latestExecution(id),
        ...(background
            ? {
                hasRunningBackgroundTask: runningBackground,
                hasUndeliveredBackgroundTask: (sessionId) => hasUndeliveredBackgroundWork(background, sessionId),
            }
            : {}),
        messages: (sessionId, turnId) => options.sessions.repositories.messages.listTurn(sessionId, turnId),
        async startedByUser(sessionId, turnId) {
            const source = await resolveEffectiveUserTurnSource(options, sessionId, turnId);
            return source?.source !== undefined && USER_TYPED_SOURCES.has(source.source);
        },
    };
}
async function readSessionQuestions(questionnaires, owner) {
    const input = { agentName: owner.agentName, sessionId: owner.sessionId, excludeSkipped: true };
    const [pending, unanswered] = await Promise.all([
        questionnaires.getPending({
            ...input,
            ...(questionnaires.listUnanswered ? { legacyOnly: true } : {}),
        }),
        questionnaires.listUnanswered?.(input) ?? [],
    ]);
    return [...unanswered, pending];
}
async function questionsOfTask(options, task) {
    const result = [];
    if (task.status === 'aborted' || task.status === 'interrupted')
        return result;
    const visited = new Set();
    const requestIds = new Set();
    const sessions = [task];
    for (const owner of sessions) {
        if (visited.has(owner.sessionId))
            continue;
        visited.add(owner.sessionId);
        for (const candidate of await readSessionQuestions(options.questionnaires, owner)) {
            const question = applicableQuestion(owner, candidate);
            if (!question)
                continue;
            const key = question.id ?? question;
            if (requestIds.has(key))
                continue;
            requestIds.add(key);
            result.push({ question, owner });
        }
        // Production has the complete reader and the durable child-session repository. Any read
        // failure rejects the snapshot: zero must mean no pending question, not an unread subtree.
        if (options.questionnaires.listUnanswered) {
            sessions.push(...(await options.sessions.repositories.sessions.listChildren(owner.sessionId)));
        }
    }
    return result;
}
/**
 * Approval requests the task waits on: its own and those of the subagent Sessions
 * under it at any depth, whose turns block the task's turn. A request whose
 * Session can no longer be read is not counted.
 */
async function requestsOfTask(options, taskSessionId, pending) {
    const belongs = await Promise.all(pending.map(async (item) => {
        if (item.sessionId === taskSessionId)
            return true;
        try {
            const owner = await findSessionAncestor((id) => options.sessions.repositories.sessions.get(id), item.sessionId, (candidate) => candidate.parentSessionId === taskSessionId);
            return owner !== undefined;
        }
        catch {
            return false;
        }
    }));
    return pending.filter((_, index) => belongs[index]);
}
/** Bound continuation-chain traversal so malformed metadata can never loop. */
const MAX_CONTINUATION_DEPTH = 8;
/** Sources that continue a previous Turn and inherit its initiator rather than starting a new one. */
const CONTINUATION_CHAIN_SOURCES = new Set([
    'turn-continuation',
    'background-task',
    'questionnaire',
]);
function isContinuationTurnSource(source) {
    if (source.source && CONTINUATION_CHAIN_SOURCES.has(source.source))
        return true;
    return isOrdinaryQuestionnaireResponseOrigin(source.sourceContext?.['origin']);
}
function readNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function readOriginTurnId(nested) {
    if (!nested || typeof nested !== 'object' || Array.isArray(nested))
        return undefined;
    return readNonEmptyString(nested['continuedFromTurnId']);
}
function liveContinuationOrigin(options, sessionId, turnId) {
    if (options.inspection?.activeTurnId?.(sessionId) !== turnId)
        return undefined;
    const live = options.inspection.activeTurnProvenance?.(sessionId);
    if (!live)
        return undefined;
    const nested = live.sourceContext?.['origin'];
    if (!CONTINUATION_CHAIN_SOURCES.has(live.source) &&
        !isOrdinaryQuestionnaireResponseOrigin(nested)) {
        return undefined;
    }
    return (readNonEmptyString(live.sourceContext?.['continuedFromTurnId']) ?? readOriginTurnId(nested));
}
async function resolveEffectiveUserTurnSource(options, sessionId, turnId) {
    const visited = new Set();
    let currentTurnId = turnId;
    for (let depth = 0; currentTurnId && depth <= MAX_CONTINUATION_DEPTH; depth += 1) {
        if (visited.has(currentTurnId))
            return undefined;
        visited.add(currentTurnId);
        const source = await options.sessions.repositories.messages.resolveTurnSource(sessionId, currentTurnId);
        if (source && !isContinuationTurnSource(source))
            return source;
        const nextTurnId = liveContinuationOrigin(options, sessionId, currentTurnId) ??
            (await options.inspection?.continuedFromTurnId?.(sessionId, currentTurnId));
        if (!nextTurnId)
            return source;
        currentTurnId = nextTurnId;
    }
    return undefined;
}
/**
 * A round the app's restart cut off reads as a failed round: nobody stopped it,
 * and Bunny gets it back as one (R6.5). Every other stop is someone's.
 */
function terminalState(session) {
    if (session.status === 'error' || stoppedByRestart(session))
        return 'failed';
    if (session.status === 'aborted' || session.status === 'interrupted')
        return 'stopped';
    return 'completed';
}
function errorOf(session) {
    if (stoppedByRestart(session))
        return { errorMessage: resolveRoundInterruptedByRestart() };
    return session.errorMessage ? { errorMessage: session.errorMessage } : {};
}
/** How many running tasks one read looks at; a task rarely has more than a few. */
const BACKGROUND_SCAN_LIMIT = 20;
/**
 * Whether the task still has non-shell background work of its own running or undelivered
 * (such as a `subagent`). Once the round itself has ended (`roundOver(session)`), any
 * `kind === 'bash'` process (whether `managed_foreground` or `explicit_background`) is
 * exempt so long-lived preview/listener shells do not block task completion, report delivery,
 * or explicit `assignment_summary` closure.
 */
const TERMINAL_BACKGROUND_STATUSES = [
    'succeeded',
    'failed',
    'canceled',
    'lost',
];
function hasNonForegroundBackground(result) {
    const items = Array.isArray(result)
        ? result
        : (result?.items ?? []);
    return items.some((task) => task.kind !== 'bash');
}
function backgroundItemsOf(result) {
    return Array.isArray(result)
        ? result
        : (result?.items ?? []);
}
function nextBackgroundScanCursor(result, items, nextPageOffset) {
    if (!Array.isArray(result) && result && typeof result === 'object') {
        const explicit = result.nextCursor;
        if (typeof explicit === 'string' && explicit.length > 0)
            return explicit;
        if ('nextCursor' in result)
            return undefined;
    }
    return items.length >= BACKGROUND_SCAN_LIMIT ? String(nextPageOffset) : undefined;
}
async function scanNonShellBackgroundWork(background, query) {
    let cursor;
    const seenCursors = new Set();
    let previousFirstTaskId;
    for (let page = 0;; page += 1) {
        const result = await background.list({
            ...query,
            limit: BACKGROUND_SCAN_LIMIT,
            ...(cursor !== undefined ? { cursor } : {}),
        });
        if (hasNonForegroundBackground(result))
            return true;
        const items = backgroundItemsOf(result);
        if (items.length === 0)
            return false;
        const firstId = items[0]?.taskId;
        if (page > 0 && firstId !== undefined && firstId === previousFirstTaskId)
            return false;
        previousFirstTaskId = firstId;
        const nextCursor = nextBackgroundScanCursor(result, items, (page + 1) * BACKGROUND_SCAN_LIMIT);
        if (!nextCursor || seenCursors.has(nextCursor))
            return false;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
    }
}
async function hasBackgroundWork(background, sessionId) {
    return scanNonShellBackgroundWork(background, {
        ownerSessionId: sessionId,
        statuses: ['running'],
    });
}
async function hasUndeliveredBackgroundWork(background, sessionId) {
    return scanNonShellBackgroundWork(background, {
        ownerSessionId: sessionId,
        statuses: TERMINAL_BACKGROUND_STATUSES,
        undeliveredOnly: true,
        excludeDeliveryDeferred: true,
    });
}
/** The round stopped producing output by itself; a stop or a running Turn is not that. */
function roundOver(session) {
    return (session.status !== 'started' && session.status !== 'aborted' && session.status !== 'interrupted');
}
/**
 * A stop always wins: the user or Bunny ended the task. A wait for the user comes next, then a
 * running Turn. A round whose output stopped while background work it started still runs is in
 * progress too, not done: the work's result wakes the task, and it reports once that round ends.
 */
function stateFor(session, pending) {
    if (session.status === 'aborted' || session.status === 'interrupted')
        return terminalState(session);
    // A waiting or running turn outranks messages queued behind it.
    if (pending.permissions)
        return 'waiting_approval';
    if (pending.question)
        return 'waiting_answer';
    if (session.status === 'started' || pending.backgroundRunning)
        return 'running';
    if (pending.queued || (session.status === 'idle' && !pending.finishedTurn))
        return 'queued';
    return terminalState(session);
}
/**
 * getPending owns resolution and expiry (and leaves out skipped questions);
 * later turns do not invalidate unanswered questions.
 */
function applicableQuestion(session, question) {
    if (!question)
        return undefined;
    if (session.status === 'aborted' || session.status === 'interrupted')
        return undefined;
    return question;
}
function questionTitle(question) {
    const step = question.steps?.[0];
    const legacyTitle = question.presentation && 'title' in question.presentation
        ? question.presentation.title
        : undefined;
    return [question.title, legacyTitle, step?.header, step?.question]
        .map((value) => value?.trim())
        .find((value) => Boolean(value));
}
function waitingFor(permissions, question) {
    if (permissions.length)
        return permissions
            .map((item) => [item.toolName, item.reason].filter(Boolean).join(': '))
            .join('; ');
    return question ? questionTitle(question) : undefined;
}
/**
 * Whether only background work it started keeps this task running: its round
 * stopped producing output, yet the task reads as running (see `createAssignmentFacts`).
 * Read before the stop, since the stop's cascade may end that work at once.
 */
export async function heldByBackground(facts, session) {
    if (session.status === 'started')
        return false;
    return (await facts.status(session)).state === 'running';
}
/**
 * Stops a task held running by its background work. There is no Turn to abort:
 * the `user_stop` interrupt that found nothing running still cascades into the
 * Session's background work (by the user-stop switches in config.yaml). The round
 * is recorded as stopped, so the task reads as stopped and reports once as a
 * stop, never later as a finished round that would be reviewed or closed.
 */
export async function stopHeldRound(options, sessionId, reports) {
    const last = await options.facts.lastTurn(sessionId);
    await options.sessions.update(sessionId, { status: 'aborted' });
    if (!last)
        return;
    const key = `${sessionId}:${last.turnId}:stopped`;
    reports?.ended({ sessionId, turnId: last.turnId, key, detail: '' }, 'stopped');
}
async function isQuestionnaireRequestStillWaiting(questionnaires, query) {
    if (questionnaires.get) {
        const record = (await questionnaires.get({
            agentName: query.agentName,
            requestId: query.requestId,
        }));
        return isPendingQuestionnaireRecord(record, query.sessionId);
    }
    const pending = (await questionnaires.getPending({
        agentName: query.agentName,
        sessionId: query.sessionId,
        excludeSkipped: true,
    }));
    if (!pending)
        return false;
    const pendingId = pending.requestId ?? pending.id;
    return pendingId === undefined || pendingId === query.requestId;
}
function isPendingQuestionnaireRecord(record, expectedSessionId) {
    if (!record)
        return false;
    if (record.sessionId && record.sessionId !== expectedSessionId)
        return false;
    if (record.status !== undefined && record.status !== 'pending')
        return false;
    return typeof record.dismissedAt !== 'number';
}
//# sourceMappingURL=status.service.js.map