import { getRuntimePresetKey, resolveModelAvailability, resolveModelReplacement, } from '@mavis/config';
import { ThinkingLevel } from '@mavis/protocol';
import { MANAGED_MINIMAX_PROVIDER_ID } from '../identity.js';
import { modelConfigForRef } from './list-models.js';
import { resolveLegacyMinimaxModel, sanitizeStoredModelParameters } from './model-selection.js';
import { CUSTOM_PROVIDER_ID_PREFIX, formatModelKey, parseSourceQualifiedModelKey, } from '../resolution/model-key.js';
import { isMiniMaxM3ThinkingMode, isThinkingEffortDisabled, resolveMiniMaxM3ThinkingMode, normalizeModelThinkingEffort, normalizeModelThinkingEffortOptions, resolveDefaultThinkingEffort, modelRefForModel, } from '../resolution/model-ref.js';
/**
 * The one model-selection path shared by Session definition capture and the
 * Agent Config effective preview. It intentionally returns `undefined` when
 * the Runtime has no default yet, so a Config read stays available while
 * setup is incomplete; an invalid explicit Agent selection still fails.
 */
export function resolveEffectiveAgentModelSelection(input) {
    const retired = input.replaceRetired
        ? replaceRetiredSourceModel(input.config, input.sources)
        : undefined;
    let resolved;
    try {
        resolved = resolveAgentModelSelection({
            config: input.config,
            sources: retired?.sources ?? input.sources,
        });
    }
    catch (error) {
        if (error instanceof AgentModelSelectionError && error.code === 'MODEL_SELECTION_INCOMPLETE') {
            return undefined;
        }
        throw error;
    }
    const availability = resolveModelAvailability({
        config: input.config,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        preset: getRuntimePresetKey(),
        source: 'config_default',
    });
    if (availability.available) {
        return retired ? { ...resolved, replacedFrom: retired.replacedFrom } : resolved;
    }
    throw new AgentModelSelectionError('MODEL_SELECTION_INVALID', availability.message);
}
/**
 * The winning model source with a retired official model swapped for its
 * replacement (Runtime default, else delivered default). The replaced group
 * keeps no effort/limits: they belonged to the retired model.
 *
 * With no source naming a model (an AUTO Agent), the Runtime default is the
 * model this read runs, so it is checked the same way. Its replacement is
 * inserted ahead of the Runtime default that `withRuntimeDefault` appends;
 * sources below the winning model never contribute, so the retired default's
 * effort, context and variant stay behind.
 */
function replaceRetiredSourceModel(config, sources) {
    const index = sources.findIndex(({ selection }) => selection?.model !== undefined);
    const source = index < 0 ? undefined : sources[index];
    const parsed = parseSourceQualifiedModelKey(source ? source.selection?.model : config.defaultModel);
    if (!parsed)
        return undefined;
    const outcome = resolveModelReplacement({
        config,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        preset: getRuntimePresetKey(),
        fallbacks: source ? [parseSourceQualifiedModelKey(config.defaultModel)] : [],
    });
    if (outcome.kind !== 'replaced')
        return undefined;
    const model = formatModelKey(outcome.model.providerId, outcome.model.modelId);
    const next = [...sources];
    if (source) {
        next[index] = {
            source: source.source,
            selection: { model },
            ...(source.requireCatalog ? { requireCatalog: true } : {}),
        };
    }
    else {
        next.push({ source: 'runtime-default', selection: { model } });
    }
    return {
        sources: next,
        replacedFrom: { providerId: parsed.providerId, modelId: parsed.modelId },
    };
}
/** Config editing must remain available when a previously selected model was removed. */
export function previewAgentModelSelection(input) {
    try {
        return resolveEffectiveAgentModelSelection(input);
    }
    catch (error) {
        if (error instanceof AgentModelSelectionError)
            return undefined;
        throw error;
    }
}
/**
 * Validates the model group retained by a managed Builtin rebuild.  Builtin
 * canonical storage opens before ModelSystem; once the catalog is available,
 * its historical group must be treated exactly like an Agent selection, then
 * fall back to an explicit bundled group as one whole group rather than
 * retaining stale limits or effort.
 */
