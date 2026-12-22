const SUBAGENT_EXECUTION_STATUSES = [
    'started',
    'completed',
    'failed',
    'aborted',
    'interrupted',
];
const IDENTITY_FIELDS = ['parent_session_id', 'child_session_id', 'turn_id', 'agent_name'];
function optionalNonEmpty(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function sanitizeOptionalFactFields(fact) {
    const agentDisplayName = optionalNonEmpty(fact.agent_display_name);
    const pluginName = optionalNonEmpty(fact.plugin_name);
    const pluginIconUrl = optionalNonEmpty(fact.plugin_icon_url);
    const pluginDarkIconUrl = optionalNonEmpty(fact.plugin_dark_icon_url);
    const subModel = optionalNonEmpty(fact.sub_model);
    const parentModel = optionalNonEmpty(fact.parent_model);
    const subModelSource = fact.sub_model_source === 'subagent_model_rule' ? 'subagent_model_rule' : undefined;
    return {
        ...(agentDisplayName ? { agent_display_name: agentDisplayName } : {}),
        ...(pluginName ? { plugin_name: pluginName } : {}),
        ...(pluginIconUrl ? { plugin_icon_url: pluginIconUrl } : {}),
        ...(pluginDarkIconUrl ? { plugin_dark_icon_url: pluginDarkIconUrl } : {}),
        ...(subModel ? { sub_model: subModel } : {}),
        ...(parentModel ? { parent_model: parentModel } : {}),
        ...(subModelSource ? { sub_model_source: subModelSource } : {}),
    };
}
/**
 * The single validity rule shared by the writer's recovery markers and the bound
 * Turn stream filter: a frame the writer persists is never dropped by the stream.
 * Optional display fields are sanitized rather than rejecting the execution fact.
 */
export function parseSubagentExecutionFact(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const fact = value;
    if (fact.eventType !== 'subagent.execution')
        return undefined;
    if (!SUBAGENT_EXECUTION_STATUSES.includes(fact.status))
        return undefined;
    if (!IDENTITY_FIELDS.every((key) => typeof fact[key] === 'string' && fact[key]))
        return undefined;
    if (fact.parent_session_id === fact.child_session_id)
        return undefined;
    return {
        eventType: 'subagent.execution',
        parent_session_id: fact.parent_session_id,
        child_session_id: fact.child_session_id,
        turn_id: fact.turn_id,
        agent_name: fact.agent_name,
        status: fact.status,
        ...sanitizeOptionalFactFields(fact),
    };
}
//# sourceMappingURL=subagent-execution-fact.js.map