import { createHash } from 'node:crypto';
import { getConfig, getRuntimePresetKey, isBackgroundTelemetryDisabled, resolveModelAvailability, } from '@mavis/config';
import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';
import { SUBAGENT_MODEL_RULES_CONFIG_KEY, matchSubagentModelRule, parseSubagentModelRulesDocument, } from '@mavis/shared/subagent-model-rules';
import { createCommonConfigStore } from './common-config-store.js';
import { modelConfigForRef } from './catalog/list-models.js';
import { CUSTOM_PROVIDER_ID_PREFIX, MANAGED_MINIMAX_PROVIDER_ID } from './identity.js';
import { normalizeModelThinkingEffort, normalizeModelThinkingEffortOptions, resolveMiniMaxM3ThinkingMode, } from './resolution/model-ref.js';
import { parseSourceQualifiedModelKey } from './resolution/model-key.js';
export { SUBAGENT_MODEL_RULES_CONFIG_KEY, matchSubagentModelRule, };
/** Reads a model's selectable effort / context options out of the live catalog. */
export function subagentModelRuleCatalog(config) {
    const optionsFor = (model) => {
        const parsed = parseSourceQualifiedModelKey(model);
        if (!parsed)
            return undefined;
        const modelConfig = modelConfigForRef(config, parsed.providerId, parsed.modelId);
        if (!modelConfig)
            return undefined;
        return {
            ...effortFacts(config, parsed.providerId, parsed.modelId, modelConfig),
            ...contextFacts(modelConfig),
        };
    };
    return {
        optionsFor,
        isAvailable: (model) => {
            const parsed = parseSourceQualifiedModelKey(model);
            if (!parsed)
                return false;
            return resolveModelAvailability({
                config,
                providerId: parsed.providerId,
                modelId: parsed.modelId,
                preset: getRuntimePresetKey(),
                source: 'config_default',
            }).available;
        },
    };
}
/** The effort facts the resolver accepts for one catalog entry. */
function effortFacts(config, providerId, modelId, modelConfig) {
    const managed = providerId === MANAGED_MINIMAX_PROVIDER_ID && config.minimaxModelSource !== 'minimax_api_key';
    const effortOptions = normalizeModelThinkingEffortOptions(modelConfig.thinking?.effortOptions);
    const thinkingMode = modelConfig.thinking_config?.mode;
    const defaultEffort = managed
        ? normalizeModelThinkingEffort(modelConfig.thinking?.defaultEffort)
        : undefined;
    return {
        ...(effortOptions ? { effortOptions } : {}),
        ...(thinkingMode ? { thinkingMode } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(supportsThinkingSwitch(providerId, modelId, modelConfig, managed)
            ? { switchableThinking: true }
            : {}),
    };
}
/** The context facts the resolver accepts for one catalog entry. */
function contextFacts(modelConfig) {
    const contextWindowOptions = modelConfig.contextWindowOptions?.filter((value) => Number.isInteger(value) && value > 0);
    const contextLimit = modelConfig.limit?.context;
    return {
        ...(contextWindowOptions && contextWindowOptions.length > 0 ? { contextWindowOptions } : {}),
        ...(typeof contextLimit === 'number' && Number.isInteger(contextLimit) && contextLimit > 0
            ? { contextLimit }
            : {}),
    };
}
/**
 * Whether the resolver takes `on` / `off` for this model instead of effort levels: MiniMax
 * M3's native switch (never under a `custom_provider:` id) or, on the managed path only,
 * `thinking_config.mode === 'switchable'` / the legacy `thinking` + `none-thinking` variant pair.
 */
function supportsThinkingSwitch(providerId, modelId, modelConfig, managed) {
    const nativeModelId = providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX) ? undefined : modelId;
    if (resolveMiniMaxM3ThinkingMode(nativeModelId, modelConfig))
        return true;
    const mode = modelConfig.thinking_config?.mode;
    if (!managed || mode === 'forced_on')
        return false;
    if (mode === 'switchable')
        return true;
    const usable = (name) => {
        const variant = modelConfig.variants?.[name];
        return variant !== undefined && variant.disabled !== true;
    };
    return usable('thinking') && usable('none-thinking');
}
/** The parse result for a config the runtime has not read yet. */
export function unknownSubagentModelRules() {
    return {
        state: 'unknown',
        version: '',
        ruleCount: 0,
        validRuleCount: 0,
        rules: [],
        dropped: [],
    };
}
/**
 * Parses one `agent_subagent_model_rules` value. Invalid entries are dropped
 * with a reason; an unusable document degrades to `invalid_json`, which the
 * decision treats exactly like a missing key.
 */
