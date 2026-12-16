import { turnRowFacts } from '../../service/channel-system/index.js';
/**
 * The fields of a committed row's raw record the reply collector reads: its identity and role, its
 * text and where it came from, its tool calls, its kind, and the finish reason and usage that tell
 * an abandoned attempt. Everything else (a user row's source with its chat address and token, for
 * one) stays out of the store.
 */
const RAW_FIELDS = [
    'msg_id',
    'role',
    'msg_content',
    'msg_content_source',
    'thinking_content',
    'tool_calls',
    'kind',
    'finish_reason',
    'finishReason',
    'usage',
];
/** The facts of {@link ChannelTurnRowFacts} an end record keeps; `sentBack` is kept apart. */
const ROW_FACT_KEYS = ['answered', 'files', 'words', 'concluded', 'outcome'];
const ADDRESS_FIELDS = ['platform', 'chatType', 'chatId', 'senderId', 'clientName'];
/**
 * A Turn's reply facts as its end record keeps them (6.1, 6.6): what the final reply rules read
 * from its rows (`rows`, so that deciding the reply reads no tool call), the rows the reply is
 * composed from, and the address without its WeChat context token, which a sensitive store must
 * not hold; the record names it by `contextTokenKey` and the token is returned to be kept in
 * memory.
 */
export function storedReplyFacts(facts, tokenKey) {
    const { route } = facts;
    const contextToken = route?.address.contextToken;
    const stored = {
        end: { ...facts.end },
        ...(route ? { route: storedRoute(route, contextToken ? tokenKey : undefined) } : {}),
        ...(facts.missing ? { missing: [...facts.missing] } : {}),
        ...(facts.messages ? { messages: facts.messages.map(storedMessage) } : {}),
        rows: facts.rows ?? turnRowFacts(facts),
        ...(facts.startedAt !== undefined ? { startedAt: facts.startedAt } : {}),
        ...(facts.workspaceDir !== undefined ? { workspaceDir: facts.workspaceDir } : {}),
        ...(facts.unreadable !== undefined ? { unreadable: facts.unreadable } : {}),
    };
    return { facts: stored, ...(contextToken ? { contextToken } : {}) };
}
/**
 * The reply facts an end record keeps, with the context token put back; undefined when the record
 * holds none, holds them in a shape this build does not know, or names a token this process no
 * longer has. The Turn is then sent by its rows.
 */
export function replyFactsOf(value, end, contextToken) {
    if (!isRecord(value))
        return undefined;
    const route = routeOf(value['route'], contextToken);
    const messages = messagesOf(value['messages']);
    if (route === null || messages === null)
        return undefined;
    const rows = rowsOf(value['rows']);
    return {
        end,
        ...(route ? { route } : {}),
        ...(messages ? { messages } : {}),
        ...(rows ? { rows } : {}),
        ...optionalFacts(value),
    };
}
/** The stored facts name a context token: their address cannot be sent to without it. */
export function replyNeedsToken(value) {
    return recordOf(recordOf(value)['route'])['contextTokenKey'] !== undefined;
}
/** The stored rows; undefined for none, null for a shape this build does not know. */
function messagesOf(value) {
    if (value === undefined)
        return undefined;
    return Array.isArray(value) && value.every(isRecord)
        ? value
        : null;
}
function optionalFacts(stored) {
    const missing = stringsOf(stored['missing']);
    const startedAt = stored['startedAt'];
    const workspaceDir = stored['workspaceDir'];
    const unreadable = stored['unreadable'];
    return {
        ...(missing ? { missing } : {}),
        ...(typeof startedAt === 'number' ? { startedAt } : {}),
        ...(typeof workspaceDir === 'string' ? { workspaceDir } : {}),
        ...(typeof unreadable === 'string' ? { unreadable } : {}),
    };
}
function storedRoute(route, tokenKey) {
    const address = Object.fromEntries(Object.entries(route.address).filter(([field]) => field !== 'contextToken'));
    const { reportedTaskIds, ...rest } = route;
    return {
        ...rest,
        address,
        ...(reportedTaskIds ? { reportedTaskIds: [...reportedTaskIds] } : {}),
        ...(tokenKey ? { contextTokenKey: tokenKey } : {}),
    };
}
/**
 * A row as the chat transport composes the reply from it. Its tool calls stay: the reply's tool
 * summary and its text-less fallback name each call's target and quote its result, as before;
 * the rules that decide whether the reply goes out read {@link turnRowFacts} instead (6.1).
 */
function storedMessage(message) {
    const raw = message.raw ?? {};
    const kept = Object.fromEntries(RAW_FIELDS.filter((field) => raw[field] !== undefined).map((field) => [field, raw[field]]));
    return {
        ...(message.msgId !== undefined ? { msgId: message.msgId } : {}),
        ...(message.role !== undefined ? { role: message.role } : {}),
        ...(message.text !== undefined ? { text: message.text } : {}),
        ...(message.thinking !== undefined ? { thinking: message.thinking } : {}),
        ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
        ...(message.kind !== undefined ? { kind: message.kind } : {}),
        raw: kept,
    };
}
/** The rows' decision facts as the record kept them; undefined for a record written without. */
function rowsOf(value) {
    if (!isRecord(value))
        return undefined;
    if (!ROW_FACT_KEYS.every((key) => typeof value[key] === 'boolean'))
        return undefined;
    const sentBack = value['sentBack'];
    if (sentBack !== 'all' && !stringsOf(sentBack))
        return undefined;
    return {
        answered: value['answered'] === true,
        files: value['files'] === true,
        words: value['words'] === true,
        concluded: value['concluded'] === true,
        outcome: value['outcome'] === true,
        sentBack: sentBack === 'all' ? 'all' : sentBack,
    };
}
/** The stored route; undefined for none, null for one this build cannot send by. */
function routeOf(value, contextToken) {
    if (value === undefined)
        return undefined;
    const route = recordOf(value);
    const address = recordOf(route['address']);
    if (!ADDRESS_FIELDS.every((field) => typeof address[field] === 'string'))
        return null;
    const tokenKey = route['contextTokenKey'];
    if (tokenKey !== undefined && !contextToken)
        return null;
    const full = { ...address, ...(tokenKey !== undefined ? { contextToken } : {}) };
    if (route['kind'] === 'channel')
        return { kind: 'channel', address: full };
    const scope = route['replyScope'];
    if (route['kind'] !== 'outbound' || (scope !== 'turn' && scope !== 'background'))
        return null;
    return {
        kind: 'outbound',
        address: full,
        requiresConclusion: route['requiresConclusion'] === true,
        reportsTask: route['reportsTask'] === true,
        retriedOnFailure: route['retriedOnFailure'] === true,
        ...reportedTaskIdsOf(route['reportedTaskIds']),
        replyScope: scope,
    };
}
/** The stored reported-task ids as a set; none when the record lists none. */
function reportedTaskIdsOf(value) {
    const ids = stringsOf(value);
    return ids?.length ? { reportedTaskIds: new Set(ids) } : {};
}
function stringsOf(value) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string')
        ? value
        : undefined;
}
function recordOf(value) {
    return isRecord(value) ? value : {};
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=bunny-im-reply-facts.js.map