import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';
import { emitSubagentTelemetry, SUBAGENT_TELEMETRY_EVENT, } from '../../service/agent/index.js';
import { decideSubagentModelRule, MANAGED_MINIMAX_PROVIDER_ID, modelConfigForRef, normalizeModelThinkingEffortOptions, parseSourceQualifiedModelKey, subagentModelRuleCatalog, unknownSubagentModelRules, } from '../../service/model-system/index.js';
/**
 * A subagent model rule only applies to a Task tool child whose target Agent is
 * Auto and whose task call named no model. A Follow target Agent, or one with
 * its own model, never reaches a rule. The returned source goes ahead of the
 * parent source.
 *
 * `resolveEffectiveAgentModelSelection` resolves the FIRST source that names a
 * model and throws when `requireCatalog` is unmet — it never falls through to
 * the next source — so the target is checked against the catalog here before
 * the source is returned. Any failure keeps today's inheritance.
 */
export function subagentSubstitutionSource(input) {
    if (input.historical || !input.taskToolEntry || !input.decisionSink)
        return undefined;
    try {
        const evaluation = evaluateRule(input);
        input.decisionSink.evaluation = evaluation;
        const rule = evaluation.decision.rule;
        if (evaluation.decision.decision !== 'substituted' || !rule)
            return undefined;
        return substitutionSource(input.config, rule);
    }
    catch (error) {
        input.decisionSink.evaluation = {
            rules: unknownSubagentModelRules(),
            decision: { decision: 'kept', reason: 'error' },
            error,
        };
        return undefined;
    }
}
function evaluateRule(input) {
    const catalog = subagentModelRuleCatalog(input.config);
    const rules = input.rules?.read(input.config) ?? unknownSubagentModelRules();
    const selection = selectionFacts(input);
    return {
        rules,
        decision: decideSubagentModelRule({ rules, catalog, ...selection }),
        ...selection,
        ...parentFacts(input.parent),
    };
}
/** The selection facts one decision reads and the decision log reports. */
function selectionFacts(input) {
    const targetAgentModel = input.targetSource?.selection?.model;
    const taskModel = input.task?.model;
    const parentModel = input.resolveParentRunModel();
    return {
        ...(targetAgentModel ? { targetAgentModel } : {}),
        ...(input.targetAgentFollowsParent === true ? { targetAgentFollowsParent: true } : {}),
        ...(taskModel === undefined ? {} : { taskModel }),
        ...(parentModel === undefined ? {} : { parentModel }),
    };
}
function parentFacts(parent) {
    return {
        ...(parent?.effort === undefined ? {} : { parentEffort: parent.effort }),
        ...(parent?.contextWindow === undefined ? {} : { parentContextWindow: parent.contextWindow }),
    };
}
function substitutionSource(config, rule) {
    const parsed = parseSourceQualifiedModelKey(rule.targetModel);
    const effort = effectiveRuleEffort(config, rule);
    const contextWindow = rule.contextWindow;
    const source = {
        source: 'task-model-substitution',
        selection: {
            model: rule.targetModel,
            ...(effort === undefined ? {} : { effort }),
            ...(contextWindow === undefined ? {} : { contextWindow }),
        },
        requireCatalog: true,
    };
    // A rule-chosen value is an explicit selection. Without this the managed resolver rejects a
    // context window that is not in the model's declared option list, and a catalog that ships
    // only `limit.context` would fail child creation instead of applying the rule. Only the
    // managed path reads it, and only when the rule actually contributes a value.
    if (!isManagedRuleTarget(config, parsed?.providerId))
        return source;
    if (effort === undefined && contextWindow === undefined)
        return source;
    return {
        ...source,
        parameterSnapshot: {
            context: contextWindow === undefined ? 'default' : 'selection',
            effort: effort === undefined ? 'default' : 'selection',
        },
    };
}
/**
 * `default` means "the target model's own default effort". A catalog that lists that literal
 * option keeps it; one that does not (a synced level list, or no list at all) must not receive
 * it, because the resolver would reject it or send `default` upstream. Omitting the effort lets
 * the resolver apply the model's own default.
 */
