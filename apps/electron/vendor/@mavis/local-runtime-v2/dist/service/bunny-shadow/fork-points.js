const PREVIEW_CHARS = 240;
const BEFORE_FORK_ROUNDS = 3;
const BEFORE_FORK_TEXT_CHARS = 4000;
const BEFORE_FORK_MAX_LINES = 40;
/**
 * Sources of user-role rows the runtime injects (task reports, cron, background tasks…): the user
 * did not say them, so they do not open a round. The UI's isBunnyUserInput
 * (packages/ui/src/components/bunny/messagePresentation.ts SYSTEM_INPUT_SOURCES) is the reference;
 * SYSTEM_USER_SOURCES in scripts/bunny-shadow/slice/common.mjs (slice export, the script's fork
 * points, the responder) holds the same values. Change all three together.
 */
const SYSTEM_USER_SOURCES = new Set([
    'communication',
    'cron',
    'cron-report',
    'background-task',
    'team-engine',
    'system',
    'greeting',
]);
/**
 * Fallback for a message without a source: the opening tags of runtime-written user rows. The
 * scripts use the same list (slice/common.mjs RUNTIME_USER_PREFIXES, isSystemUserRow).
 */
const RUNTIME_USER_PREFIXES = ['<task-report', '<system-reminder', '<assignment-'];
/** Plain text of a display message: msg_content, string content, or the text parts of a part list. */
export function messageText(message) {
    const { msg_content: msgContent, content, parts, text } = message;
    if (typeof msgContent === 'string')
        return msgContent;
    if (typeof content === 'string')
        return content;
    if (typeof text === 'string')
        return text;
    let list = [];
    if (Array.isArray(content))
        list = content;
    else if (Array.isArray(parts))
        list = parts;
    return list
        .map((part) => part && typeof part === 'object' && part.type === 'text'
        ? String(part.text ?? '')
        : '')
        .filter(Boolean)
        .join('\n');
}
/**
 * Whether a message is the user's own words and so opens a round: a user-role message whose
 * source is not a runtime injection; a message without a source falls back to its opening tag
 * (same rule as isTaskDelivery in scripts/bunny-shadow/responder/index.mjs). Fork points, the
 * conversation before a fork and the first step's next message all use this one rule.
 */
export function opensRound(message) {
    if (message.role !== 'user')
        return false;
    const { source } = message;
    if (typeof source === 'string' && source !== '')
        return !SYSTEM_USER_SOURCES.has(source);
    const text = messageText(message).trimStart();
    return !RUNTIME_USER_PREFIXES.some((prefix) => text.startsWith(prefix));
}
/**
 * One fork point per finished round: a round opens with a user message and ends with the last
 * message before the next user message (or the end of history). Rounds without a reply are skipped.
 */
