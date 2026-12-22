import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { EvalTurnStatus } from '@mavis/shared/session-clio';
import { bunnyAssignmentTasks, bunnySpaces, bunnySpaceSessions, } from '../../../infra/db/schema/bunny-store.js';
import { messageRows } from '../../../infra/db/schema/messages.js';
import { sessions } from '../../../infra/db/schema/sessions.js';
import { attributeBunnyMainTurn, isBunnyHumanSource, normalizeQuoteText, } from './attribution.js';
const ACTIVE_SESSION_STATUSES = new Set(['started', 'running', 'queued']);
function createBunnySpaceLookupFromDb(bunnyDb) {
    const spaceSet = new Set();
    for (const row of bunnyDb
        .select({ id: bunnySpaces.id })
        .from(bunnySpaces)
        .where(isNull(bunnySpaces.deletedAtMs))
        .all()) {
        spaceSet.add(row.id);
    }
    const sessionToSpace = new Map();
    for (const row of bunnyDb
        .select({ sessionId: bunnySpaceSessions.sessionId, spaceId: bunnySpaceSessions.spaceId })
        .from(bunnySpaceSessions)
        .all()) {
        if (spaceSet.has(row.spaceId))
            sessionToSpace.set(row.sessionId, row.spaceId);
    }
    const taskToSpace = new Map();
    for (const row of bunnyDb
        .select({ taskId: bunnyAssignmentTasks.taskId, sessionId: bunnyAssignmentTasks.sessionId })
        .from(bunnyAssignmentTasks)
        .all()) {
        const sp = sessionToSpace.get(row.sessionId);
        if (sp)
            taskToSpace.set(row.taskId, sp);
    }
    return {
        hasSpace: (id) => spaceSet.has(id),
        spaceIdForSession: (sid) => sessionToSpace.get(sid),
        spaceIdForTask: (tid) => taskToSpace.get(tid),
    };
}
function maxTimestamp(a, b) {
    return a === null ? b : Math.max(a, b);
}
function isPendingAssignmentTask(task) {
    return (task.pendingStartQueuedAtMs !== null ||
        (task.reviewSessionId !== null && task.completionState === null));
}
export function createBunnySpaceActivityPort(input) {
    return {
        getSpaceActivity(spaceId) {
            const spaceRow = input.bunnyDb
                .select({ deletedAtMs: bunnySpaces.deletedAtMs })
                .from(bunnySpaces)
                .where(eq(bunnySpaces.id, spaceId))
                .get();
            if (spaceRow?.deletedAtMs != null) {
                return { hasPendingTasks: false, lastTaskActiveAtMs: spaceRow.deletedAtMs };
            }
            const boundSessions = input.bunnyDb
                .select({ sessionId: bunnySpaceSessions.sessionId })
                .from(bunnySpaceSessions)
                .where(eq(bunnySpaceSessions.spaceId, spaceId))
                .all();
            const sessionIds = boundSessions.map((r) => r.sessionId);
            if (sessionIds.length === 0)
                return { hasPendingTasks: false, lastTaskActiveAtMs: null };
            let hasPendingTasks = false;
            let lastTaskActiveAtMs = null;
            for (const task of input.bunnyDb
                .select({
                pendingStartQueuedAtMs: bunnyAssignmentTasks.pendingStartQueuedAtMs,
                reviewSessionId: bunnyAssignmentTasks.reviewSessionId,
                completionState: bunnyAssignmentTasks.completionState,
                updatedAtMs: bunnyAssignmentTasks.updatedAtMs,
            })
                .from(bunnyAssignmentTasks)
                .where(inArray(bunnyAssignmentTasks.sessionId, sessionIds))
                .all()) {
                if (isPendingAssignmentTask(task))
                    hasPendingTasks = true;
                lastTaskActiveAtMs = maxTimestamp(lastTaskActiveAtMs, task.updatedAtMs);
            }
            for (const sess of input.db
                .select({ status: sessions.status, updatedAtMs: sessions.updatedAtMs })
                .from(sessions)
                .where(inArray(sessions.sessionId, sessionIds))
                .all()) {
                if (sess.status && ACTIVE_SESSION_STATUSES.has(sess.status))
                    hasPendingTasks = true;
                lastTaskActiveAtMs = maxTimestamp(lastTaskActiveAtMs, sess.updatedAtMs);
            }
            return { hasPendingTasks, lastTaskActiveAtMs };
        },
    };
}
function parseMessageData(dataJson) {
    try {
        return JSON.parse(dataJson);
    }
    catch {
        return {};
    }
}
function parseToolCallEntries(rawCalls) {
    if (!Array.isArray(rawCalls))
        return [];
    return rawCalls.map((tc) => ({
        toolName: typeof tc.tool_name === 'string' ? tc.tool_name : '',
        argsText: String(tc.tool_call_args ?? tc.tool_call_args_delta ?? ''),
        resultText: String(tc.tool_call_result_data ?? ''),
    }));
}
function parseSendToUserArgs(argsText) {
    try {
        const parsed = JSON.parse(argsText);
        return parsed && typeof parsed === 'object' ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
function extractSendToUserFieldTexts(record) {
    if (typeof record.content === 'string') {
        return record.content.trim().length > 0 ? [record.content] : [];
    }
    if (Array.isArray(record.content)) {
        return record.content.filter((item) => typeof item === 'string' && item.trim().length > 0);
    }
    if (typeof record.text === 'string') {
        return record.text.trim().length > 0 ? [record.text] : [];
    }
    return [];
}
function extractSendToUserTexts(toolCalls) {
    const texts = [];
    for (const tc of toolCalls) {
        if (tc.toolName !== 'send_to_user' || !tc.argsText)
            continue;
        const record = parseSendToUserArgs(tc.argsText);
        if (record)
            texts.push(...extractSendToUserFieldTexts(record));
    }
    return texts;
}
function resolveMainTurnFinalResponse(answerText, turn) {
    if (answerText.trim().length > 0)
        return answerText;
    const projectedText = turn.assistantTexts.join('\n\n');
    if (projectedText.trim().length > 0)
        return projectedText;
    const toolText = extractSendToUserTexts(turn.toolCalls).join('\n\n');
    return toolText.trim().length > 0 ? toolText : undefined;
}
function resolveBunnyTurnStatus(status, finalResponse) {
    if (status === EvalTurnStatus.Completed &&
        (!finalResponse || finalResponse.trim().length === 0)) {
        return EvalTurnStatus.Unfinished;
    }
    return status;
}
function indexAssistantRows(rows) {
    const turnAssistantTexts = new Map();
    const turnToolCalls = new Map();
    for (const row of rows) {
        if (row.role !== 'assistant' || !row.turnId)
            continue;
        const data = parseMessageData(row.dataJson);
        const content = typeof data.msg_content === 'string' && data.msg_content.trim().length > 0
            ? data.msg_content
            : '';
        if (content) {
            const list = turnAssistantTexts.get(row.turnId) ?? [];
            list.push(content);
            turnAssistantTexts.set(row.turnId, list);
        }
        const parsedCalls = parseToolCallEntries(data.tool_calls);
        if (parsedCalls.length > 0) {
            const calls = turnToolCalls.get(row.turnId) ?? [];
            calls.push(...parsedCalls);
            turnToolCalls.set(row.turnId, calls);
        }
    }
    return { turnAssistantTexts, turnToolCalls };
}
async function settleTaskSessionTurn(input) {
    const turnUserRows = input.db
        .select({
        messageId: messageRows.messageId,
        source: messageRows.source,
        createdAtMs: messageRows.createdAtMs,
        dataJson: messageRows.dataJson,
    })
        .from(messageRows)
        .where(and(eq(messageRows.sessionId, input.sessionId), eq(messageRows.turnId, input.turnId), eq(messageRows.role, 'user')))
        .orderBy(asc(messageRows.id))
        .all()
        .filter((r) => r.source === 'api' || r.source === 'questionnaire')
        .map((r) => ({
        queryId: r.messageId,
        userText: String(parseMessageData(r.dataJson).msg_content ?? '').trim(),
        occurredAtMs: r.createdAtMs,
    }))
        .filter((r) => r.userText.length > 0);
    const first = turnUserRows[0];
    if (!first)
        return;
    const additionalQueries = turnUserRows.slice(1);
    const answer = await input.finalAnswer.read({ sessionId: input.sessionId, turnId: input.turnId });
    const finalResponse = answer.text.trim().length > 0 ? answer.text : undefined;
    await input.coordinator.recordTaskSessionTurn({
        spaceId: input.spaceId,
        originSessionId: input.sessionId,
        turnId: input.turnId,
        queryId: first.queryId,
        userText: first.userText,
        ...(additionalQueries.length > 0 ? { additionalQueries } : {}),
        ...(finalResponse ? { finalResponse } : {}),
        ...(answer.messageIds.length > 0 ? { finalMessageIds: answer.messageIds } : {}),
        occurredAtMs: first.occurredAtMs,
        status: resolveBunnyTurnStatus(input.status, finalResponse),
        ...(input.identity ? { identity: input.identity } : {}),
    });
}
function recordPriorMainTurn(input) {
    const { candidate, lookup, history, askUserTurnSpaces, priorTurns } = input;
    const res = attributeBunnyMainTurn({ turn: candidate, lookup, history, askUserTurnSpaces });
    const spaceSet = new Set([...res.spaceIds, ...res.assistantLinkSpaceIds]);
    for (const reqId of res.askUserRequestIds)
        askUserTurnSpaces.set(reqId, spaceSet);
    if (candidate.userText) {
        history.push({
            rawText: candidate.userText,
            normText: normalizeQuoteText(candidate.userText),
            spaceIds: new Set(res.spaceIds),
            role: 'user',
        });
    }
    for (const asstText of candidate.assistantTexts) {
        history.push({
            rawText: asstText,
            normText: normalizeQuoteText(asstText),
            spaceIds: spaceSet,
            role: 'assistant',
        });
    }
    const finalResponse = resolveMainTurnFinalResponse('', candidate);
    priorTurns.push({
        turnId: candidate.turnId,
        queryId: candidate.messageId,
        timestampMs: candidate.timestampMs,
        isAttributed: res.spaceIds.length > 0,
        userText: candidate.userText,
        ...(finalResponse ? { finalResponse } : {}),
        status: resolveBunnyTurnStatus(EvalTurnStatus.Completed, finalResponse),
    });
}
function mergeTargetTurnRow(input) {
    if (!input.current) {
        return {
            turnId: input.row.turnId ?? '',
            messageId: input.row.messageId,
            timestampMs: input.row.createdAtMs,
            source: input.row.source ?? '',
            sourceContextJson: input.row.sourceContextJson,
            userText: input.content,
            assistantTexts: input.assistantTexts,
            toolCalls: input.toolCalls,
        };
    }
    if (!input.content)
        return input.current;
    input.additionalQueries.push({
        queryId: input.row.messageId,
        userText: input.content,
        occurredAtMs: input.row.createdAtMs,
    });
    return { ...input.current, userText: `${input.current.userText}\n${input.content}`.trim() };
}
function isEligibleMainUserRow(row) {
    return Boolean(row.role === 'user' && row.turnId && row.source && isBunnyHumanSource(row.source));
}
function buildMainTurnReplay(rows, targetTurnId, lookup) {
    const { turnAssistantTexts, turnToolCalls } = indexAssistantRows(rows);
    const history = [];
    const askUserTurnSpaces = new Map();
    const priorTurns = [];
    let targetTurn;
    const additionalQueries = [];
    for (const row of rows) {
        if (!isEligibleMainUserRow(row))
            continue;
        const content = String(parseMessageData(row.dataJson).msg_content ?? '').trim();
        if (row.turnId === targetTurnId) {
            targetTurn = mergeTargetTurnRow({
                current: targetTurn,
                row,
                content,
                assistantTexts: turnAssistantTexts.get(row.turnId) ?? [],
                toolCalls: turnToolCalls.get(row.turnId) ?? [],
                additionalQueries,
            });
            continue;
        }
        if (targetTurn)
            continue;
        const candidate = {
            turnId: row.turnId,
            messageId: row.messageId,
            timestampMs: row.createdAtMs,
            source: row.source,
            sourceContextJson: row.sourceContextJson,
            userText: content,
            assistantTexts: turnAssistantTexts.get(row.turnId) ?? [],
            toolCalls: turnToolCalls.get(row.turnId) ?? [],
        };
        recordPriorMainTurn({ candidate, lookup, history, askUserTurnSpaces, priorTurns });
    }
    return { targetTurn, additionalQueries, history, askUserTurnSpaces, priorTurns };
}
function isPotentialBunnySession(sessionRow) {
    if (sessionRow.agentName === 'bunny')
        return true;
    if (sessionRow.parentSessionId !== null)
        return true;
    return Boolean(sessionRow.workspaceDir && /[\\/]bunny[\\/]/u.test(sessionRow.workspaceDir));
}
async function settleMainConversationTurn(input) {
    const lookup = createBunnySpaceLookupFromDb(input.bunnyDb);
    const rows = input.db
        .select({
        messageId: messageRows.messageId,
        role: messageRows.role,
        turnId: messageRows.turnId,
        source: messageRows.source,
        sourceContextJson: messageRows.sourceContextJson,
        createdAtMs: messageRows.createdAtMs,
        dataJson: messageRows.dataJson,
    })
        .from(messageRows)
        .where(eq(messageRows.sessionId, input.sessionId))
        .orderBy(asc(messageRows.id))
        .all();
    const replay = buildMainTurnReplay(rows, input.turnId, lookup);
    if (!replay.targetTurn)
        return;
    const answer = await input.finalAnswer.read({ sessionId: input.sessionId, turnId: input.turnId });
    const finalResponse = resolveMainTurnFinalResponse(answer.text, replay.targetTurn);
    await input.coordinator.recordMainTurn({
        originSessionId: input.sessionId,
        turn: replay.targetTurn,
        ...(replay.additionalQueries.length > 0 ? { additionalQueries: replay.additionalQueries } : {}),
        status: resolveBunnyTurnStatus(input.status, finalResponse),
        ...(finalResponse ? { finalResponse } : {}),
        ...(answer.messageIds.length > 0 ? { finalMessageIds: answer.messageIds } : {}),
        lookup,
        history: replay.history,
        askUserTurnSpaces: replay.askUserTurnSpaces,
        priorTurns: replay.priorTurns,
        ...(input.identity ? { identity: input.identity } : {}),
    });
}
export function createBunnySessionClioTurnObserver(input) {
    return {
        async onTurnSettled({ sessionId, turnId, status, identity }) {
            const sessionRow = input.db
                .select({
                agentName: sessions.agentName,
                parentSessionId: sessions.parentSessionId,
                workspaceDir: sessions.workspaceDir,
            })
                .from(sessions)
                .where(eq(sessions.sessionId, sessionId))
                .get();
            if (!sessionRow || !isPotentialBunnySession(sessionRow))
                return;
            try {
                const boundSpace = input.bunnyDb
                    .select({ spaceId: bunnySpaceSessions.spaceId })
                    .from(bunnySpaceSessions)
                    .where(eq(bunnySpaceSessions.sessionId, sessionId))
                    .get();
                if (boundSpace) {
                    const activeSpace = input.bunnyDb
                        .select({ id: bunnySpaces.id })
                        .from(bunnySpaces)
                        .where(and(eq(bunnySpaces.id, boundSpace.spaceId), isNull(bunnySpaces.deletedAtMs)))
                        .get();
                    if (!activeSpace)
                        return;
                    await settleTaskSessionTurn({
                        ...input,
                        spaceId: boundSpace.spaceId,
                        sessionId,
                        turnId,
                        status,
                        ...(identity ? { identity } : {}),
                    });
                    return;
                }
                if (sessionRow.agentName !== 'bunny' || sessionRow.parentSessionId !== null)
                    return;
                await settleMainConversationTurn({ ...input, sessionId, turnId, status, identity });
            }
            catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                input.reportFailure?.(sessionId, `bunny_session_clio_observer_failed:${detail}`);
            }
        },
    };
}
//# sourceMappingURL=runtime-adapter.js.map