function effectiveRuleEffort(config, rule) {
    if (rule.effort !== 'default')
        return rule.effort;
    const parsed = parseSourceQualifiedModelKey(rule.targetModel);
    const declared = parsed
        ? normalizeModelThinkingEffortOptions(modelConfigForRef(config, parsed.providerId, parsed.modelId)?.thinking?.effortOptions)
        : undefined;
    return declared?.includes('default') ? rule.effort : undefined;
}
function isManagedRuleTarget(config, providerId) {
    return (providerId === MANAGED_MINIMAX_PROVIDER_ID && config.minimaxModelSource !== 'minimax_api_key');
}
/**
 * Records that the final model group could not be resolved with the rule's source, so the
 * decision reports `kept` / `error` and the child inherits instead of failing to be created.
 */
export function recordSubagentModelRuleFallback(decisionSink, error) {
    const evaluation = decisionSink.evaluation;
    if (!evaluation)
        return;
    decisionSink.evaluation = {
        ...evaluation,
        decision: {
            decision: 'kept',
            reason: 'error',
            ...(evaluation.decision.matchedRuleId
                ? { matchedRuleId: evaluation.decision.matchedRuleId }
                : {}),
        },
        error,
    };
}
/**
 * One decision log and one counter per Task tool child creation, substituted or
 * not. Observability is best-effort: neither may fail child creation.
 */
export function reportSubagentModelRuleDecision(input) {
    const { evaluation, entry, resolved } = input;
    if (!evaluation || !entry)
        return;
    const finalModel = `${resolved.providerId}/${resolved.modelId}`;
    recordRuleTrace(input, evaluation.decision);
    logDecision(input, evaluation, entry, finalModel);
    countDecision(input.telemetry, evaluation, finalModel);
}
function recordRuleTrace(input, decision) {
    if (input.resolved.source !== 'task-model-substitution' || !input.ruleTrace)
        return;
    input.ruleTrace.modelSource = 'subagent_model_rule';
    if (decision.matchedRuleId)
        input.ruleTrace.modelRuleId = decision.matchedRuleId;
}
function logDecision(input, evaluation, entry, finalModel) {
    const fields = {
        event: 'subagent_model_rule_decision',
        platform: 'desktop',
        ...correlationFields(input, entry),
        ...selectionInputFields(evaluation),
        ...configFields(evaluation),
        ...resultFields(evaluation, input.resolved, finalModel),
    };
    const reason = evaluation.decision.reason;
    try {
        if (reason === 'target_unavailable' || reason === 'error') {
            runtimeLogger.warn(fields, 'Subagent model rule decision');
        }
        else {
            runtimeLogger.info(fields, 'Subagent model rule decision');
        }
    }
    catch {
        // Logging is observational and must never change the product path.
    }
}
function correlationFields(input, entry) {
    return {
        parent_session_id: input.parentSessionId ?? '',
        parent_turn_id: entry.parentTurnId ?? '',
        child_session_id: input.childSessionId,
        tool_call_id: entry.toolCallId ?? '',
        target_agent: input.targetAgent,
        run_in_background: entry.runInBackground,
    };
}
function selectionInputFields(evaluation) {
    return {
        target_agent_model: evaluation.targetAgentModel ?? (evaluation.targetAgentFollowsParent ? 'follow' : 'auto'),
        task_model: evaluation.taskModel ?? 'none',
        parent_model: evaluation.parentModel ?? '',
        parent_effort: evaluation.parentEffort ?? '',
        parent_context_window: evaluation.parentContextWindow ?? '',
    };
}
function configFields(evaluation) {
    return {
        config_state: evaluation.rules.state,
        config_version: evaluation.rules.version,
        matched_rule_id: evaluation.decision.matchedRuleId ?? '',
    };
}
function resultFields(evaluation, resolved, finalModel) {
    return {
        decision: evaluation.decision.decision,
        reason: evaluation.decision.reason,
        final_model: finalModel,
        // §5.3 fields are always emitted; an unknown value is an empty string, as on Web.
        final_effort: resolved.effort ?? '',
        final_context_window: resolved.contextWindow ?? '',
        ...(evaluation.error === undefined ? {} : { error_message: errorMessage(evaluation.error) }),
    };
}
function countDecision(telemetry, evaluation, finalModel) {
    const { decision, rules } = evaluation;
    try {
        emitSubagentTelemetry(telemetry, SUBAGENT_TELEMETRY_EVENT.modelRule, {
            decision: decision.decision,
            reason: decision.reason,
            // Always present so both platforms bucket an id-less rule the same way.
            rule_id: decision.matchedRuleId ?? '',
            ...(evaluation.parentModel ? { parent_model: evaluation.parentModel } : {}),
            final_model: finalModel,
            config_version: rules.version,
        });
    }
    catch {
        // Telemetry is observational and must never change the product path.
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=subagent-model-rule-capture.js.map