export function resolveBuiltinAgentModelGroup(input) {
    const candidates = [
        {
            source: 'builtin-previous',
            selection: input.previous,
        },
        {
            source: 'builtin-bundled',
            selection: input.bundled,
        },
    ];
    for (const candidate of candidates) {
        if (!candidate.selection?.model)
            continue;
        try {
            const resolved = resolveAgentModelSelection({
                config: input.config,
                sources: [
                    {
                        source: candidate.source,
                        selection: candidate.selection,
                        requireCatalog: true,
                        defaultMissingEffortOff: true,
                    },
                ],
            });
            const availability = resolveModelAvailability({
                config: input.config,
                providerId: resolved.providerId,
                modelId: resolved.modelId,
                preset: getRuntimePresetKey(),
                source: 'config_default',
            });
            if (!availability.available)
                continue;
            return {
                model: formatModelKey(resolved.providerId, resolved.modelId),
                ...(resolved.effort ? { effort: resolved.effort } : {}),
                ...(resolved.contextWindow === undefined ? {} : { contextWindow: resolved.contextWindow }),
                ...(resolved.maxOutputTokens === undefined
                    ? {}
                    : { maxOutputTokens: resolved.maxOutputTokens }),
            };
        }
        catch {
            // A legacy `.builtin` model/effort/limit group is not user-authored
            // runtime state. Invalid catalog drift deliberately proceeds to the
            // next whole-group fallback below.
        }
    }
    return undefined;
}
export class AgentModelSelectionError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'AgentModelSelectionError';
    }
}
/**
 * Resolves one coherent `model + effort + contextWindow + maxOutputTokens`
 * group. A source that supplies a model starts a fresh group: lower-priority
 * effort or limits cannot leak from a different model. A source without a
 * model may still narrow the inherited group.
 */
export function resolveAgentModelSelection(input) {
    const context = resolveSelectionContext(input);
    assertExplicitEffort(input.config, context);
    const { sources, modelIndex, modelSource, model, modelConfig, contributors, inheritedSource } = context;
    if (model.providerId === MANAGED_MINIMAX_PROVIDER_ID &&
        input.config.minimaxModelSource !== 'minimax_api_key')
        return resolveManagedAgentSelection(input.config, context);
    const effort = resolveEffort({
        modelConfig,
        providerId: model.providerId,
        modelId: model.modelId,
        value: firstString(contributors, 'effort'),
        source: sourceFor(contributors, 'effort') ?? modelSource.source,
        modelKey: formatModelKey(model.providerId, model.modelId),
        ...(modelSource.usesRuntimeDefaultVariant
            ? { runtimeDefaultVariant: input.config.defaultModelVariant }
            : {}),
        defaultMissingEffortOff: defaultsMissingEffortOff(sources, modelIndex, modelSource),
    });
    const contextWindow = resolveContextWindow({ contributors, modelSource, modelConfig });
    const maxOutputTokens = resolveLimit({
        field: 'maxOutputTokens',
        requested: firstNumber(contributors, 'maxOutputTokens'),
        source: sourceFor(contributors, 'maxOutputTokens') ?? modelSource.source,
        physicalLimit: positiveLimit(modelConfig?.limit?.output),
    });
    return {
        providerId: model.providerId,
        modelId: model.modelId,
        source: modelSource.source,
        ...(inheritedSource ? { inheritedSource: inheritedSource.source } : {}),
        ...(effort ? { effort } : {}),
        ...(contextWindow.effective === undefined ? {} : { contextWindow: contextWindow.effective }),
        ...(maxOutputTokens.effective === undefined
            ? {}
            : { maxOutputTokens: maxOutputTokens.effective }),
        diagnostics: Object.freeze([...contextWindow.diagnostics, ...maxOutputTokens.diagnostics]),
    };
}
function managedAgentThinkingInput(effort) {
    if (effort === 'off' || effort === 'on')
        return { reasoning: effort === 'on' };
    return effort === undefined ? {} : { thinking: { effort } };
}
function resolveManagedAgentSelection(config, context) {
    const { modelSource, contributors } = context;
    const snapshotSource = contributors.find((source) => source.parameterSnapshot !== undefined);
    validateManagedAgentOverrides(context, snapshotSource);
    const effort = firstString(contributors, 'effort');
    const parameterSnapshot = {
        context: managedParameterOrigin(contributors, snapshotSource, 'contextWindow', 'context'),
        effort: managedParameterOrigin(contributors, snapshotSource, 'effort', 'effort'),
    };
    const contextWindow = managedContextLimit({
        requested: firstNumber(contributors, 'contextWindow'),
        source: contributorFor(contributors, 'contextWindow'),
        modelConfig: context.modelConfig,
    });
    const ref = managedAgentModelRef(config, context, {
        effort,
        parameterSnapshot,
        contextLimit: contextWindow.contextLimit,
    });
    const output = resolveLimit({
        field: 'maxOutputTokens',
        requested: firstNumber(contributors, 'maxOutputTokens'),
        source: sourceFor(contributors, 'maxOutputTokens') ?? modelSource.source,
        physicalLimit: positiveLimit(context.modelConfig?.limit?.output),
    });
    return managedAgentSelectionResult(context, ref, {
        parameterSnapshot,
        output,
        diagnostics: contextWindow.diagnostics,
    });
}
/**
 * The context window a managed source asks for, after dropping one the current
 * catalog no longer offers from a source that tolerates catalog drift. Only an
 * Agent definition opts in, and only when the model still declares a default
 * window to fall back to; everything else keeps the strict 400.
 */