export function forkPoints(messages) {
    const points = [];
    let round;
    const close = (next) => {
        const point = round ? roundPoint(round, next) : undefined;
        if (point)
            points.push(point);
    };
    for (const message of messages) {
        if (opensRound(message)) {
            close(message);
            round = { opener: message, last: message };
            continue;
        }
        if (!round)
            continue;
        round.last = message;
        if (message.role === 'assistant' && messageText(message).trim())
            round.lastAssistant = message;
    }
    close();
    return points;
}
/** The fork point a round closes into; undefined when the round has no reply with an id. */
function roundPoint(round, next) {
    const { opener, last, lastAssistant } = round;
    if (last === opener || typeof last.msg_id !== 'string' || !last.msg_id)
        return undefined;
    return {
        msgId: last.msg_id,
        ...definedFields({
            atMs: atMs(last),
            turnId: turnIdOf(last) ?? turnIdOf(opener),
            nextTurnId: next ? turnIdOf(next) : undefined,
        }),
        userText: messageText(opener).trim(),
        assistantPreview: lastAssistant
            ? messageText(lastAssistant).trim().slice(0, PREVIEW_CHARS)
            : '',
        ...definedFields({ nextUserText: next ? messageText(next).trim() || undefined : undefined }),
    };
}
/** The fields that have a value, so optional properties stay absent instead of undefined. */
function definedFields(fields) {
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
/**
 * The conversation up to and including the fork message, for the panel to show above the
 * versions: the user messages that opened the last few rounds and Bunny's visible replies.
 * Undefined when the message is not in this history.
 */
export function beforeFork(messages, forkAfterMsgId, rounds = BEFORE_FORK_ROUNDS) {
    const end = messages.findIndex((message) => message.msg_id === forkAfterMsgId);
    if (end < 0)
        return undefined;
    const lines = messages
        .slice(roundsStart(messages, end, rounds), end + 1)
        .flatMap((message) => conversationLine(message));
    const forkAtMs = atMs(messages[end]);
    return {
        lines: lines.slice(-BEFORE_FORK_MAX_LINES),
        ...(forkAtMs !== undefined ? { forkAtMs } : {}),
    };
}
/** Index of the message that opened the `rounds`-th round counting back from `end`. */
function roundsStart(messages, end, rounds) {
    let start = 0;
    let seen = 0;
    for (let index = end; index >= 0 && seen < rounds; index -= 1) {
        if (opensRound(messages[index])) {
            start = index;
            seen += 1;
        }
    }
    return start;
}
function lineRole(message) {
    if (opensRound(message))
        return 'user';
    return message.role === 'assistant' ? 'bunny' : undefined;
}
function conversationLine(message) {
    const role = lineRole(message);
    const text = messageText(message).trim();
    if (!role || !text || typeof message.msg_id !== 'string')
        return [];
    return [
        {
            msgId: message.msg_id,
            role,
            atMs: atMs(message) ?? 0,
            text: text.slice(0, BEFORE_FORK_TEXT_CHARS),
        },
    ];
}
function turnIdOf(message) {
    const meta = message.meta;
    const value = message.turnId ?? meta?.turnId;
    return typeof value === 'string' && value ? value : undefined;
}
/** Turn ids differ in form between messages and steps (`turn_` prefix, `:n` suffix). */
function sameTurn(a, b) {
    const norm = (id) => (id ?? '').replace(/^turn_/u, '').replace(/:.*$/u, '');
    return Boolean(norm(a)) && norm(a) === norm(b);
}
/**
 * The step snapshot a fork at this point starts from; same rule as pickForkStep in
 * scripts/bunny-shadow/slice/step-snapshot.mjs, which the light export uses:
 * 1. the `start` of the turn after the fork point (`nextTurnId`): the state the real turn
 *    answered from, the one the fork re-answers;
 * 2. else the `end` of the fork point's own turn (`turnId`).
 * Undefined when neither turn is kept.
 *
 * @internal Exported only for focused tests.
 */
export function pickForkSnapshot(steps, point) {
    const own = steps.filter((step) => step.sessionId === point.sessionId);
    const next = point.nextTurnId
        ? own.find((step) => step.start && sameTurn(step.turnId, point.nextTurnId))
        : undefined;
    if (next?.start)
        return snapshotRef(next, 'start', next.start.atMs);
    const same = point.turnId
        ? own.find((step) => step.end && sameTurn(step.turnId, point.turnId))
        : undefined;
    if (same?.end)
        return snapshotRef(same, 'end', same.end.atMs);
    return undefined;
}
function snapshotRef(step, phase, at) {
    return { stepId: step.stepId, phase, atMs: at, ...(step.turnId ? { turnId: step.turnId } : {}) };
}
/** Points with the snapshot each would fork from; points without one are left as they are. */
export function attachStepSnapshots(points, steps, sessionId) {
    return points.map((point) => {
        const snapshot = pickForkSnapshot(steps, { sessionId, ...point });
        return snapshot ? { ...point, snapshot } : point;
    });
}
function atMs(message) {
    const value = message.created_at ?? message.timestamp;
    return typeof value === 'number' ? value : undefined;
}
//# sourceMappingURL=fork-points.js.map