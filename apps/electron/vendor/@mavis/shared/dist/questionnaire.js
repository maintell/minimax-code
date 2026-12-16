/** Browser handoff confirms one released page with a single done-or-cancel choice. */
export function hasBrowserHandoffConfirmation(steps = []) {
    const [step] = steps;
    return (steps.length === 1 &&
        step?.selectionMode === 'single' &&
        step.options.length === 2 &&
        step.options.some(({ id }) => id === 'done') &&
        step.options.some(({ id }) => id === 'cancel'));
}
/** Shared expiry window for pending Questionnaire requests and Plan lifecycle fences. */
export const QUESTIONNAIRE_TTL_MS = 24 * 60 * 60 * 1000;
/** Card reply contract: one answer `{ stepId: STEP_ID, selectedOptionIds: [READY_OPTION_ID] }`. */
export const PLUGIN_PREPARATION_STEP_ID = 'plugin-preparation';
export const PLUGIN_PREPARATION_READY_OPTION_ID = 'ready';
/**
 * Official plugin readiness shared by Runtime discovery/verification and the
 * preparation UI. An app needs connection unless its status is `connected`;
 * without `requiredApps`, apps missing from the detail also need connection.
 */
export function getPluginPreparationReadiness(detail, requiredApps) {
    if (!detail.summary.installExists)
        return 'needs-install';
    if (!detail.summary.enabled)
        return 'needs-enable';
    if (!requiredApps && detail.apps.length < detail.summary.capabilities.appCount) {
        return 'needs-app-connection';
    }
    const apps = requiredApps
        ? requiredApps.map((provider) => detail.apps.find((app) => app.provider === provider))
        : detail.apps;
    return apps.some((app) => app?.status !== 'connected') ? 'needs-app-connection' : 'ready';
}
/**
 * Steering producer id for an AskUser v2 answer steered into a running Turn.
 * It is machine delivery (never counts as new user input), but the answer is
 * an already-persisted user decision, so Turn teardown must keep it instead of
 * dropping it like other machine steering.
 */
export const QUESTIONNAIRE_ANSWER_STEERING_PRODUCER = 'questionnaire-reply';
/** 任何问卷回答的 origin，不管问卷是做什么用的。 */
export function isQuestionnaireResponseOrigin(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    return value.kind === 'questionnaire-response';
}
/** 消息正文是问卷回答，而不是用户打的字。 */
export function isQuestionnaireResponseText(content) {
    return /<questionnaire-response\b/u.test(content);
}
export function isOrdinaryQuestionnaireResponseOrigin(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const origin = value;
    const keys = Object.keys(origin);
    const validKeyCount = keys.length === 4 ||
        (keys.length === 5 &&
            typeof origin.continuedFromTurnId === 'string' &&
            origin.continuedFromTurnId.length > 0);
    return (origin.kind === 'questionnaire-response' &&
        typeof origin.requestId === 'string' &&
        origin.requestId.length > 0 &&
        origin.mode === 'questionnaire' &&
        origin.purpose === 'ordinary' &&
        validKeyCount);
}
/** Match the chat attachment budget; bound decoded pixels before image preprocessing. */
export const QUESTIONNAIRE_CONTEXT_IMAGE_LIMITS = {
    count: 10,
    bytes: 100 * 1024 * 1024,
    pixels: 40_000_000,
};
/** The literal placeholder enforced for every step's Others input. */
export const ASK_OTHER_PLACEHOLDER = 'Others...';
/**
 * Tool name registered for the Mavis-owned `ask_user` flow. The daemon
 * marks this name as an interactive tool so the permission engine returns
 * `behavior: 'ask'`, which the legacy local-runtime plugin translates into a
 * `<questionnaire-ask>` XML instruction for the LLM to emit.
 */
export const ASK_USER_TOOL_NAME = 'ask_user';
//# sourceMappingURL=questionnaire.js.map