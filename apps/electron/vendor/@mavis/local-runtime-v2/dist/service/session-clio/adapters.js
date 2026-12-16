import { and, eq, isNull, ne, or } from 'drizzle-orm';
import { queueSessionFilter } from '../../infra/db/queue-storage.js';
import { isAbandonedStreamClosingMessage, MsgType, Role } from '@mavis/agent-core/protocol';
import { classifySessionClioSource, EvalCaptureOrigin } from '@mavis/shared/session-clio';
import { messageRows } from '../../infra/db/schema/messages.js';
import { queueItems } from '../../infra/db/schema/queue.js';
import { turnIngress } from '../../infra/db/schema/turn.js';
import { sessionClioQueuedQueryId } from './query-identity.js';
/**
 * Resolves the capture identity.
 *
 * The identity key is a raw string, never a parsed number, because archon user
 * ids are i64 snowflakes that do not survive a JS number. Capture is skipped
 * entirely while no identity is bound, so a record can never be produced without
 * an owner and later attributed to whoever happens to be signed in.
 */
export function createSessionClioIdentityPort(options) {
    return {
        current: () => {
            let context;
            try {
                context = options.authContext();
            }
            catch {
                return undefined;
            }
            const userId = context?.realUserID?.trim();
            const email = context?.userEmail?.trim().toLowerCase();
            let identityKey;
            if (userId)
                identityKey = `uid:${userId}`;
            else if (email)
                identityKey = `email:${email}`;
            if (!identityKey)
                return undefined;
            return { identityKey, userId: 0, bizId: options.bizId?.() ?? '' };
        },
    };
}
/**
 * Checks durable genuine Query history, including inputs never dispatched.
 *
 * The probe deliberately reads durable rows rather than an in-memory projection:
 * the answer decides a one-shot, permanent enrolment, so it must survive a
 * restart that happened between the Session's earlier turns and this one.
 */
export function createSessionClioEligibilityPort(db) {
    return {
        hasHistoryBefore: (input) => {
            const turnId = input.turnId;
            const messageSources = db
                .selectDistinct({ source: messageRows.source })
                .from(messageRows)
                .where(and(eq(messageRows.sessionId, input.sessionId), or(eq(messageRows.role, Role.User), isNull(messageRows.role)), turnId ? or(isNull(messageRows.turnId), ne(messageRows.turnId, turnId)) : undefined))
                .all();
            // Missing legacy provenance cannot attest that capture started at Query 1.
            if (messageSources.some((row) => hasPotentialQuerySource(row.source))) {
                return Promise.resolve(true);
            }
            const queuePrefix = sessionClioQueuedQueryId('');
            const currentItemId = input.queryId.startsWith(queuePrefix)
                ? input.queryId.slice(queuePrefix.length)
                : undefined;
            const queueSources = db
                .selectDistinct({ source: queueItems.source })
                .from(queueItems)
                .where(and(queueSessionFilter(input.sessionId), currentItemId ? ne(queueItems.itemId, currentItemId) : undefined))
                .all();
            if (queueSources.some((row) => hasPotentialQuerySource(row.source))) {
                return Promise.resolve(true);
            }
            const previousTurns = db
                .selectDistinct({
                metadata: turnIngress.inputMetadataJson,
                source: turnIngress.claimSource,
            })
                .from(turnIngress)
                .where(and(eq(turnIngress.sessionId, input.sessionId), ne(turnIngress.busyReason, 'compaction'), turnId ? ne(turnIngress.turnId, turnId) : undefined))
                .all();
            return Promise.resolve(previousTurns.some(hasPotentialTurnQuery));
        },
    };
}
function hasPotentialQuerySource(source) {
    return (typeof source !== 'string' || !source.trim() || classifySessionClioSource(source) !== 'internal');
}
function hasPotentialTurnQuery(turn) {
    const metadata = JSON.parse(turn.metadata);
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw new Error('Unverifiable Clio turn admission metadata');
    }
    if (Reflect.get(metadata, 'hasContent') === false)
        return false;
    return hasPotentialQuerySource(Reflect.get(metadata, 'source') ?? turn.source);
}
/**
 * Reads a finished turn's retained, safety-approved, user-visible answer.
 *
 * Durable Message rows are the only safety-approved surface: a frame reaches
 * them exclusively through the output-safety writer. Rows stamped
 * `safety_review_unknown` never completed review and are therefore excluded, and
 * the Stop-hook `lastAssistantMessage` — raw pre-safety text — is never a source.
 *
 * The answer is the trailing run of approved assistant rows that issued no tool
 * calls: everything the agent said after its last tool interaction, and nothing
 * from mid-turn narration. Product metadata rows are stepped over rather than
 * treated as that boundary — a turn routinely closes with one, because plugin
 * Stop-hook runtime warnings are committed after the model's last text — and
 * they never join the answer either, whatever role they carry.
 */
/**
 * Closing tool calls that Bunny routinely runs *after* emitting its visible
 * `MsgType.AgentContent` reply (e.g. writing space context or ending the turn).
 * Stepping past these only before any answer row has been collected recovers
 * the visible reply without pulling in mid-turn narration from ordinary tools.
 */
