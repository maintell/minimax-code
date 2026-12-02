/**
 * Was this row skipped because a new user message ended the sync wait?
 *
 * `dismissedAt` alone cannot answer that: a desktop manual skip and an async
 * card whose countdown reached zero write the same field and must keep their IM
 * surface answerable, while an interrupted ask must not — the user already moved
 * on in that chat. So the committed event has to name the reason.
 *
 * Only meaningful together with `dismissedAt`: a reason without a recorded skip
 * describes nothing.
 */
export function isQuestionnaireInterruptedByNewMessage(state, dismissReason) {
    return state.dismissedAt !== undefined && dismissReason === 'new_message';
}
/**
 * True when an accepted reply left the questionnaire still answerable.
 *
 * The single predicate the three transports share, so "all steps skipped"
 * cannot mean "close the entry" on one platform and "keep it" on another.
 */
export function acceptedReplyKeepsAnswerEntry(outcome) {
    if (outcome.status !== 'accepted')
        return false;
    if (!outcome.state)
        return false;
    return outcome.state.status === 'pending';
}
/** The adapter's questionnaire hit for a reply parsed out of chat text. */
export function chatTextQuestionnaireReply(ctx, reply) {
    return { ctx, reply, fromChatText: true };
}
/**
 * Chat text that only looked like an answer to a questionnaire that no longer
 * waits (answered on Desktop, dismissed, expired) is the user talking to the
 * Agent; consuming it would drop it with no reply. True when the runner must
 * hand it on as an ordinary message. The answer entry usually closes first,
 * when the committed state reaches the adapter; this covers a reply that was
 * read before that state arrived.
 */
export function isRejectedChatText(result, outcome) {
    return result.fromChatText === true && outcome.status === 'terminal';
}
//# sourceMappingURL=questionnaire-contracts.js.map