import { isAdvisorReleasedInConfig, resolveAdvisorSwitch } from '@mavis/config';
import { lookupLocalModelLimits } from '../../../infra/config/model-catalog.js';
import { MANAGED_MINIMAX_PROVIDER_ID, MINIMAX_API_PROVIDER_ID } from '../identity.js';
import { parseProviderId, parseSourceQualifiedModelKey } from '../resolution/model-key.js';
import { BYOK_FALLBACK_CONTEXT_WINDOW, CODEX_OAUTH_FALLBACK_CONTEXT_WINDOW, isCodexOAuthProviderConfig, } from '../resolution/model-resolver-byok.js';
import { AgentModelSelectionError, resolveEffectiveAgentModelSelection, } from './agent-model-selection.js';
import { modelConfigForRef } from './list-models.js';
const DROPPABLE_PARAMETER = {
    MODEL_EFFORT_UNSUPPORTED: 'effort',
    MODEL_LIMIT_INVALID: 'contextWindow',
    MODEL_LIMIT_UNAVAILABLE: 'contextWindow',
};
/**
 * Whether this build ships the advisor (`beta.advisor`: on in every channel by default; an
 * explicit `beta.advisor: false` turns it off).
 * A product config carries the value it resolved for its package; one without it (a bare
 * runtime config) resolves for this process, the same way `getConfig()` would.
 */
export function isAdvisorReleased(config) {
    return isAdvisorReleasedInConfig(config);
}
/**
 * Single source of truth for whether a stored advisor is usable and with which limits, read
 * the way the main model's selection is (reads fall back, saves validate strictly). It resolves
 * with the same catalog and route rules as an Agent model, without reading credentials. An
 * effort or window the model no longer accepts falls back to the model default instead of
 * disabling the advisor; only an unusable model leaves no advisor. Writes keep the strict
 * {@link validateAdvisorModel}. Never throws. A build without the advisor, or with the global
 * switch (`advisor.enabled`) off, reads every stored one as none, so no Turn offers the tool and
 * every listing shows it off; what is stored stays, so turning the switch on brings it back.
 */
export function readAdvisorSelection(config, stored) {
    if (!resolveAdvisorSwitch(config))
        return { selection: { enabled: false }, dropped: [] };
    return readStoredAdvisorSelection(config, stored);
}
/**
 * {@link readAdvisorSelection} without the switch: the stored selection with the parameters its
 * model no longer accepts set aside. Writes merge onto this, so one made while the switch is off
 * keeps the stored model.
 */
export function readStoredAdvisorSelection(config, stored) {
    const dropped = [];
    let selection = stored;
    if (hasParameter(selection, 'contextWindow')) {
        selection = withoutParameter(selection, 'contextWindow');
        dropped.push('contextWindow');
    }
    const model = selection.model;
    if (!model)
        return { selection, dropped };
    for (;;) {
        try {
            const advisor = validateAdvisorModel(config, { ...selection, model });
            return { selection, dropped, ...(selection.enabled ? { advisor } : {}) };
        }
        catch (error) {
            const parameter = error instanceof AgentModelSelectionError ? DROPPABLE_PARAMETER[error.code] : undefined;
            if (!parameter || !hasParameter(selection, parameter)) {
                return { selection, dropped, failure: selectionFailure(error) };
            }
            selection = withoutParameter(selection, parameter);
            dropped.push(parameter);
        }
    }
}
function hasParameter(selection, parameter) {
    return parameter === 'effort'
        ? selection.thinking?.effort !== undefined
        : selection.contextWindow !== undefined;
}
function withoutParameter(selection, parameter) {
    const { thinking, contextWindow, ...rest } = selection;
    return {
        ...rest,
        ...(parameter === 'effort' || thinking === undefined ? {} : { thinking }),
        ...(parameter === 'contextWindow' || contextWindow === undefined ? {} : { contextWindow }),
    };
}
function selectionFailure(error) {
    return error instanceof AgentModelSelectionError
        ? { code: error.code, message: error.message }
        : { code: 'UNKNOWN', message: error instanceof Error ? error.message : String(error) };
}
/**
 * The strict form of {@link readAdvisorSelection} for selection writes: the same resolution, but
 * an unusable model, effort or window throws the catalog's `AgentModelSelectionError`.
 */
/**
 * An advisor never triggers compaction; its input size is bounded by the main conversation, so
 * capping a multi-window model at its smaller compaction default only forces truncation and busts
 * the prompt cache. Resolve to the largest declared `contextWindowOptions` entry when valid.
 */
function maxDeclaredAdvisorContextWindow(config, modelKey) {
    const parsed = parseSourceQualifiedModelKey(modelKey);
    if (!parsed)
        return undefined;
    const modelConfig = modelConfigForRef(config, parsed.providerId, parsed.modelId);
    if (!modelConfig || modelConfig.parameterErrors?.contextOptions)
        return undefined;
    const options = modelConfig.contextWindowOptions?.filter((value) => Number.isSafeInteger(value) && value > 0);
    return options && options.length > 0 ? Math.max(...options) : undefined;
}
export function validateAdvisorModel(config, selection) {
    const effort = selection.thinking?.effort;
    const maxContextWindow = maxDeclaredAdvisorContextWindow(config, selection.model);
    const resolved = resolveEffectiveAgentModelSelection({
        config,
        sources: [
            {
                source: 'session-advisor',
                selection: {
                    model: selection.model,
                    ...(effort === undefined ? {} : { effort }),
                    ...(maxContextWindow === undefined ? {} : { contextWindow: maxContextWindow }),
                },
                requireCatalog: true,
            },
        ],
    });
    if (!resolved) {
        throw new AgentModelSelectionError('MODEL_SELECTION_INCOMPLETE', 'No advisor model selected.');
    }
    return withLimitFallback(config, resolved);
}
/** Catalog limits first; otherwise the same fallback window the local model resolver uses. */
function withLimitFallback(config, resolved) {
    const isMinimaxApiRoute = resolved.providerId === MINIMAX_API_PROVIDER_ID ||
        (resolved.providerId === MANAGED_MINIMAX_PROVIDER_ID &&
            config.minimaxModelSource === 'minimax_api_key');
    const fallback = lookupLocalModelLimits(isMinimaxApiRoute ? MANAGED_MINIMAX_PROVIDER_ID : resolved.providerId, resolved.modelId);
    const contextFallback = resolveAdvisorFallbackContextWindow(config, resolved.providerId, isMinimaxApiRoute, fallback);
    return {
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        ...(resolved.effort === undefined ? {} : { effort: resolved.effort }),
        contextWindow: resolved.contextWindow ?? contextFallback,
        maxOutputTokens: resolved.maxOutputTokens ?? fallback.maxTokens,
    };
}
function resolveAdvisorFallbackContextWindow(config, providerId, isMinimaxApiRoute, fallback) {
    if (isMinimaxApiRoute) {
        return fallback.fromCatalog ? fallback.contextWindow : BYOK_FALLBACK_CONTEXT_WINDOW;
    }
    const parsed = parseProviderId(providerId);
    if (parsed?.source === 'custom_provider') {
        const providerConfig = config.custom_provider?.[parsed.providerKey];
        return isCodexOAuthProviderConfig(providerConfig)
            ? CODEX_OAUTH_FALLBACK_CONTEXT_WINDOW
            : BYOK_FALLBACK_CONTEXT_WINDOW;
    }
    return fallback.contextWindow;
}
//# sourceMappingURL=advisor-selection.js.map