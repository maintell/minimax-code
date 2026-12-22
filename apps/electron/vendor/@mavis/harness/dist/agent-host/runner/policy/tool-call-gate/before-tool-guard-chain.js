import { markToolRejection } from '@mavis/agent-core/tools';
import { evaluateToolArgsReview, TOOL_CALL_ABORTED, TOOL_CALL_NOT_EXECUTED, } from '../../../safety/tool-stage-review.js';
import { evaluatePtcChildToolPolicy } from '../local-turn-tool-ptc-policy.js';
import { clearPermissionHookRewriteTracking, detectPermissionHookInputRewrite, snapshotToolArgs, } from './hook-input-rewrite.js';
export function checkToolPolicyGuard(input) {
    return input.toolPolicyGuard?.beforeToolCall({
        ...(input.plan ? { plan: input.plan } : {}),
        genuineUserQueryText: input.genuineUserQueryText,
        turn: input.turn,
        toolContext: input.effective,
        ...(input.signal ? { signal: input.signal } : {}),
    });
}
export function checkToolsDisabledGuard(toolsDisabled, effective) {
    return toolsDisabled
        ? {
            block: true,
            reason: `Local runtime tool execution is disabled: ${effective.toolCall.name}`,
        }
        : undefined;
}
/**
 * Reruns pre-permission safety, policy, tool-disable and assembly before-tool
 * guards on arguments rewritten by a `PermissionRequest` Hook. Deliberately
 * excludes Plugin `PreToolUse` hooks to prevent recursive subprocess invocation.
 *
 * `assemblyBeforeToolCallHooks` must remain idempotent, pure-guard checks
 * because a `PermissionRequest` input rewrite invokes them a second time for
 * the same tool call.
 */
async function rerunPrePermissionGuardsAfterRewrite(input) {
    const { effective, signal, toolSafetyGuard, toolPolicyGuard, plan, genuineUserQueryText, turn, toolsDisabled, assemblyBeforeToolCallHooks, } = input;
    const safetyDecision = await toolSafetyGuard?.beforeToolCall(effective, signal);
    if (safetyDecision)
        return safetyDecision;
    const policyDecision = await checkToolPolicyGuard({
        ...(toolPolicyGuard ? { toolPolicyGuard } : {}),
        ...(plan ? { plan } : {}),
        genuineUserQueryText,
        turn,
        effective,
        ...(signal ? { signal } : {}),
    });
    if (policyDecision)
        return policyDecision;
    const disabledDecision = checkToolsDisabledGuard(toolsDisabled, effective);
    if (disabledDecision)
        return disabledDecision;
    for (const hook of assemblyBeforeToolCallHooks ?? []) {
        const hookDecision = await hook(effective, signal);
        if (hookDecision)
            return hookDecision;
    }
    return undefined;
}
/**
 * Why a reviewed call did not run. An aborted Turn never reached a safety verdict, so it must
 * not be reported to the next turn as a content-safety block.
 */
function blockedToolArgsDecision(outcome, signal) {
    if (outcome === 'aborted' || signal.aborted)
        return { block: true, reason: TOOL_CALL_ABORTED };
    const blockedArgs = {
        block: true,
        reason: TOOL_CALL_NOT_EXECUTED,
    };
    return outcome === 'blocked' ? markToolRejection(blockedArgs, 'safety_block') : blockedArgs;
}
/**
 * Final pre-execution admission slot: runs the permission gate, reruns
 * pre-permission guards whenever `PermissionRequest` rewrote `args`, enforces
 * PTC child policy and content-safety review (including rewritten PTC children),
 * then authorizes delegated calls and opens the result-tail seam.
 */
export function createPermissionAdmissionHook(options) {
    return async (context, signal) => {
        const toolCallId = context.toolCall.id;
        const effective = options.resolveEffective(context);
        const argsBeforePermission = snapshotToolArgs(effective.args);
        try {
            const decision = await options.permissionGuard(effective, signal);
            if (decision)
                return decision;
            const rerunDecision = await rerunIfPermissionRewrote(options, {
                toolCallId,
                effective,
                argsBeforePermission,
                ...(signal ? { signal } : {}),
            });
            if (rerunDecision)
                return rerunDecision;
            return admitVerifiedCall(options, toolCallId, effective, signal);
        }
        finally {
            clearPermissionHookRewriteTracking(effective);
            options.onCleanupToolCall(toolCallId);
            options.rewrittenToolCallIds.delete(toolCallId);
        }
    };
}
async function rerunIfPermissionRewrote(options, call) {
    const { toolCallId, effective, argsBeforePermission, signal } = call;
    if (!detectPermissionHookInputRewrite(effective, argsBeforePermission))
        return undefined;
    options.rewrittenToolCallIds.add(toolCallId);
    const rerunDecision = await rerunPrePermissionGuardsAfterRewrite({
        effective,
        ...(signal ? { signal } : {}),
        ...(options.toolSafetyGuard ? { toolSafetyGuard: options.toolSafetyGuard } : {}),
        ...(options.toolPolicyGuard ? { toolPolicyGuard: options.toolPolicyGuard } : {}),
        ...(options.plan ? { plan: options.plan } : {}),
        genuineUserQueryText: options.genuineUserQueryText,
        turn: options.turn,
        toolsDisabled: options.toolsDisabled,
        ...(options.assemblyBeforeToolCallHooks
            ? { assemblyBeforeToolCallHooks: options.assemblyBeforeToolCallHooks }
            : {}),
    });
    if (rerunDecision)
        options.pluginToolContexts.delete(toolCallId);
    return rerunDecision;
}
async function admitVerifiedCall(options, toolCallId, effective, signal) {
    const ptcDecision = evaluatePtcChildToolPolicy({
        context: effective,
        tools: options.authorizedTools,
        ...(options.ptcChildTools ? { ptcChildTools: options.ptcChildTools } : {}),
    });
    if (ptcDecision)
        return ptcDecision;
    const reviewSignal = signal ?? options.leaseSignal;
    const argsReview = await evaluateToolArgsReview(options.toolContentReview, effective, reviewSignal, options.rewrittenToolCallIds.has(toolCallId));
    if (argsReview !== 'pass')
        return blockedToolArgsDecision(argsReview, reviewSignal);
    const authorization = options.authorizeDelegated(toolCallId);
    if (authorization)
        return authorization;
    if (await options.openToolResultTail())
        return undefined;
    options.revokeDelegated(toolCallId);
    return { block: true, reason: 'Tool-result delivery seam is closed.' };
}
//# sourceMappingURL=before-tool-guard-chain.js.map