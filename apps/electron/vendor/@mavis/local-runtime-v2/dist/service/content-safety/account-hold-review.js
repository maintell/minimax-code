import { logger } from '@mavis/shared/local-runtime-logging';
import { incrementMetric } from '@mavis/shared/local-runtime-logging/metric-registry';
import { SAFETY_SCENE, } from '@mavis/shared/local-runtime-safety';
import { SAFETY_CHECK_V2_SCENE } from '@mavis/shared/safety-check-v2';
/**
 * Account-hold instrumentation for the content-safety entry: one counter and
 * one content-free log line per settled review, plus the remote switch that
 * lets a held account skip reviews locally.
 *
 * None of it applies without a confirmed hold. `isAccountHoldActive` reads the
 * in-memory flag only — it never queries the status endpoint — and an account
 * without a hold is neither counted nor switched.
 */
/** V1 wire scenes the metric names; every other scene stays unlabelled. */
const V1_REVIEW_SCENES = {
    [SAFETY_SCENE.UserInput]: 'user_input',
    [SAFETY_SCENE.ConfigField]: 'config_text',
    [SAFETY_SCENE.AgentConfigName]: 'agent_name',
    [SAFETY_SCENE.AgentConfigAvatar]: 'agent_avatar',
    [SAFETY_SCENE.CronTitle]: 'cron_title',
    [SAFETY_SCENE.ProjectName]: 'project_name',
};
/** V2 wire scenes the metric names; every other scene stays unlabelled. */
const V2_REVIEW_SCENES = {
    [SAFETY_CHECK_V2_SCENE.AgentConfigName]: 'agent_name',
    [SAFETY_CHECK_V2_SCENE.AgentConfigAvatar]: 'agent_avatar',
    [SAFETY_CHECK_V2_SCENE.CronTitle]: 'cron_title',
    [SAFETY_CHECK_V2_SCENE.ProjectName]: 'project_name',
    [SAFETY_CHECK_V2_SCENE.CustomInstructions]: 'settings_text',
    [SAFETY_CHECK_V2_SCENE.UserProfile]: 'settings_text',
    [SAFETY_CHECK_V2_SCENE.HookConfig]: 'settings_text',
    [SAFETY_CHECK_V2_SCENE.CodeReviewRules]: 'settings_text',
    [SAFETY_CHECK_V2_SCENE.MiniAppRequirements]: 'settings_text',
    [SAFETY_CHECK_V2_SCENE.InterfaceImage]: 'image',
    [SAFETY_CHECK_V2_SCENE.UserAvatar]: 'image',
    [SAFETY_CHECK_V2_SCENE.GeneratedImage]: 'image',
    [SAFETY_CHECK_V2_SCENE.UserUploadImage]: 'image',
};
/** The metric scene of a V1 review, or `undefined` when the scene names none. */
export function accountHoldReviewSceneOf(scene) {
    return V1_REVIEW_SCENES[scene];
}
/** The metric scene of a V2 review, or `undefined` when the scene names none. */
export function accountHoldReviewSceneOfV2(scene) {
    return V2_REVIEW_SCENES[scene];
}
/**
 * A `pass: false` is a policy block only when the reviewer actually rejected
 * the content; every other failure kind (`local_error`, `auth_error`,
 * `api_error`, or none at all) left the review without a verdict. That is the
 * same split the local `/content` route already draws between its 42201 policy
 * code and its 50402 unavailable code.
 */
export function accountHoldReviewResultOf(result) {
    if (result.pass)
        return 'pass';
    return result.errorKind === 'rejected' ? 'block' : 'unavailable';
}
/** V2 verdicts allow / reject / guide / replace; only `allow` may be persisted. */
export function accountHoldReviewResultOfV2(result) {
    return result.action === 'allow' ? 'pass' : 'block';
}
export function createAccountHoldReviewGate(deps) {
    return {
        isHeld: () => {
            try {
                return deps.isAccountHoldActive?.() === true;
            }
            catch {
                // A hold reader that throws must never change what a review does.
                return false;
            }
        },
        skipsReview: () => {
            try {
                return deps.getAccountHoldPolicy?.()?.contentReviewEnabled === false;
            }
            catch {
                // An unreadable policy means "not configured": reviews run as they do today.
                return false;
            }
        },
        record: ({ held, scene, result }) => {
            if (!held)
                return;
            incrementMetric(deps.metrics, 'account_hold_content_review_total', 1, { scene, result });
            logger.info({ scene, result }, '[content-safety] account hold review');
        },
    };
}
//# sourceMappingURL=account-hold-review.js.map