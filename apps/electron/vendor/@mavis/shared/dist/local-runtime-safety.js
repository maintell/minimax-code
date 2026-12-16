export const SAFETY_SCENE = {
    MessageOutput: 1,
    StreamChunk: 2,
    ThinkingContent: 3,
    ConfigField: 205,
    // Semantic intents; transport maps these to independent V2 wire codes.
    AgentConfigName: 'agent-config-name',
    AgentConfigAvatar: 'agent-config-avatar',
    CronTitle: 'cron-title',
    ProjectName: 'project-name',
    /**
     * Text Bunny writes into its own durable state. It is reviewed before the write, never after:
     * once stored it is replayed into every later turn's prompt, so a verdict that only arrives at
     * injection time leaves nobody able to rewrite it. Each write source has its own scene, and the
     * transport maps each to a V2 code per field: 223/224 for an item's name and goal, 227 onwards
     * for the rest.
     */
    /** The working-state ledger: Bunny's working_state writes and compactor writes. */
    BunnyLedgerText: 'bunny-ledger-text',
    /** A space's context.md, written by Bunny or by space tidying. */
    BunnySpaceContext: 'bunny-space-context',
    /** An item's name and goal when Bunny creates or edits the item; same codes as the dialog. */
    BunnyItemName: 'bunny-item-name',
    BunnyItemGoal: 'bunny-item-goal',
    /** A dispatched task's title, content, done_when and user_words. */
    BunnyTaskDispatch: 'bunny-task-dispatch',
    /** The closing summary Bunny writes for a task. */
    BunnyTaskSummary: 'bunny-task-summary',
    /** The reason Bunny gives when cancelling a task. */
    BunnyTaskCancelReason: 'bunny-task-cancel-reason',
    /** The report summary stored from a task's report. */
    BunnyTaskReport: 'bunny-task-report',
    /** A review verdict's summary, raw text and evidence. */
    BunnyReviewConclusion: 'bunny-review-conclusion',
    UserInput: 300,
};
/**
 * `scene` label values of `account_hold_content_review_total`. A closed set: the
 * metric registry enumerates them, so an unlisted value fails to compile.
 */
export const ACCOUNT_HOLD_REVIEW_SCENES = [
    'user_input',
    'config_text',
    'agent_name',
    'agent_avatar',
    'cron_title',
    'project_name',
    'settings_text',
    'image',
    'other',
];
/** `result` label values of `account_hold_content_review_total`. */
export const ACCOUNT_HOLD_REVIEW_RESULTS = ['pass', 'block', 'unavailable', 'skipped'];
/** Whether a caller-supplied value names a scene the metric accepts. */
export function isAccountHoldReviewScene(value) {
    return (typeof value === 'string' && ACCOUNT_HOLD_REVIEW_SCENES.includes(value));
}
export function reviewBlocks(result) {
    return !result.pass && result.errorKind !== 'api_error';
}
/**
 * Dialog review (user input, assistant output, thinking) fails closed: a review that
 * gave no verdict blocks like a rejection, `api_error` included. Other callers keep
 * `reviewBlocks`.
 */
export function dialogReviewBlocks(result) {
    return !result.pass;
}
/** The review service gave no verdict: transport, auth or gateway failure. */
export function dialogReviewUnavailable(result) {
    return (!result.pass &&
        (result.errorKind === 'local_error' ||
            result.errorKind === 'auth_error' ||
            result.errorKind === 'api_error'));
}
export function createDeferredContentSafetyCapability() {
    let current;
    const requireOwner = () => {
        if (!current)
            throw new Error('Content safety owner is not initialized');
        return current;
    };
    return {
        capability: {
            review: async (...args) => {
                if (!current)
                    return { pass: false, errorKind: 'local_error' };
                return current.review(...args);
            },
            reviewText: async (input, sceneHint) => current
                ? // Forward the hint only when there is one: a caller that passes none must
                    // see the owner's arity unchanged.
                    sceneHint === undefined
                        ? current.reviewText(input)
                        : current.reviewText(input, sceneHint)
                : { pass: false, errorKind: 'local_error' },
            reviewV2: async (input) => requireOwner().reviewV2(input),
        },
        bind: (owner) => {
            if (current)
                throw new Error('Content safety owner already bound');
            current = owner;
            return () => {
                if (current === owner)
                    current = undefined;
            };
        },
    };
}
//# sourceMappingURL=local-runtime-safety.js.map