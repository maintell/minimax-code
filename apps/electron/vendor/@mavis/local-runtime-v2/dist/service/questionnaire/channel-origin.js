/**
 * Blank and absent thread ids are the parent chat, and surrounding whitespace is
 * not part of a thread id.
 *
 * This is the in-process form of the ONE reply-target rule. The same
 * normalization runs in the channel layer's `questionnaireReplyTargetOf` /
 * `questionnaireReplyTargetKey` (the in-memory entry bookkeeping) and in SQL for
 * the persisted lookup (`ORIGIN_CHANNEL_TARGET_MATCH_SQL`, which additionally
 * applies the row codec's string-only rule), so none of them can disagree about
 * whether two asks share a reply target.
 */
function normalizedThreadId(threadId) {
    const trimmed = threadId?.trim();
    return trimmed || undefined;
}
/** Same reply target: same platform, client, chat and thread. */
export function isSameQuestionnaireReplyTarget(left, right) {
    return (left.platform === right.platform &&
        left.clientName === right.clientName &&
        left.chatId === right.chatId &&
        normalizedThreadId(left.threadId) === normalizedThreadId(right.threadId));
}
//# sourceMappingURL=channel-origin.js.map