function managedContextLimit(input) {
    const { requested, source, modelConfig } = input;
    if (requested === undefined || source?.dropUnavailableContextWindow !== true) {
        return { contextLimit: requested, diagnostics: [] };
    }
    if (!isManagedContextWindowUnavailable(requested, modelConfig)) {
        return { contextLimit: requested, diagnostics: [] };
    }
    const effective = positiveLimit(modelConfig?.limit?.context);
    // No default window to fall back to: keep the strict failure rather than
    // silently running the model without any context limit at all.
    if (effective === undefined)
        return { contextLimit: requested, diagnostics: [] };
    const options = modelConfig?.contextWindowOptions?.filter((value) => positiveLimit(value) !== undefined);
    return {
        contextLimit: undefined,
        diagnostics: [
            {
                code: 'context_window_clamped',
                source: source.source,
                requested,
                effective,
                physicalLimit: options?.length ? Math.max(...options) : effective,
            },
        ],
    };
}
/** Mirrors `validateManagedContext` in resolution/model-ref.ts, minus the value shape check. */
function isManagedContextWindowUnavailable(requested, modelConfig) {
    if (modelConfig?.parameterErrors?.contextOptions)
        return true;
    const allowed = modelConfig?.contextWindowOptions ??
        (typeof modelConfig?.limit?.context === 'number' ? [modelConfig.limit.context] : []);
    return !allowed.includes(requested);
}
/** An effort switch owns reasoning and variant; any other switch keeps them as given. */
function managedSwitchParameters(contributors) {
    const switchSource = contributors.find(({ selection }) => selection?.effort === 'on' ||
        selection?.effort === 'off' ||
        selection?.reasoning !== undefined ||
        selection?.variant !== undefined);
    const switchByEffort = switchSource?.selection?.effort === 'on' || switchSource?.selection?.effort === 'off';
    return {
        switchByEffort,
        reasoning: switchByEffort ? undefined : switchSource?.selection?.reasoning,
        variant: switchByEffort ? undefined : switchSource?.selection?.variant,
    };
}
function managedAgentModelRef(config, context, input) {
    const { effort, parameterSnapshot, contextLimit } = input;
    const { modelSource, model, modelConfig, contributors } = context;
    const snapshotSource = contributors.find((source) => source.parameterSnapshot !== undefined);
    const { switchByEffort, reasoning, variant } = managedSwitchParameters(contributors);
    return modelRefForModel(model.providerId, model.modelId, modelConfig, {
        managed: true,
        ...(snapshotSource?.parameterSnapshot ? { parameterSnapshot } : {}),
        ...managedAgentThinkingInput(effort),
        ...(reasoning === undefined ? {} : { reasoning }),
        variant: variant ??
            (!switchByEffort && modelSource.usesRuntimeDefaultVariant
                ? config.defaultModelVariant
                : undefined),
        contextLimit,
    });
}
function managedAgentSelectionResult(context, ref, input) {
    const { parameterSnapshot, output, diagnostics } = input;
    const { model, modelSource, inheritedSource } = context;
    return {
        ...model,
        source: modelSource.source,
        ...(inheritedSource ? { inheritedSource: inheritedSource.source } : {}),
        reasoning: ref.thinking_level !== ThinkingLevel.OFF,
        parameterSnapshot,
        effort: ref.thinking_effort ?? (ref.thinking_level === ThinkingLevel.OFF ? 'off' : undefined),
        ...(ref.context_window === undefined ? {} : { contextWindow: ref.context_window }),
        ...(output.effective === undefined ? {} : { maxOutputTokens: output.effective }),
        diagnostics: Object.freeze([...diagnostics, ...output.diagnostics]),
    };
}
function validateManagedAgentOverrides(context, snapshotSource) {
    const { model, modelConfig, contributors } = context;
    if (!snapshotSource?.parameterSnapshot)
        return;
    // A new partial override cannot borrow the inherited group's acceptance.
    // Validate only its winning fields before freezing the merged selection.
    const unacceptedEffort = unacceptedManagedField(contributors, 'effort');
    const unacceptedReasoning = unacceptedManagedField(contributors, 'reasoning');
    modelRefForModel(model.providerId, model.modelId, modelConfig, {
        managed: true,
        ...managedAgentThinkingInput(unacceptedEffort),
        ...(unacceptedReasoning === undefined ? {} : { reasoning: unacceptedReasoning }),
        variant: unacceptedManagedField(contributors, 'variant'),
        contextLimit: managedContextLimit({
            requested: unacceptedManagedField(contributors, 'contextWindow'),
            source: contributorFor(contributors, 'contextWindow'),
            modelConfig,
        }).contextLimit,
    });
}
function unacceptedManagedField(contributors, field) {
    const contributor = contributorFor(contributors, field);
    return contributor?.parameterSnapshot ? undefined : contributor?.selection?.[field];
}
function managedParameterOrigin(contributors, snapshotSource, field, key) {
    const contributor = contributors.find(({ selection }) => selection?.[field] !== undefined);
    if ((!contributor || contributor === snapshotSource) && snapshotSource?.parameterSnapshot) {
        return snapshotSource.parameterSnapshot[key];
    }
    return contributor ? 'selection' : 'default';
}
function resolveSelectionContext(input) {
    const sources = withRuntimeDefault(input.config, input.sources);
    const modelIndex = sources.findIndex(({ selection }) => selection?.model !== undefined);
    if (modelIndex < 0) {
        throw new AgentModelSelectionError('MODEL_SELECTION_INCOMPLETE', 'No runtime or Agent model is configured.');
    }
    const modelSource = requiredSource(sources, modelIndex);
    const parsedModel = parseModel(modelSource.selection?.model, modelSource.source);
    const { model, modelConfig } = resolveModelCatalogReference(input.config, parsedModel, modelSource);
    // Only sources at or above the model source may contribute field overrides,
    // except when a new Task target Agent explicitly pins the same model as its
    // parent and inherits the parent's unconfigured parameters.
    const baseContributors = sources.slice(0, modelIndex + 1);
    const inheritedSource = modelSource.inheritSameModelSource
        ? findSameModelFallbackSource(input.config, sources.slice(modelIndex + 1), model)
        : undefined;
    const contributors = inheritedSource ? [...baseContributors, inheritedSource] : baseContributors;
    assertRequiredCatalogModel(modelSource, modelConfig, model);
    return { sources, modelIndex, modelSource, model, modelConfig, contributors, inheritedSource };
}
function findSameModelFallbackSource(config, lowerSources, model) {
    const nextModelSource = lowerSources.find(({ selection }) => selection?.model !== undefined);
    if (!nextModelSource?.selection?.model)
        return undefined;
    const canonical = canonicalSelectionModelKey(config, nextModelSource.selection.model, {
        allowCustomProviderPrefixFallback: nextModelSource.allowCustomProviderPrefixFallback === true,
    });
    return canonical === formatModelKey(model.providerId, model.modelId)
        ? nextModelSource
        : undefined;
}
function resolveContextWindow(input) {
    const contextDefault = positiveLimit(input.modelConfig?.limit?.context);
    const contextOptions = input.modelConfig?.contextWindowOptions?.filter((value) => positiveLimit(value) !== undefined);
    const physicalLimit = contextOptions?.length ? Math.max(...contextOptions) : contextDefault;
    return resolveLimit({
        field: 'contextWindow',
        requested: firstNumber(input.contributors, 'contextWindow'),
        source: sourceFor(input.contributors, 'contextWindow') ?? input.modelSource.source,
        defaultLimit: contextDefault,
        physicalLimit,
    });
}
function assertRequiredCatalogModel(source, modelConfig, model) {
    if (!source.requireCatalog || (modelConfig && modelConfig.enabled !== false))
        return;
    throw new AgentModelSelectionError('MODEL_SELECTION_INVALID', `Model ${formatModelKey(model.providerId, model.modelId)} from ${source.source} is unavailable in the current catalog.`);
}
/**
 * 要求显式强度的一级给了模型却没给强度：模型有可选的强度就报错并列出可选值；
 * 强制关闭思考、没有声明档位的模型没有可选值，照常放行。
 */
