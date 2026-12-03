import { createHash } from 'node:crypto';
import { getRuntimePresetKey, resolveModelAvailability } from '@mavis/config';
import { logger as runtimeLogger } from '@mavis/shared/local-runtime-logging';
import { createCommonConfigStore } from './common-config-store.js';
import { modelConfigForRef } from './catalog/list-models.js';
import { CUSTOM_PROVIDER_ID_PREFIX } from './identity.js';
import { isThinkingEffortDisabled, normalizeModelThinkingEffort, normalizeModelThinkingEffortOptions, resolveMiniMaxM3ThinkingMode, } from './resolution/model-ref.js';
import { parseSourceQualifiedModelKey } from './resolution/model-key.js';
/**
 * Apollo-driven subagent model substitution.
 *
 * The rules live in one top-level `common_config` key so they can be added,
 * changed or removed without touching the `agent_config` object. A rule only
 * ever replaces an inherited (Auto) subagent model; any failure keeps today's
 * behaviour, and every task-tool child creation records one decision.
 */
export const SUBAGENT_MODEL_RULES_CONFIG_KEY = 'agent_subagent_model_rules';
/** Largest context window the managed resolver accepts. */
const MAX_CONTEXT_WINDOW = 2_147_483_647;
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
            ...effortFacts(parsed.providerId, parsed.modelId, modelConfig),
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
function effortFacts(providerId, modelId, modelConfig) {
    const effortOptions = normalizeModelThinkingEffortOptions(modelConfig.thinking?.effortOptions);
    const thinkingMode = modelConfig.thinking_config?.mode;
    const defaultEffort = normalizeModelThinkingEffort(modelConfig.thinking?.defaultEffort);
    return {
        ...(effortOptions ? { effortOptions } : {}),
        ...(thinkingMode ? { thinkingMode } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(supportsThinkingSwitch(providerId, modelId, modelConfig)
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
 * M3's native switch (never under a `custom_provider:` id) or the legacy thinking /
 * none-thinking variant pair a catalog without an effort list can still declare.
 */
function supportsThinkingSwitch(providerId, modelId, modelConfig) {
    const nativeModelId = providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX) ? undefined : modelId;
    if (resolveMiniMaxM3ThinkingMode(nativeModelId, modelConfig))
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
    const document = readRulesDocument(raw);
    const rules = [];
    const dropped = [];
    const seenIds = new Set();
    for (const [index, entry] of (document?.entries ?? []).entries()) {
        const parsed = parseRuleEntry(entry, catalog, seenIds);
        if (parsed.rule)
            rules.push(parsed.rule);
        else
            dropped.push({ index, reason: parsed.drop });
    }
    return {
        state: document ? 'present' : 'invalid_json',
        version: document?.version ?? '',
        ruleCount: document?.entries.length ?? 0,
        validRuleCount: rules.length,
        rules,
        dropped,
        ...(configSha256 ? { configSha256 } : {}),
    };
}
/** The usable document, or `undefined` when the value cannot be read at all. */
function readRulesDocument(raw) {
    let document = raw;
    if (typeof raw === 'string') {
        try {
            document = JSON.parse(raw);
        }
        catch {
            return undefined;
        }
    }
    if (!isRecord(document))
        return undefined;
    const rawRules = document.rules;
    if (rawRules !== undefined && !Array.isArray(rawRules))
        return undefined;
    return {
        version: typeof document.version === 'string' ? document.version : '',
        entries: Array.isArray(rawRules) ? rawRules : [],
    };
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
/** First rule whose `parent_model` matches exactly; array order decides. */
export function matchSubagentModelRule(rules, parentModel) {
    if (!parentModel)
        return undefined;
    return rules.find((rule) => rule.parentModel === parentModel);
}
/**
 * Applies the trigger conditions in order. Every non-substituting outcome keeps
 * today's inheritance, and names why.
 */
export function decideSubagentModelRule(input) {
    if (input.rules.state !== 'present')
        return { decision: 'kept', reason: 'config_unavailable' };
    if (input.targetAgentModel !== undefined) {
        return { decision: 'kept', reason: 'target_agent_has_model' };
    }
    if (input.taskModel !== undefined) {
        return { decision: 'kept', reason: 'task_specified_model' };
    }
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
 *
 * A refresh validates what it can on its own: state, version, rule_count and the
 * structural drop reasons. Catalog-dependent validation runs in the same log
 * when `config` is supplied; otherwise it defers to the decision, which reads
 * the live catalog and records the outcome there.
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
    // A store this runtime creates reports every change through `onRefresh`; an injected one
    // cannot, so its readers still log on the value they observe.
    const ownsStore = options.store === undefined;
    const store = options.store ??
        createCommonConfigStore({
            keys: [SUBAGENT_MODEL_RULES_CONFIG_KEY],
            ...(options.fetchValues ? { fetchValues: options.fetchValues } : {}),
            onRefresh: (values) => logIfChanged(parseFetched(values)),
        });
    // Start now, at composition time. The first Task must never be the thing that triggers the
    // read, and no child creation waits on the network.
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
        // A catalog that cannot be read yet must not fail the refresh log.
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
/** One entry, or the reason it cannot be used. Structural checks run first. */
function parseRuleEntry(entry, catalog, seenIds) {
    if (!isRecord(entry))
        return { drop: 'missing_parent_model' };
    const parentModel = sourceQualifiedModel(entry.parent_model);
    if (!parentModel)
        return { drop: 'missing_parent_model' };
    const target = isRecord(entry.target) ? entry.target : undefined;
    const targetModel = sourceQualifiedModel(target?.model);
    if (!targetModel)
        return { drop: 'missing_target_model' };
    const claimed = claimRuleId(entry, seenIds);
    if ('drop' in claimed)
        return { drop: claimed.drop };
    const id = claimed.id;
    // A model the catalog does not list cannot be validated here; the decision
    // reports it as `target_unavailable` instead of silently dropping the rule.
    // Without a catalog only the structural checks above apply.
    const options = catalog?.optionsFor(targetModel);
    const effort = optionalEffort(target?.effort, options);
    if (effort === null)
        return { drop: 'invalid_effort' };
    const contextWindow = optionalContextWindow(target?.context_window, options);
    if (contextWindow === null)
        return { drop: 'invalid_context_window' };
    return {
        rule: buildRule({ id, parentModel, targetModel, effort, contextWindow }),
        drop: 'missing_parent_model',
    };
}
/**
 * Web keeps an absent id as an empty string, and only a real id can collide, so two id-less
 * rules both survive and both report an empty `rule_id`.
 */
function claimRuleId(entry, seenIds) {
    const id = nonEmptyString(entry.id) ?? '';
    if (!id)
        return { id };
    if (seenIds.has(id))
        return { drop: 'duplicate_id' };
    seenIds.add(id);
    return { id };
}
function buildRule(input) {
    return {
        id: input.id,
        parentModel: input.parentModel,
        targetModel: input.targetModel,
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(input.contextWindow === undefined ? {} : { contextWindow: input.contextWindow }),
    };
}
/**
 * `undefined` = not written; `null` = written but unusable. Validation mirrors what the model
 * resolver accepts for the same model, so an accepted rule can never make child creation throw.
 * `default` always means "the target model's own default effort", whether or not the catalog
 * lists that literal option.
 */
function optionalEffort(value, options) {
    if (value === undefined)
        return undefined;
    const requested = nonEmptyString(value);
    if (!requested)
        return null;
    if (options === undefined)
        return requested;
    return usableEffort(requested, options) ? requested : null;
}
function usableEffort(requested, options) {
    if (options.thinkingMode === 'forced_off')
        return isThinkingEffortDisabled(requested);
    if (requested === 'default')
        return true;
    const declared = options.effortOptions;
    if (declared)
        return listedEffortUsable(declared, requested);
    if (options.switchableThinking)
        return requested === 'on' || requested === 'off';
    if (options.defaultEffort !== undefined)
        return requested === options.defaultEffort;
    return false;
}
/** `resolveListedEffort`: an explicit off is accepted for a level list that declares no switch. */
function listedEffortUsable(declared, requested) {
    if (declared.includes(requested))
        return true;
    return requested === 'off' && !declared.includes('on') && !declared.includes('off');
}
/**
 * `undefined` = not written; `null` = written but unusable. A declared option list is binding;
 * without one the value must fit `limit.context`. A catalog entry that declares neither cannot
 * resolve a requested window at all (`MODEL_LIMIT_UNAVAILABLE`), so the rule is dropped.
 */
function optionalContextWindow(value, options) {
    if (value === undefined)
        return undefined;
    if (!usableContextWindow(value))
        return null;
    if (options === undefined)
        return value;
    return contextWindowFits(value, options) ? value : null;
}
function usableContextWindow(value) {
    return (typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= MAX_CONTEXT_WINDOW);
}
function contextWindowFits(value, options) {
    const declared = options.contextWindowOptions;
    if (declared)
        return declared.includes(value);
    if (options.contextLimit === undefined)
        return false;
    return value <= options.contextLimit;
}
function sourceQualifiedModel(value) {
    const model = nonEmptyString(value);
    return model && parseSourceQualifiedModelKey(model) ? model : undefined;
}
function nonEmptyString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=subagent-model-rules.js.map