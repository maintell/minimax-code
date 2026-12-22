import { isCoordinatorProfile } from './agent-config/profile-coordination.js';
/**
 * The namespace Skill gates for this exact Turn, asked of the host that owns
 * the adapters. Absent on hosts that never register namespaced tools, which is
 * the same answer as "no group has tools here".
 */
export function namespacedSkillScope(session, runtimeFacts, profile, hostFeatures) {
    const gates = hostFeatures.namespacedSkillGates?.({
        session,
        resourceAgentName: runtimeFacts.resourceAgentName,
        ...(profile?.excludeAgentResources ? { excludeAgentResources: true } : {}),
        agentMemoryEnabled: (profile?.memoryReadAgentNames.length ?? 0) > 0,
    });
    if (!gates)
        return {};
    // 子任务的回复不作为对话显示，协调者（Bunny）主对话走 send_to_user 也不出 GenUI 卡片：
    // show_widget 被屏蔽，visualize 技能也就不能给。
    const hideGenUi = profile?.surface === 'task-child' || isCoordinatorProfile(profile);
    return hideGenUi ? { ...gates, genUiToolsAvailable: false } : gates;
}
/**
 * Moves one resolved model group between the durable Queue representation and
 * the AgentHost input. The fields are deliberately kept together with model
 * selection so Queue dispatch cannot drop an Agent-selected parameter.
 */
export function queueModelFromAgentHost(model) {
    if (!model)
        return undefined;
    return { ...queueModelIdentity(model), ...queueModelParameters(model) };
}
export function agentHostModelFromQueue(model) {
    if (!model)
        return undefined;
    return { ...agentHostModelIdentity(model), ...agentHostModelParameters(model) };
}
function queueModelIdentity(model) {
    return {
        ...(model.providerId ? { provider_id: model.providerId } : {}),
        ...(model.modelId ? { model_id: model.modelId } : {}),
    };
}
function queueModelParameters(model) {
    return {
        ...(model.parameterSnapshot ? { parameterSnapshot: model.parameterSnapshot } : {}),
        ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
        ...(model.contextLimit === undefined ? {} : { context_limit: model.contextLimit }),
        ...(model.maxOutputTokens === undefined ? {} : { max_output_tokens: model.maxOutputTokens }),
        ...(model.variant === undefined ? {} : { variant: model.variant }),
        ...(model.frozen === true ? { frozen: true } : {}),
        ...(model.modelSource ? { modelSource: model.modelSource } : {}),
        ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
    };
}
function agentHostModelIdentity(model) {
    return {
        ...(model.provider_id ? { providerId: model.provider_id } : {}),
        ...(model.model_id ? { modelId: model.model_id } : {}),
    };
}
function agentHostModelParameters(model) {
    return {
        ...(model.parameterSnapshot ? { parameterSnapshot: model.parameterSnapshot } : {}),
        ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
        ...(model.context_limit === undefined ? {} : { contextLimit: model.context_limit }),
        ...(model.max_output_tokens === undefined ? {} : { maxOutputTokens: model.max_output_tokens }),
        ...(model.variant === undefined ? {} : { variant: model.variant }),
        ...(model.frozen === true ? { frozen: true } : {}),
        ...(model.modelSource ? { modelSource: model.modelSource } : {}),
        ...(model.thinking === undefined ? {} : { thinking: model.thinking }),
    };
}
//# sourceMappingURL=contracts.js.map