export function parseSubagentModelRules(raw, 
/** Omit to validate structure only; catalog-dependent checks then defer to the decision. */
catalog) {
    const configSha256 = sha256Prefix(raw);
    return parseSubagentModelRulesDocument(raw, {
        ...(catalog ? { catalog } : {}),
        ...(configSha256 ? { configSha256 } : {}),
    });
}
/** Maps one cached store value onto a parse result. */
export function readSubagentModelRules(value, catalog) {
    if (value.state === 'unknown')
        return unknownSubagentModelRules();
    if (value.state === 'absent') {
        return {
            state: 'absent',
            version: '',
            ruleCount: 0,
            validRuleCount: 0,
            rules: [],
            dropped: [],
        };
    }
    return parseSubagentModelRules(value.value, catalog);
}
/**
 * Applies the trigger conditions in order: an explicit task model, then the
 * target Agent's own tier, then the configuration, then the rules. Every
 * non-substituting outcome keeps today's inheritance, and names why.
 */
export function decideSubagentModelRule(input) {
    if (input.taskModel !== undefined) {
        return { decision: 'kept', reason: 'task_specified_model' };
    }
    if (input.targetAgentModel !== undefined) {
        return { decision: 'kept', reason: 'target_agent_has_model' };
    }
    if (input.targetAgentFollowsParent === true) {
        return { decision: 'kept', reason: 'target_agent_follows_parent' };
    }
    if (input.rules.state !== 'present')
        return { decision: 'kept', reason: 'config_unavailable' };
    const rule = matchSubagentModelRule(input.rules.rules, input.parentModel);
    if (!rule)
        return { decision: 'kept', reason: 'no_rule_match' };
    if (!input.catalog.isAvailable(rule.targetModel)) {
        return { decision: 'kept', reason: 'target_unavailable', matchedRuleId: rule.id };
    }
    return { decision: 'substituted', reason: 'substituted', matchedRuleId: rule.id, rule };
}
/**
 * Owns the `common_config` cache for the rules key and logs the load event as
 * soon as the fetched value changes — first read, a changed document and
 * present → absent included — so an Apollo edit is visible in the logs without
 * waiting for the next Task. An unchanged value never logs twice.
 */
export function createSubagentModelRuleRuntime(options = {}) {
    const log = options.log ?? runtimeLogger;
    let lastKey;
    const logIfChanged = (parsed) => {
        const key = `${parsed.state}:${parsed.configSha256 ?? ''}`;
        if (key === lastKey)
            return;
        lastKey = key;
        logRefreshed(log, parsed);
    };
    const parseFetched = (values) => readSubagentModelRules(Object.hasOwn(values, SUBAGENT_MODEL_RULES_CONFIG_KEY)
        ? { state: 'present', value: values[SUBAGENT_MODEL_RULES_CONFIG_KEY] }
        : { state: 'absent' }, refreshCatalog(options.config));
    const ownsStore = options.store === undefined;
    const store = options.store ??
        createCommonConfigStore({
            keys: [SUBAGENT_MODEL_RULES_CONFIG_KEY],
            ...(options.fetchValues
                ? { fetchValues: options.fetchValues }
                : {
                    remoteRefreshEnabled: () => !isBackgroundTelemetryDisabled(options.config ? options.config() : getConfig()),
                }),
            onRefresh: (values) => logIfChanged(parseFetched(values)),
        });
    store.start();
    return {
        read(config) {
            const parsed = readSubagentModelRules(store.get(SUBAGENT_MODEL_RULES_CONFIG_KEY), subagentModelRuleCatalog(config));
            if (!ownsStore)
                logIfChanged(parsed);
            return parsed;
        },
        close() {
            store.close();
        },
    };
}
function refreshCatalog(config) {
    if (!config)
        return undefined;
    try {
        return subagentModelRuleCatalog(config());
    }
    catch {
        return undefined;
    }
}
function logRefreshed(log, parsed) {
    const degraded = parsed.state === 'invalid_json' || parsed.dropped.length > 0;
    const fields = {
        event: 'subagent_model_rules_refreshed',
        state: parsed.state,
        version: parsed.version,
        rule_count: parsed.ruleCount,
        valid_rule_count: parsed.validRuleCount,
        dropped: parsed.dropped.map(({ index, reason }) => ({ index, reason })),
        ...(parsed.configSha256 ? { config_sha256: parsed.configSha256 } : {}),
    };
    if (degraded)
        log.warn(fields, 'Subagent model rules reloaded with unusable entries');
    else
        log.info(fields, 'Subagent model rules reloaded');
}
function sha256Prefix(raw) {
    if (raw === undefined)
        return undefined;
    const text = typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? String(raw));
    return createHash('sha256').update(text).digest('hex').slice(0, 12);
}
//# sourceMappingURL=subagent-model-rules.js.map