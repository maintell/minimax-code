/**
 * Allows `PreToolUse` `allow` to skip confirmation only for ordinary fallback
 * prompts outside mandatory side-session or human-only confirmation.
 */
export function preToolHookAllowsWithoutApproval(preToolPermission, decision, sideApprovalRequired) {
    if (sideApprovalRequired ||
        decision.askSource === 'side_session' ||
        decision.humanApprovalRequired === true) {
        return false;
    }
    return preToolPermission?.behavior === 'allow' && decision.hookAutoApprovalEligible === true;
}
/**
 * Evaluates whether a `PermissionRequest` Plugin Hook may auto-approve a prompt.
 *
 * Hard guards:
 * - Mandatory side-session confirmation (`sideApprovalRequired` or `askSource === 'side_session'`)
 *   and mandatory human confirmation (`humanApprovalRequired === true`) can never
 *   be bypassed by any Plugin Hook, including Codex `any_prompt`.
 * - Defense-in-depth against mixed-plugin merges: `any_prompt` (Codex-only,
 *   which forbids `updatedInput`/`updatedPermissions`) is rejected whenever
 *   `updatedInput` or `updatedPermissions` is present.
 */
export function canPluginAutoApprove(pluginDecision, productDecision, sideApprovalRequired) {
    if (pluginDecision.behavior !== 'allow')
        return false;
    if (sideApprovalRequired ||
        productDecision.askSource === 'side_session' ||
        productDecision.humanApprovalRequired === true) {
        return false;
    }
    if (pluginDecision.autoApproval === 'any_prompt' &&
        (pluginDecision.updatedInput !== undefined ||
            Boolean(pluginDecision.updatedPermissions?.length))) {
        return false;
    }
    if (pluginDecision.autoApproval === 'any_prompt')
        return true;
    return (pluginDecision.autoApproval === 'ordinary_only' &&
        productDecision.hookAutoApprovalEligible === true);
}
export function toPluginBlock(request, decision) {
    if (decision.terminateAgent === true) {
        return {
            block: true,
            reason: decision.reason ?? `Agent stopped by Plugin Hook for ${request.toolName}`,
            terminateAgent: true,
        };
    }
    return decision.behavior === 'deny'
        ? {
            block: true,
            reason: decision.reason ?? `Permission denied by Plugin Hook for ${request.toolName}`,
        }
        : undefined;
}
//# sourceMappingURL=permission-auto-approval.js.map