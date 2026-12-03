import { resolveCanonicalSubagentRole } from '@mavis/agent-tools/desktop/subagent-roles';
/**
 * Telemetry for the local Task/Agent compatibility boundary.
 *
 * The bus event keeps the product event name (with dots); the metrics side
 * uses the bare, Prometheus-compatible counter name. Both sides receive the
 * same bounded fields and are deliberately best-effort: an observability
 * failure must never change a task or Agent resolution result.
 */
export const SUBAGENT_TELEMETRY_EVENT = {
    resolve: 'subagent.resolve',
    nameCompatResolve: 'agent_name_compat.resolve',
    resourceAmbiguity: 'agent_name_compat.resource_ambiguity',
    agentRoleObservation: 'agent_role.observation',
    primaryProfileOverlay: 'agent_name_compat.primary_profile_overlay',
    toolPolicy: 'subagent.tool_policy',
    finish: 'subagent.finish',
    modelRule: 'subagent.model_rule',
};
const SUBAGENT_TELEMETRY_METRIC = {
    [SUBAGENT_TELEMETRY_EVENT.resolve]: 'subagent_resolve_total',
    [SUBAGENT_TELEMETRY_EVENT.nameCompatResolve]: 'agent_name_compat_resolve_total',
    [SUBAGENT_TELEMETRY_EVENT.resourceAmbiguity]: 'agent_name_compat_resource_ambiguity_total',
    [SUBAGENT_TELEMETRY_EVENT.agentRoleObservation]: 'agent_role_observation_total',
    [SUBAGENT_TELEMETRY_EVENT.primaryProfileOverlay]: 'agent_primary_profile_overlay_total',
    [SUBAGENT_TELEMETRY_EVENT.toolPolicy]: 'subagent_tool_policy_total',
    [SUBAGENT_TELEMETRY_EVENT.finish]: 'subagent_finish_total',
    [SUBAGENT_TELEMETRY_EVENT.modelRule]: 'subagent_model_rule_total',
};
export function emitSubagentTelemetry(host, event, fields) {
    if (!host)
        return;
    const payload = { ...fields };
    try {
        host.emitBusEvent?.(event, payload);
    }
    catch {
        // Telemetry is observational and must never affect the product path.
    }
    const metricName = SUBAGENT_TELEMETRY_METRIC[event];
    if (!metricName)
        return;
    try {
        host.metrics?.incr(metricName, toMetricTags(event, fields));
    }
    catch {
        // Metrics reporters are host-provided and may fail independently.
    }
}
export function emitResourceAmbiguityTelemetry(host, resourceKind, memberCount) {
    if (memberCount === undefined || !Number.isFinite(memberCount) || memberCount < 2)
        return;
    const bucket = memberCountBucket(memberCount);
    emitSubagentTelemetry(host, SUBAGENT_TELEMETRY_EVENT.resourceAmbiguity, {
        resource_kind: resourceKind,
        ...(bucket ? { member_count_bucket: bucket } : {}),
    });
}
export function roleClass(value) {
    if (value === 'explore' || value === 'worker' || value === 'verifier')
        return value;
    return 'other';
}
/** @internal Exported only for focused tests. */
export function memberCountBucket(value) {
    if (!Number.isFinite(value) || value === undefined || value < 1)
        return undefined;
    if (value === 1)
        return '1';
    if (value === 2)
        return '2';
    return '3+';
}
export function inferNameResolutionSource(requestedName, canonicalName) {
    const requested = requestedName.trim();
    if (requested.toLowerCase().startsWith('agent:'))
        return 'explicit_agent';
    if (resolveCanonicalSubagentRole(requested))
        return 'canonical_name';
    if (requested.toLowerCase() === 'mavis' || requested.toLowerCase() === 'main') {
        return 'stable_name';
    }
    if (canonicalName && canonicalName !== requested)
        return 'display_name_compat';
    return 'stable_name';
}
export function telemetryErrorCode(error) {
    if (!error || typeof error !== 'object')
        return undefined;
    const code = error.code;
    if (typeof code === 'string' && code.trim()) {
        const normalized = code.trim();
        return NAME_RESOLUTION_ERROR_CODES.has(normalized) ? normalized : 'other';
    }
    return undefined;
}
/**
 * Creates the one completion sink shared by foreground and background injected
 * task turns. The injected runner owns the terminal boundary; callers only
 * provide the host sink, resolved role, and delivery mode.
 */
export function createSubagentFinishTelemetrySink(host, role, runMode) {
    return ({ status, verification }) => {
        emitSubagentTelemetry(host, SUBAGENT_TELEMETRY_EVENT.finish, {
            role_class: roleClass(role),
            run_mode: runMode,
            status,
            ...(verification?.modelVerdict ? { model_verdict: verification.modelVerdict } : {}),
            ...(verification?.fileChange ? { file_change_observation: verification.fileChange } : {}),
        });
    };
}
const NAME_RESOLUTION_ERROR_CODES = new Set([
    'UNKNOWN_AGENT_NAME',
    'AGENT_NOT_FOUND',
    'AMBIGUOUS_AGENT_NAME',
    'BUILTIN_AGENT_NAME_CONFLICT',
    'CANONICAL_AGENT_NOT_AVAILABLE',
    'VALIDATION_ERROR',
    'PRIMARY_AGENT_IMMUTABLE',
    'BUILTIN_AGENT_IMMUTABLE',
]);
function metricKeysForEvent(event) {
    switch (event) {
        case SUBAGENT_TELEMETRY_EVENT.resourceAmbiguity:
            return ['resource_kind', 'member_count_bucket'];
        case SUBAGENT_TELEMETRY_EVENT.agentRoleObservation:
            return ['status', 'source', 'role_class'];
        case SUBAGENT_TELEMETRY_EVENT.toolPolicy:
            return ['role_class'];
        case SUBAGENT_TELEMETRY_EVENT.resolve:
            return ['source', 'success', 'error_code', 'plugin_origin'];
        case SUBAGENT_TELEMETRY_EVENT.modelRule:
            return ['decision', 'reason', 'rule_id', 'parent_model', 'final_model', 'config_version'];
        case SUBAGENT_TELEMETRY_EVENT.nameCompatResolve:
            return [
                'intent',
                'canonical_class',
                'source',
                'member_count_bucket',
                'success',
                'error_code',
            ];
        default:
            return ['role_class', 'run_mode', 'status', 'model_verdict', 'file_change_observation'];
    }
}
function toMetricTags(event, fields) {
    // Counts are exact on the dot-name bus event but intentionally omitted from
    // metric labels. A model/tool catalog can change size freely; putting the
    // raw counts in labels would create an unbounded metric series set.
    const metricKeys = metricKeysForEvent(event);
    return Object.fromEntries(metricKeys.filter((key) => fields[key] !== undefined).map((key) => [key, String(fields[key])]));
}
//# sourceMappingURL=subagent-telemetry.js.map