const BUNNY_TRAILING_CLOSING_TOOLS = new Set([
    'mavis',
    'bunny_task_space_context_write',
    'ask_user',
]);
export function createSessionClioFinalAnswerPort(options) {
    return {
        read: async (input) => {
            const rows = await options.messages.listTurn(input.sessionId, input.turnId);
            const answer = [];
            for (let index = rows.length - 1; index >= 0; index -= 1) {
                const row = rows[index];
                if (!row)
                    break;
                if (Reflect.get(row, 'msg_type') === MsgType.SystemEvent)
                    continue;
                if (answer.length === 0) {
                    const wrapUp = extractWrapUpClosingAnswer(row);
                    if (wrapUp)
                        return wrapUp;
                    if (isSkippableTrailingAssistantRow(row))
                        continue;
                }
                if (!isApprovedAssistantAnswer(row))
                    break;
                answer.unshift(row);
            }
            if (answer.length > 0) {
                return {
                    text: answer.map(assistantBody).join('\n\n'),
                    messageIds: answer.flatMap((row) => (typeof row.msg_id === 'string' ? [row.msg_id] : [])),
                };
            }
            return extractSendToUserAnswer(rows);
        },
    };
}
function extractWrapUpClosingAnswer(row) {
    if (!isApprovedAssistantRow(row))
        return undefined;
    const toolCalls = Reflect.get(row, 'tool_calls');
    if (!Array.isArray(toolCalls) || toolCalls.length === 0)
        return undefined;
    if (!toolCalls.every(isWrapUpToolCall))
        return undefined;
    const messageIds = typeof row.msg_id === 'string' ? [row.msg_id] : [];
    const body = assistantBody(row);
    if (body.trim().length > 0)
        return { text: body, messageIds };
    const text = extractWrapUpArgsText(toolCalls);
    return text.length > 0 ? { text, messageIds } : undefined;
}
function isWrapUpToolCall(call) {
    return call !== null && typeof call === 'object' && Reflect.get(call, 'tool_name') === 'wrap_up';
}
function extractWrapUpArgsText(toolCalls) {
    const texts = [];
    for (const call of toolCalls) {
        const rawArgs = Reflect.get(call, 'tool_call_args') ??
            Reflect.get(call, 'tool_call_args_delta');
        const record = parseSendToUserArgs(rawArgs);
        if (!record)
            continue;
        pushNonEmptyString(texts, record.recap);
        pushNonEmptyString(texts, record.ask);
    }
    return texts.join('\n\n');
}
function pushNonEmptyString(target, value) {
    if (typeof value === 'string' && value.trim().length > 0)
        target.push(value);
}
function isSkippableTrailingAssistantRow(row) {
    if (!isApprovedAssistantRow(row))
        return false;
    const toolCalls = Reflect.get(row, 'tool_calls');
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
        return assistantBody(row).trim().length === 0;
    }
    return toolCalls.every((call) => Boolean(call) &&
        typeof call === 'object' &&
        typeof Reflect.get(call, 'tool_name') === 'string' &&
        BUNNY_TRAILING_CLOSING_TOOLS.has(Reflect.get(call, 'tool_name')));
}
function isApprovedAssistantRow(row) {
    if (row.role !== Role.Assistant)
        return false;
    if (row.kind !== undefined)
        return false;
    if (isAbandonedStreamClosingMessage(row))
        return false;
    if (Reflect.get(row, 'safety_review_unknown') === true)
        return false;
    return true;
}
function isApprovedAssistantAnswer(row) {
    if (!isApprovedAssistantRow(row))
        return false;
    const toolCalls = Reflect.get(row, 'tool_calls');
    if (Array.isArray(toolCalls) && toolCalls.length > 0)
        return false;
    return assistantBody(row).trim().length > 0;
}
function extractSendToUserAnswer(rows) {
    const texts = [];
    const messageIds = [];
    for (const row of rows) {
        if (!isApprovedAssistantRow(row))
            continue;
        const rowTexts = extractSendToUserRowTexts(row);
        if (rowTexts.length === 0)
            continue;
        texts.push(...rowTexts);
        if (typeof row.msg_id === 'string')
            messageIds.push(row.msg_id);
    }
    return { text: texts.join('\n\n'), messageIds };
}
function extractSendToUserRowTexts(row) {
    const toolCalls = Reflect.get(row, 'tool_calls');
    if (!Array.isArray(toolCalls))
        return [];
    const texts = [];
    for (const call of toolCalls) {
        if (!call || typeof call !== 'object')
            continue;
        if (Reflect.get(call, 'tool_name') !== 'send_to_user')
            continue;
        const rawArgs = Reflect.get(call, 'tool_call_args') ?? Reflect.get(call, 'tool_call_args_delta');
        const record = parseSendToUserArgs(rawArgs);
        if (record)
            texts.push(...extractSendToUserFieldTexts(record));
    }
    return texts;
}
function parseSendToUserArgs(rawArgs) {
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        return rawArgs;
    }
    if (typeof rawArgs !== 'string' || rawArgs.trim().length === 0)
        return undefined;
    try {
        const parsed = JSON.parse(rawArgs);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : undefined;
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
function assistantBody(row) {
    const body = row.msg_content ?? row.msgContent ?? row.content;
    return typeof body === 'string' ? body : '';
}
export const DESKTOP_CLIO_CAPTURE_ORIGIN = EvalCaptureOrigin.LocalPi;
//# sourceMappingURL=adapters.js.map