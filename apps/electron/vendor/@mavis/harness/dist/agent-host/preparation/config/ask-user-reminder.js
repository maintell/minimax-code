import { parseAskUserConfig, resolveAskUserPolicyContext, resolveEffectiveAskUserPolicy, } from '@mavis/config';
import { overridesGenericReminders, readTrustedAgentProfileCoordination, } from '@mavis/shared/agent-coordination';
import { buildAskUserGuidanceBlock, decideAskUserReminders, } from '@mavis/system-reminder';
import { isStaticWindowFrozenWithout } from '../../execution/model-hooks/static-first-user-message.js';
export async function resolveTurnAskUserReminders(execution, source, logger, options) {
    if (options?.useStaticFirstMessage !== true) {
        const reminder = await resolveLegacyAskUserReminder(execution, source, logger);
        return reminder ? { dynamicReminder: reminder } : {};
    }
    const eligible = checkStaticAskUserEligibility(execution, source, logger);
    if (!eligible)
        return {};
    return resolveSplitAskUserReminders(execution, eligible, logger);
}
function checkStaticAskUserEligibility(execution, source, logger) {
    const coordination = readTrustedAgentProfileCoordination(execution.preparation.agentConfig.agent_profile);
    if (overridesGenericReminders(coordination))
        return undefined;
    const hasAskUserTool = execution.assembly?.tools.some((tool) => tool.def.name === 'ask_user');
    if (source && hasAskUserTool)
        return source;
    const fields = { session_id: execution.lease.sessionId, turn_id: execution.lease.turnId };
    const reason = !source ? 'no-policy-source' : 'no-ask-user-tool';
    logAskUserReminder(logger, 'debug', { ...fields, reason }, 'ask_user reminders skipped');
    return undefined;
}
async function resolveSplitAskUserReminders(execution, source, logger) {
    const fields = { session_id: execution.lease.sessionId, turn_id: execution.lease.turnId };
    const managedProvider = execution.preparation.llm.managedProvider === true;
    const guidanceBlock = buildAskUserGuidanceBlock();
    const staticReminder = managedProvider
        ? ['<system-reminder>', guidanceBlock, '</system-reminder>'].join('\n')
        : undefined;
    if (execution.request.executionMode === 'continuation') {
        logAskUserReminder(logger, 'debug', { ...fields, reason: 'continuation-turn' }, 'ask_user reminders skipped');
        return staticReminder ? { staticReminder } : {};
    }
    const model = execution.preparation.llm.model;
    const modelKey = `${model.provider}/${model.id}`;
    const historyMessages = (execution.runnerHistory ?? execution.history)?.messages ?? [];
    const guidanceActuallyInStaticPrefix = staticReminder !== undefined &&
        !isStaticWindowFrozenWithout({
            sessionId: execution.lease.sessionId,
            messages: historyMessages,
            modelKey,
            needle: guidanceBlock,
        });
    const dynamicReminder = await evaluateSplitDynamicAskUserPolicy({
        execution,
        source,
        logger,
        fields,
        managedProvider,
        hasStaticGuidance: guidanceActuallyInStaticPrefix,
    });
    return {
        ...(staticReminder ? { staticReminder } : {}),
        ...(dynamicReminder ? { dynamicReminder } : {}),
    };
}
async function evaluateSplitDynamicAskUserPolicy(params) {
    const config = parseAskUserConfig({
        askUser: safeReadAskUserConfig(params.source, params.logger, params.fields),
    });
    const planActive = params.execution.assemblyContext.plan?.active === true;
    const goalActive = planActive
        ? false
        : await safeIsGoalActive(params.source, params.execution, params.logger);
    const context = resolveAskUserPolicyContext({ planActive, goalActive });
    const decision = decideAskUserReminders({
        effectivePolicy: reminderPolicy(context, resolveEffectiveAskUserPolicy(config, context)),
        hasAskUserTool: true,
        managedProvider: params.managedProvider,
        historyTexts: runtimeOwnedUserTexts(params.execution),
        guidanceInStaticPrefix: params.hasStaticGuidance,
    });
    const guidanceInjected = params.hasStaticGuidance || decision.guidance.injected;
    const message = decision.reminder || guidanceInjected
        ? 'ask_user reminders injected'
        : 'ask_user reminders not injected';
    logAskUserReminder(params.logger, 'info', {
        ...params.fields,
        ask_user_context: context,
        effective_policy: decision.policy.effective,
        declared_policy: decision.policy.declared ?? null,
        policy_injected: decision.policy.injected,
        policy_reason: decision.policy.reason,
        managed_provider: params.managedProvider,
        guidance_injected: guidanceInjected,
        guidance_reason: params.hasStaticGuidance
            ? 'in-static-first-message'
            : decision.guidance.reason,
    }, message);
    return decision.reminder;
}
async function resolveLegacyAskUserReminder(execution, source, logger) {
    const coordination = readTrustedAgentProfileCoordination(execution.preparation.agentConfig.agent_profile);
    if (overridesGenericReminders(coordination))
        return undefined;
    const fields = { session_id: execution.lease.sessionId, turn_id: execution.lease.turnId };
    const hasAskUserTool = execution.assembly?.tools.some((tool) => tool.def.name === 'ask_user');
    if (!source || !hasAskUserTool || execution.request.executionMode === 'continuation') {
        let reason = 'continuation-turn';
        if (!source)
            reason = 'no-policy-source';
        else if (!hasAskUserTool)
            reason = 'no-ask-user-tool';
        logAskUserReminder(logger, 'debug', { ...fields, reason }, 'ask_user reminders skipped');
        return undefined;
    }
    const config = parseAskUserConfig({ askUser: safeReadAskUserConfig(source, logger, fields) });
    const planActive = execution.assemblyContext.plan?.active === true;
    const goalActive = planActive ? false : await safeIsGoalActive(source, execution, logger);
    const context = resolveAskUserPolicyContext({ planActive, goalActive });
    const managedProvider = execution.preparation.llm.managedProvider === true;
    const decision = decideAskUserReminders({
        effectivePolicy: reminderPolicy(context, resolveEffectiveAskUserPolicy(config, context)),
        hasAskUserTool: true,
        managedProvider,
        historyTexts: runtimeOwnedUserTexts(execution),
    });
    logAskUserReminder(logger, 'info', {
        ...fields,
        ask_user_context: context,
        effective_policy: decision.policy.effective,
        declared_policy: decision.policy.declared ?? null,
        policy_injected: decision.policy.injected,
        policy_reason: decision.policy.reason,
        managed_provider: managedProvider,
        guidance_injected: decision.guidance.injected,
        guidance_reason: decision.guidance.reason,
    }, decision.reminder ? 'ask_user reminders injected' : 'ask_user reminders not injected');
    return decision.reminder;
}
function reminderPolicy(context, policy) {
    return context === 'goal' && policy === 'skip' ? 'goal-skip' : policy;
}
function safeReadAskUserConfig(source, logger, fields) {
    try {
        return source.readConfig();
    }
    catch (error) {
        logAskUserReminder(logger, 'warn', { ...fields, reason: 'config-read-failed', error: errorMessage(error) }, 'ask_user reminder config read failed; using defaults');
        return undefined;
    }
}
async function safeIsGoalActive(source, execution, logger) {
    try {
        return await source.isGoalActive(execution.lease.sessionId);
    }
    catch (error) {
        logAskUserReminder(logger, 'warn', {
            session_id: execution.lease.sessionId,
            turn_id: execution.lease.turnId,
            reason: 'goal-read-failed',
            error: errorMessage(error),
        }, 'ask_user reminder goal lookup failed; treating Turn as outside Goal');
        return false;
    }
}
function runtimeOwnedUserTexts(execution) {
    return (execution.runnerHistory ?? execution.history).messages.flatMap((message) => {
        if (Reflect.get(message, 'role') !== 'user')
            return [];
        const text = userMessageText(message);
        if (!text)
            return [];
        const range = Reflect.get(message, 'canonicalTextRange');
        const start = range && typeof range === 'object' ? Reflect.get(range, 'startOffset') : undefined;
        return [
            typeof start === 'number' && Number.isSafeInteger(start) && start >= 0
                ? text.slice(0, start)
                : text,
        ];
    });
}
function userMessageText(message) {
    const content = Reflect.get(message, 'content');
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    return content
        .flatMap((block) => block && typeof block === 'object' && Reflect.get(block, 'type') === 'text'
        ? [String(Reflect.get(block, 'text') ?? '')]
        : [])
        .join('\n');
}
function logAskUserReminder(logger, level, fields, message) {
    try {
        logger?.[level]?.({ event: 'ask_user_reminder_decision', ...fields }, `[local-runtime-v2] ${message}`);
    }
    catch {
        // Diagnostics must never change Turn preparation behavior.
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=ask-user-reminder.js.map