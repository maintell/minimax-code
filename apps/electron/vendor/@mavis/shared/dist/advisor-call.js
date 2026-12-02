/**
 * Timing of one advisor consultation, and the interval of proactive reviews. The runtime enforces
 * them; Desktop and the TUI use the same values to tell the user how long a call may still take
 * and which intervals the settings accept.
 */
/** Limit on one whole advisor call; past it the call returns `timed_out` and the Turn goes on. */
export const ADVISOR_CALL_TIMEOUT_MS = 5 * 60_000;
/**
 * Consultation outcomes in which the advisor answered: its advice reached the main model, or a
 * proactive review found nothing to add (`no_concerns`, a row outcome only). The runtime decides
 * a review row's failure from it and analytics count answered consultations with it, so a new
 * answering outcome is added once here.
 */
export const ADVISOR_ANSWERED_OUTCOMES = new Set([
    'advice',
    'truncated',
    'no_concerns',
]);
export function isAdvisorAnsweredOutcome(outcome) {
    return typeof outcome === 'string' && ADVISOR_ANSWERED_OUTCOMES.has(outcome);
}
/**
 * How long a call runs before clients show its elapsed time. About the median call in the advisor
 * evaluation (p50 16s over 932 calls that returned advice), so most calls never show a clock.
 */
export const ADVISOR_ELAPSED_REVEAL_MS = 15_000;
/**
 * How long a call runs before clients also state the limit and how to interrupt it. About the p90
 * call in the same evaluation (34s), so only the slow tail sees it.
 */
export const ADVISOR_LIMIT_HINT_MS = 35_000;
/**
 * How a proactive review opens in the conversation: the hidden message of a mid-work review and
 * the follow-up of a review before delivery both start with it. Read wherever user-role text must
 * be told apart from what the user wrote (the next-message suggestion, the advisor transcript).
 */
export const ADVISOR_REVIEW_OPENING_TAG = '<advisor-review>';
/** Closes what {@link ADVISOR_REVIEW_OPENING_TAG} opens. */
export const ADVISOR_REVIEW_CLOSING_TAG = '</advisor-review>';
/**
 * Whether user-role content is or carries a proactive advisor review: one of its text blocks starts
 * with {@link ADVISOR_REVIEW_OPENING_TAG}, as the runtime writes it. A review before delivery can
 * share its follow-up message with another hook's prompt, each in its own block, so any block
 * counts. String content counts as one text block. Every reader of user-role text uses this one
 * test, so they all agree on a review.
 */
export function isAdvisorReviewUserContent(content) {
    const blocks = Array.isArray(content)
        ? content
        : [{ type: 'text', text: content }];
    return blocks.some((block) => {
        if (!block || typeof block !== 'object')
            return false;
        const { type, text } = block;
        return (type === 'text' && typeof text === 'string' && text.startsWith(ADVISOR_REVIEW_OPENING_TAG));
    });
}
/** Steps between proactive reviews when the user picked the mode without an interval. */
export const ADVISOR_REVIEW_DEFAULT_EVERY_STEPS = 10;
/** Upper bound of `advisor.reviewEverySteps`; a larger value is read as the default. */
export const ADVISOR_REVIEW_MAX_EVERY_STEPS = 1_000;
/** Whether a value is an interval `advisor.reviewEverySteps` accepts: a whole number of steps. */
export function isAdvisorReviewEverySteps(value) {
    return (Number.isSafeInteger(value) &&
        value >= 1 &&
        value <= ADVISOR_REVIEW_MAX_EVERY_STEPS);
}
//# sourceMappingURL=advisor-call.js.map