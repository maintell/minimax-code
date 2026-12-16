/**
 * Where the first step of a fork lives: the user's next message after the fork point, and the
 * first recorded model call of the turn that answered it. Pure functions over display messages
 * and recorded calls.
 */
import { messageText, opensRound } from '../bunny-shadow/index.js';
/** Same rule as the shadow scripts: drop the "turn_" prefix and any ":suffix". */
function normalizeTurnId(turnId) {
    if (typeof turnId !== 'string')
        return '';
    return turnId.replace(/^turn_/u, '').replace(/:.*$/u, '');
}
/**
 * The user's next message after `forkAfterMsgId`; null when nobody wrote after it yet,
 * undefined when the fork message is not in `messages`.
 */
export function nextUserMessage(messages, forkAfterMsgId) {
    const at = messages.findIndex((message) => message.msg_id === forkAfterMsgId);
    if (at < 0)
        return undefined;
    const next = messages.slice(at + 1).find(opensRound);
    if (!next)
        return null;
    const atMs = next.created_at ?? next.timestamp;
    return {
        msgId: typeof next.msg_id === 'string' ? next.msg_id : '',
        text: messageText(next).trim(),
        turnId: normalizeTurnId(next.turn_id ?? next.turnId),
        ...(typeof atMs === 'number' ? { atMs } : {}),
    };
}
/**
 * The call that answered `next`: the first call of its turn started at or after the message
 * (a message that joined a running turn is answered by a later call of that turn), else the
 * turn's first call; without a turn id, the first call started at or after the message.
 */
export function answeringCall(calls, next) {
    const sorted = [...calls].sort((a, b) => a.startedAtMs - b.startedAtMs);
    const after = (call) => next.atMs === undefined || call.startedAtMs >= next.atMs;
    if (next.turnId) {
        const inTurn = sorted.filter((call) => normalizeTurnId(call.turnId) === next.turnId);
        if (inTurn.length)
            return inTurn.find(after) ?? inTurn[0];
    }
    return next.atMs === undefined ? undefined : sorted.find(after);
}
//# sourceMappingURL=locate.js.map