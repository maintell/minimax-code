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
function sanitizeOptionalModelFields(fact) {
    const subModel = optionalNonEmpty(fact.sub_model);
    const parentModel = optionalNonEmpty(fact.parent_model);
    const subModelSource = fact.sub_model_source === 'subagent_model_rule' ? 'subagent_model_rule' : undefined;
    return {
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
        ...sanitizeOptionalModelFields(fact),
    };
}
//# sourceMappingURL=subagent-execution-fact.js.map