function assertExplicitEffort(config, context) {
    const { modelSource, model, modelConfig, contributors } = context;
    if (!modelSource.requireExplicitEffort)
        return;
    const given = contributors.some(({ selection }) => selection?.effort !== undefined ||
        selection?.reasoning !== undefined ||
        selection?.variant !== undefined);
    if (given)
        return;
    const choices = selectableEfforts(config, model, modelConfig);
    if (!choices)
        return;
    throw new AgentModelSelectionError('MODEL_EFFORT_REQUIRED', `Model ${formatModelKey(model.providerId, model.modelId)} from ${modelSource.source} requires an explicit thinking effort: ${choices.join(', ')}.`);
}
/** 模型可以选的思考强度，和强度解析接受的值保持一致；没有可选值时返回 undefined。 */
export function selectableEfforts(config, model, modelConfig) {
    if (modelConfig?.thinking_config?.mode === 'forced_off')
        return undefined;
    // 只有非 custom_provider 的 MiniMax M3 走 on/off 开关。
    const nativeModelId = model.providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX)
        ? undefined
        : model.modelId;
    if (resolveMiniMaxM3ThinkingMode(nativeModelId, modelConfig))
        return ['on', 'off'];
    return (normalizeModelThinkingEffortOptions(modelConfig?.thinking?.effortOptions) ??
        managedSwitchEfforts(config, model, modelConfig));
}
/** 没有档位时，只有托管 MiniMax 模型还能用 on/off 开关思考；其他模型不接受任何强度。 */
function managedSwitchEfforts(config, model, modelConfig) {
    const managed = model.providerId === MANAGED_MINIMAX_PROVIDER_ID &&
        config.minimaxModelSource !== 'minimax_api_key';
    const mode = modelConfig?.thinking_config?.mode;
    if (!managed || mode === 'forced_on')
        return undefined;
    if (mode === 'switchable')
        return ['on', 'off'];
    // 旧版目录靠 thinking / none-thinking 两个 variant 开关思考，两个都能用才算可选。
    const usable = (name) => {
        const variant = modelConfig?.variants?.[name];
        return variant !== undefined && variant.disabled !== true;
    };
    return usable('thinking') && usable('none-thinking') ? ['on', 'off'] : undefined;
}
/**
 * 按选模型时同样的规则把模型 key 规范成 `<providerId>/<modelId>`，用来判断两种写法是否
 * 指同一个模型；`allowCustomProviderPrefixFallback` 兼容不带 `custom_provider:` 前缀的旧写法。
 */
