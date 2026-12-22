import { createHash } from 'node:crypto';
const USER_MESSAGE_ID_PREFIX = 'msg-user-v1-';
const USER_MESSAGE_ID_RE = /^msg-user-v1-[A-Za-z0-9_-]+$/;
export function createUserMessageId(input) {
    if (!input.sessionId)
        throw new Error('sessionId is required');
    if (!input.messageKey)
        throw new Error('messageKey is required');
    const digest = createHash('sha256')
        .update(input.sessionId)
        .update('\0')
        .update(input.messageKey)
        .digest('base64url');
    return `${USER_MESSAGE_ID_PREFIX}${digest}`;
}
export function parseUserMessageId(value) {
    return typeof value === 'string' && USER_MESSAGE_ID_RE.test(value)
        ? value
        : undefined;
}
export function isUserMessageId(value) {
    return parseUserMessageId(value) !== undefined;
}
export function isSpecialDisplayMessageRow(message) {
    return ((typeof message.kind === 'string' && message.kind.length > 0) ||
        (typeof message.displayKind === 'string' && message.displayKind.length > 0) ||
        message.delivered_as !== undefined);
}
export function isSettledCompactionDisplayRow(message) {
    return (message.kind === 'compaction' &&
        message.delivered_as === undefined &&
        message.source !== 'optimistic' &&
        message.source !== 'streaming' &&
        message.source !== 'error');
}
export function isInvalidForkAssistantDisplayRow(message) {
    return (message.source === 'optimistic' ||
        message.source === 'error' ||
        message.source === 'turn-preparation' ||
        message.finish_reason === 'error' ||
        message.finishReason === 'error' ||
        (typeof message.preparation_error === 'object' && message.preparation_error !== null));
}
//# sourceMappingURL=user-message-id.js.map