export function canonicalSelectionModelKey(config, value, options = {}) {
    const parsed = parseSourceQualifiedModelKey(value);
    if (!parsed)
        return undefined;
    const { model } = resolveModelCatalogReference(config, parsed, {
        source: 'model-key',
        ...(options.allowCustomProviderPrefixFallback
            ? { allowCustomProviderPrefixFallback: true }
            : {}),
    });
    return formatModelKey(model.providerId, model.modelId);
}
function withRuntimeDefault(config, sources) {
    const parsed = parseSourceQualifiedModelKey(config.defaultModel);
    // Resolve only the selected default; an unused stale default must not block
    // an explicit Agent model. Do not carry its old variant to a replacement.
    const replacement = parsed && !sources.some(({ selection }) => selection?.model !== undefined)
        ? resolveLegacyMinimaxModel(config, parsed)
        : undefined;
    const model = replacement
        ? formatModelKey(replacement.providerId, replacement.modelId)
        : config.defaultModel;
    const sanitized = !replacement && parsed
        ? sanitizeStoredModelParameters(config, parsed.providerId, parsed.modelId, {
            variant: config.defaultModelVariant,
            thinking: config.defaultModelThinking,
            contextLimit: config.defaultModelContextWindow,
        })
        : undefined;
    return [
        ...sources,
        {
            source: 'runtime-default',
            selection: model
                ? {
                    model,
                    ...(sanitized
                        ? {
                            effort: sanitized.thinking?.effort,
                            contextWindow: sanitized.contextLimit,
                        }
                        : {}),
                }
                : undefined,
            usesRuntimeDefaultVariant: !replacement &&
                (config.defaultModelVariant === undefined || sanitized?.variant !== undefined),
            // Route availability owns Runtime-default drift diagnostics. Agent-owned
            // groups are catalog-gated above; a retired default still reaches the
            // same stable route failure rather than becoming an ambiguous parse error.
            requireCatalog: false,
        },
    ];
}
function requiredSource(sources, index) {
    const source = sources[index];
    if (!source)
        throw new Error('Agent model selection source is missing.');
    return source;
}
function parseModel(value, source) {
    const parsed = parseSourceQualifiedModelKey(value);
    if (!parsed) {
        throw new AgentModelSelectionError(value === undefined ? 'MODEL_SELECTION_INCOMPLETE' : 'MODEL_SELECTION_INVALID', `Model selection from ${source} must use provider/model syntax.`);
    }
    return parsed;
}
function resolveModelCatalogReference(config, model, source) {
    const modelConfig = modelConfigForRef(config, model.providerId, model.modelId);
    if (!source.allowCustomProviderPrefixFallback ||
        modelConfig ||
        model.providerId === MANAGED_MINIMAX_PROVIDER_ID ||
        Object.hasOwn(config.provider, model.providerId)) {
        return { model, modelConfig };
    }
    if (model.source !== 'provider')
        return { model, modelConfig };
    const providerId = `${CUSTOM_PROVIDER_ID_PREFIX}${model.providerKey}`;
    const customModelConfig = modelConfigForRef(config, providerId, model.modelId);
    return customModelConfig
        ? { model: { providerId, modelId: model.modelId }, modelConfig: customModelConfig }
        : { model, modelConfig };
}
function resolveEffort(input) {
    const requested = normalizeModelThinkingEffort(input.value);
    const forced = resolveForcedEffort(input, requested);
    if (forced.handled)
        return forced.effort;
    return resolveSwitchableOrCatalogEffort(input, requested);
}
function resolveForcedEffort(input, requested) {
    const mode = input.modelConfig?.thinking_config?.mode;
    if (mode === 'forced_off') {
        if (!requested || isThinkingEffortDisabled(requested))
            return { handled: true, effort: 'off' };
        return throwUnsupportedEffort(input, requested);
    }
    if (mode === 'forced_on' && !requested)
        return { handled: true };
    if (mode === 'forced_on' && requested && isThinkingEffortDisabled(requested)) {
        return throwUnsupportedEffort(input, requested);
    }
    return { handled: false };
}
function resolveSwitchableOrCatalogEffort(input, requested) {
    const miniMaxM3Mode = resolveMiniMaxM3ThinkingMode(input.providerId.startsWith(CUSTOM_PROVIDER_ID_PREFIX) ? undefined : input.modelId, input.modelConfig, input.runtimeDefaultVariant);
    if (miniMaxM3Mode) {
        if (!requested)
            return miniMaxM3Mode;
        return isMiniMaxM3ThinkingMode(requested)
            ? requested
            : throwUnsupportedEffort(input, requested);
    }
    const options = normalizeModelThinkingEffortOptions(input.modelConfig?.thinking?.effortOptions);
    if (options)
        return resolveListedEffort(input, options, requested);
    return resolveUnlistedEffort(input, requested);
}
function resolveListedEffort(input, options, requested) {
    if (!requested) {
        return input.defaultMissingEffortOff
            ? 'off'
            : resolveDefaultThinkingEffort(options, input.modelConfig?.thinking?.defaultEffort);
    }
    if (requested === 'off' && !isOnOffThinkingOptions(options))
        return 'off';
    if (options.includes(requested))
        return requested;
    return throwUnsupportedEffort(input, requested);
}
function isOnOffThinkingOptions(options) {
    return options.includes('on') || options.includes('off');
}
function resolveUnlistedEffort(input, requested) {
    if (!requested)
        return undefined;
    return throwUnsupportedEffort(input, requested);
}
function throwUnsupportedEffort(input, requested) {
    throw new AgentModelSelectionError('MODEL_EFFORT_UNSUPPORTED', `Thinking effort "${requested}" from ${input.source} is unavailable for ${input.modelKey}.`);
}
function resolveLimit(input) {
    if (input.requested === undefined) {
        return { effective: input.defaultLimit ?? input.physicalLimit, diagnostics: [] };
    }
    if (!Number.isSafeInteger(input.requested) || input.requested <= 0) {
        throw new AgentModelSelectionError('MODEL_LIMIT_INVALID', `${input.field} from ${input.source} must be a positive safe integer.`);
    }
    if (input.physicalLimit === undefined) {
        throw new AgentModelSelectionError('MODEL_LIMIT_UNAVAILABLE', `${input.field} from ${input.source} requires a catalog physical limit.`);
    }
    const effective = Math.min(input.requested, input.physicalLimit);
    const code = input.field === 'contextWindow' ? 'context_window_clamped' : 'max_output_tokens_clamped';
    return {
        effective,
        diagnostics: effective === input.requested
            ? []
            : [
                {
                    code,
                    source: input.source,
                    requested: input.requested,
                    effective,
                    physicalLimit: input.physicalLimit,
                },
            ],
    };
}
function firstString(sources, field) {
    for (const source of sources) {
        const value = source.selection?.[field];
        if (typeof value === 'string')
            return value;
    }
    return undefined;
}
function firstNumber(sources, field) {
    for (const source of sources) {
        const value = source.selection?.[field];
        if (typeof value === 'number')
            return value;
    }
    return undefined;
}
function contributorFor(sources, field) {
    return sources.find((source) => source.selection?.[field] !== undefined);
}
function sourceFor(sources, field) {
    return contributorFor(sources, field)?.source;
}
function defaultsMissingEffortOff(sources, modelIndex, modelSource) {
    if (modelSource.defaultMissingEffortOff === true)
        return true;
    return (modelSource.source === 'runtime-default' &&
        sources.slice(0, modelIndex).some((source) => source.defaultMissingEffortOff === true));
}
function positiveLimit(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
//# sourceMappingURL=agent-model-selection.js.map