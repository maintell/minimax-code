import { DEFAULT_LOCAL_PI_API, lookupLocalModelLimits, lookupLocalCatalogModel, positive, } from '../../../infra/config/model-catalog.js';
import {} from '@earendil-works/pi-ai';
import { canResolveGatewayFileUploadEndpoint, DEFAULT_MAX_IMAGES_PER_REQUEST, knownMaxImagesPerRequestForBaseUrl, normalizeMaxImagesPerRequest, } from '@mavis/agent-core/pi-turn-runner';
import { isFirstPartyMinimaxMessagesRoute, resolveModelCallRoute, resolveProviderAuthMode, resolveProviderCredential, } from '@mavis/config';
import { ThinkingLevel } from '@mavis/protocol';
import { withOpenCodeGoHeaders, withOpenRouterAttributionHeaders } from '@mavis/shared';
import { ModelAccountOnHoldError, ModelLoginRequiredError, } from '../contracts.js';
import { accountHoldSenderOf } from '../../account-hold/index.js';
import { normalizeProviderBaseUrl } from '../connectivity/provider-request.js';
import { isModelAccessApi, isModelProviderApi, MANAGED_MINIMAX_PROVIDER_ID, MINIMAX_API_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID, } from '../identity.js';
import { parseProviderId } from './model-key.js';
import { isMiniMaxM3ModelId, isMiniMaxM3ThinkingMode, isThinkingEffortDisabled, modelLimitsFromConfig, readSelectedThinkingEffort, resolveByokThinkingProtocol, supportsJsonObjectOutput, } from './model-ref.js';
import { BYOK_FALLBACK_MODEL_LIMITS, planCustomProviderResolution, planMinimaxApiResolution, readStringRecord, } from './model-resolver-byok.js';
import { buildLocalProviderHeaders, createManagedAuthRetryFetch, createManagedRequestGzipFetch, modelCallRouteView, readAgentHeaderId, stripUrlCredentials, turnPhaseHeaderFor, } from './model-resolver-helpers.js';
import { hasOpenPlatformThinkingVariants } from './openplatform-thinking.js';
import { withByokErrorAttribution } from './byok-error-attribution.js';
import { withLocalDynamicMaxTokens } from './dynamic-max-tokens.js';
import { createByokKeyLifecycle } from '../byok-keys/key-lifecycle.js';
import { sharedByokKeyPool } from '../byok-keys/key-pool.js';
import { resolveLocalRequestBodyBytes } from './file-api-capabilities.js';
import { resolveLocalFileApiGatewayAuth } from './file-api-gateway-auth.js';
import { createModelAccessLifecycle, requireModelAccessAttempt, } from '../model-access/lifecycle.js';
export const MANAGED_PROVIDER_API_KEY_PLACEHOLDER = 'sk-xxx';
const THINKING_LEVEL_TO_PI = {
    [ThinkingLevel.OFF]: 'off',
    [ThinkingLevel.MINIMAL]: 'minimal',
    [ThinkingLevel.LOW]: 'low',
    [ThinkingLevel.MEDIUM]: 'medium',
    [ThinkingLevel.HIGH]: 'high',
    [ThinkingLevel.XHIGH]: 'xhigh',
};
export class LocalModelResolver {
    options;
    defaultApi;
    requestGzipCapabilityOrigins;
    constructor(options = {}) {
        this.options = options;
        this.defaultApi = options.defaultApi ?? DEFAULT_LOCAL_PI_API;
        this.requestGzipCapabilityOrigins = options.requestGzipCapabilityOrigins ?? new Set();
    }
    async resolveModel(input) {
        const identity = requireModelIdentity(input.agentConfig);
        const providerKey = parseProviderId(identity.provider)?.providerKey ?? identity.provider;
        if (this.options.modelAccess?.requests.owns(providerKey) ||
            this.options.modelAccess?.failover?.plan(providerKey)?.grouped) {
            // An extension serves this provider: its legacy config is never read and
            // the extension's own transport reaches the upstream, so the route comes
            // from the provider id alone and no phase header is named.
            return {
                ...this.resolveAccessModel(input, identity, providerKey),
                route: resolveModelCallRoute({}, identity.provider),
            };
        }
        const providerConfig = this.options.providerConfigGetter?.() ?? this.options.providerConfig;
        const resolved = await this.resolveConfiguredModel(input, providerConfig);
        // A metric label only, so dashboards tell managed Token Plan calls from the user's keys.
        const route = resolveModelCallRoute(modelCallRouteView(providerConfig, this.options.byokConfigGetter?.()), identity.provider);
        return { ...resolved, route, ...turnPhaseHeaderFor(route) };
    }
    async resolveConfiguredModel(input, providerConfig) {
        const selected = selectModel(input.agentConfig, providerConfig, this.options);
        if (selected.byokPlan)
            return this.finishByok(input, selected);
        const switched = selectMinimaxByok(selected.identity, providerConfig, this.options);
        if (switched.byokPlan)
            return this.finishByok(input, switched);
        return this.resolveManagedModel(input, switched.identity, providerConfig);
    }
    resolveAccessModel(input, identity, providerKey) {
        const access = this.options.modelAccess;
        if (access.subscriptionAllowed?.(providerKey) === false)
            throw new Error('MODEL_ACCESS_SUBSCRIPTION_DISABLED: Agent subscriptions are disabled; enable them or choose another model');
        // The committed extension catalog states limits and wire protocol; the
        // per-attempt transport still decides the real route and may override api.
        const committed = access.catalogModel?.(providerKey, identity.modelId);
        const fallback = lookupLocalModelLimits(identity.provider, identity.modelId);
        const committedApi = committed?.provider?.api;
        const api = typeof committedApi === 'string' && isModelAccessApi(committedApi)
            ? committedApi
            : this.defaultApi;
        const resolved = this.finishResolve({
            sessionId: input.sessionId,
            turnId: input.turnId,
            agentConfig: input.agentConfig,
            ...identity,
            api,
            apiKey: '',
            baseUrl: 'https://model-access.invalid',
            contextWindow: positive(committed?.limit?.context) ||
                (fallback.fromCatalog ? fallback.contextWindow : BYOK_FALLBACK_MODEL_LIMITS.contextWindow),
            maxTokens: positive(committed?.limit?.output) || fallback.maxTokens,
            managedProvider: false,
            byokProvider: false,
            customProvider: false,
            extensionRoute: true,
        });
        return {
            ...resolved,
            // Model selection is metadata-only. The guarded stream cannot use this placeholder route.
            headers: undefined,
            fetch: undefined,
            streamFn: requireModelAccessAttempt(resolved.streamFn),
            callLifecycle: createModelAccessLifecycle(access, providerKey, {
                modelId: identity.modelId,
                ...(this.options.logger ? { logger: this.options.logger } : {}),
            }),
        };
    }
    async finishByok(input, selected) {
        const plan = selected.byokPlan;
        if (!plan || !selected.route) {
            throw new Error('LocalModelResolver: incomplete BYOK resolution plan');
        }
        const { apiKeys, ...resolvedPlan } = await resolveByokResolutionPlan(plan, this.options);
        this.logRoute(selected.identity.provider, selected.identity.modelId, selected.route);
        const resolved = this.finishResolve({
            sessionId: input.sessionId,
            turnId: input.turnId,
            agentConfig: input.agentConfig,
            ...selected.identity,
            managedProvider: false,
            byokProvider: true,
            customProvider: selected.route === 'custom_provider' && !plan.authProvider,
            ...(plan.runtimeProvider
                ? {
                    catalogModel: lookupLocalCatalogModel(plan.runtimeProvider, selected.identity.modelId),
                }
                : {}),
            ...resolvedPlan,
        });
        return apiKeys ? this.withApiKeys(resolved, apiKeys, selected.identity.provider) : resolved;
    }
    /**
     * Several enabled keys: the call picks one per request. The first key not resting stands in
     * for hooks that read `apiKey` outside the call.
     */
    withApiKeys(resolved, apiKeys, providerName) {
        const pool = this.options.byokKeyPool ?? sharedByokKeyPool();
        const first = pool.pick(apiKeys.providerKey, apiKeys.keys);
        return {
            ...resolved,
            ...(first ? { apiKey: first.value } : {}),
            callLifecycle: createByokKeyLifecycle({
                pool,
                providerKey: apiKeys.providerKey,
                providerName,
                keys: apiKeys.keys,
            }),
        };
    }
    async resolveManagedModel(input, identity, providerConfig) {
        const { provider, modelId, modelRef } = identity;
        const currentAuthContext = this.options.authContextGetter?.();
        const authContext = currentAuthContext ? { ...currentAuthContext } : undefined;
        const routingContext = this.options.routingContextGetter?.();
        const credentials = resolveLocalProviderCredentials(provider, modelRef, providerConfig, authContext);
        // 只有平台模型受影响：自带 Key、模型接入扩展和 OAuth 借用的模型都走别的分支。
        if (credentials.authMode === 'managed-login') {
            this.registerAccountHoldSender(input.turnId, authContext);
            const hold = await this.options.accountHold?.();
            if (hold)
                throw new ModelAccountOnHoldError(hold.endAt);
        }
        const limits = managedModelLimits(provider, modelId, providerConfig);
        const openAiCodex = provider === OPENAI_CODEX_PROVIDER_ID;
        const apiKey = await resolveProviderApiKey(provider, credentials.apiKey, this.options);
        const baseUrl = credentials.baseUrl ?? (openAiCodex ? limits.baseUrl : undefined);
        const usable = requireUsableCredentials(provider, apiKey, baseUrl, credentials);
        this.logRoute(provider, modelId, providerRouteForAuthMode(credentials.authMode));
        return this.finishResolve({
            sessionId: input.sessionId,
            turnId: input.turnId,
            agentConfig: input.agentConfig,
            ...identity,
            api: limits.api ?? this.defaultApi,
            apiKey: usable.apiKey,
            baseUrl: usable.baseUrl,
            contextWindow: limits.contextWindow,
            maxTokens: limits.maxTokens,
            managedProvider: credentials.authMode === 'managed-login',
            byokProvider: credentials.authMode === 'oauth',
            customProvider: false,
            configHeaders: credentials.headers,
            ...(typeof credentials.rawProviderOptions?.requestGzip === 'boolean'
                ? { providerRequestGzip: credentials.rawProviderOptions.requestGzip }
                : {}),
            catalogModel: lookupLocalCatalogModel(provider, modelId),
            ...(authContext ? { authContext } : {}),
            ...(routingContext ? { routingContext } : {}),
        });
    }
    /**
     * 失败钩子里只有 turnId：把这次解析读到的登录态按 turnId 登记，被动上报才能判断归属。
     * 没有登记入口（宿主没接封控服务）或读不到登录态时什么都不做。
     */
    registerAccountHoldSender(turnId, authContext) {
        const register = this.options.registerAccountHoldSender;
        if (!register || !authContext)
            return;
        register(turnId, accountHoldSenderOf(authContext));
    }
    finishResolve(input) {
        const contextWindow = positive(input.modelRef.context_window) || input.contextWindow;
        const maxTokens = positive(input.modelRef.max_tokens) || input.maxTokens;
        const thinking = resolveThinking(input, this.options.implicitCustomProviderThinking === true);
        const baseUrl = normalizeResolvedBaseUrl(input.api, input.baseUrl);
        const maxRequestBodyBytes = resolveLocalRequestBodyBytes(input.modelRef.capabilities, {
            api: input.api,
            baseUrl,
        });
        const fileApiGatewayAuth = input.managedProvider
            ? resolveLocalFileApiGatewayAuth(input.authContext, input.routingContext)
            : undefined;
        const model = buildResolvedModel({
            input,
            contextWindow,
            maxTokens,
            baseUrl,
            thinking,
            externalizesRequestMedia: doesLocalRouteExternalizeMedia(input, baseUrl, fileApiGatewayAuth !== undefined),
        });
        const streamFn = resolveModelStream(input, this.options.streamFn, maxRequestBodyBytes);
        const fetchImpl = resolveModelFetch(input, this.options, this.requestGzipCapabilityOrigins);
        this.options.logger?.info({
            sessionId: input.sessionId,
            provider: input.provider,
            modelId: input.modelId,
            api: input.api,
            // Extension endpoints can be account-specific; keep them out of logs.
            ...(input.extensionRoute ? { extensionRoute: true } : { baseUrl }),
            managed: input.managedProvider,
            contextWindow,
            maxTokens,
            reasoning: thinking.enabled,
        }, 'Resolved local conversation model');
        return {
            model,
            managedProvider: input.managedProvider,
            supportsJsonObjectOutput: supportsJsonObjectOutput(input.modelRef),
            apiKey: input.apiKey,
            maxTokens,
            maxRequestBodyBytes,
            headers: buildLocalProviderHeaders({
                headers: withOpenCodeGoHeaders(baseUrl, withOpenRouterAttributionHeaders(baseUrl, input.configHeaders), input.sessionId),
                managedProvider: input.managedProvider,
                routingContext: input.routingContext,
                sessionId: input.sessionId,
                turnId: input.turnId,
                agentId: readAgentHeaderId(input.agentConfig),
            }),
            ...(fileApiGatewayAuth ? { fileApiGatewayAuth } : {}),
            ...(streamFn ? { streamFn } : {}),
            ...(fetchImpl ? { fetch: fetchImpl } : {}),
            ...(thinking.exposedLevel ? { thinkingLevel: thinking.exposedLevel } : {}),
            ...(thinking.requestPatch ? { thinkingRequestPatch: thinking.requestPatch } : {}),
        };
    }
    logRoute(provider, modelId, route) {
        this.options.logger?.info({ provider, modelId, route }, 'Resolved local conversation model route');
    }
}
function resolveModelFetch(input, options, capabilityOrigins) {
    if (!input.managedProvider)
        return options.fetchImpl;
    const authFetch = createManagedAuthRetryFetch({ ...options, authContext: input.authContext });
    return createManagedRequestGzipFetch({
        fetchImpl: authFetch,
        enabled: resolveManagedRequestGzipSetting(input, options),
        capabilityOrigins,
    });
}
function resolveManagedRequestGzipSetting(input, options) {
    if (options.requestGzip === false || input.providerRequestGzip === false)
        return false;
    if (options.requestGzip === true)
        return true;
    return input.providerRequestGzip;
}
function selectModel(agentConfig, providerConfig, options) {
    const identity = requireModelIdentity(agentConfig);
    const parsed = parseProviderId(identity.provider);
    if (!parsed || parsed.source === 'provider')
        return { identity };
    const byokPlan = selectExternalByokPlan(identity, parsed, providerConfig, options);
    if (byokPlan)
        return { identity, byokPlan, route: parsed.source };
    // byok-v2 §8: a deleted provider, a disabled or removed model, or a missing
    // connection is a configuration error; never switch to another provider.
    throw unavailableByokModelError(identity.provider, identity.modelId);
}
function unavailableByokModelError(provider, modelId) {
    return new Error(`LocalModelResolver: BYOK model configuration "${provider}/${modelId}" is unavailable or disabled.`);
}
function requireModelIdentity(agentConfig) {
    const modelRef = agentConfig.model;
    if (!modelRef)
        throw new Error('LocalModelResolver: agentConfig.model is required');
    const provider = modelRef.provider?.trim() ?? '';
    const modelId = modelRef.model_id?.trim() ?? '';
    if (!provider)
        throw new Error('LocalModelResolver: ModelRef.provider is required');
    if (!modelId)
        throw new Error('LocalModelResolver: ModelRef.model_id is required');
    return { modelRef, provider, modelId };
}
function selectExternalByokPlan(identity, parsed, providerConfig, options) {
    if (parsed.source === 'minimax_api') {
        return planMinimaxApiResolution({
            byok: options.byokConfigGetter?.(),
            providerConfig,
            modelId: identity.modelId,
            catalog: lookupLocalModelLimits(MANAGED_MINIMAX_PROVIDER_ID, identity.modelId),
        });
    }
    return planCustomProviderResolution({
        byok: options.byokConfigGetter?.(),
        provider: identity.provider,
        providerKey: parsed.providerKey,
        modelId: identity.modelId,
    });
}
/**
 * Default limits of a managed model: the configured `limit` first, the built-in
 * catalog as fallback. Ordinary turns already carry the selected window on the
 * ModelRef; callers that pass only a model identity (Memory V2) get the window
 * the user configured instead of the catalog fallback, the same source the
 * BYOK path reads.
 */
function managedModelLimits(provider, modelId, providerConfig) {
    const catalog = lookupLocalModelLimits(provider, modelId);
    const configured = modelLimitsFromConfig(providerConfig?.[provider]?.models?.[modelId]);
    return {
        ...catalog,
        contextWindow: positive(configured.context_window) || catalog.contextWindow,
        maxTokens: positive(configured.max_tokens) || catalog.maxTokens,
    };
}
function selectMinimaxByok(identity, providerConfig, options) {
    const byok = options.byokConfigGetter?.();
    if (identity.provider !== MANAGED_MINIMAX_PROVIDER_ID ||
        byok?.minimaxModelSource !== 'minimax_api_key') {
        return { identity };
    }
    const byokPlan = planMinimaxApiResolution({
        byok,
        providerConfig,
        modelId: identity.modelId,
        catalog: lookupLocalModelLimits(MANAGED_MINIMAX_PROVIDER_ID, identity.modelId),
    });
    // The user chose their own MiniMax API key; managed login is not a fallback.
    if (!byokPlan)
        throw unavailableByokModelError(MINIMAX_API_PROVIDER_ID, identity.modelId);
    return { identity, byokPlan, route: 'minimax_api_key' };
}
async function resolveProviderApiKey(provider, configuredApiKey, options) {
    if (provider !== OPENAI_CODEX_PROVIDER_ID)
        return configuredApiKey;
    const apiKey = (await options.providerAuthGetter?.(provider))?.trim();
    if (!apiKey)
        throw new ModelLoginRequiredError(provider);
    return apiKey;
}
async function resolveByokResolutionPlan(plan, options) {
    const { authProvider, apiKey: configuredApiKey, ...resolved } = plan;
    const apiKey = (authProvider ? await options.providerAuthGetter?.(authProvider) : configuredApiKey)?.trim();
    if (!apiKey) {
        if (authProvider)
            throw new ModelLoginRequiredError(authProvider);
        throw new Error(`LocalModelResolver: api_key not configured for provider "${plan.provider}".`);
    }
    return { ...resolved, apiKey };
}
function resolveThinking(input, implicitCustomProviderThinking) {
    const context = resolveThinkingContext(input, implicitCustomProviderThinking);
    return {
        enabled: context.enabled,
        openPlatform: context.openPlatform,
        ...(transportDisablesThinking(input, context) ? { transportDisablesThinking: true } : {}),
        ...exposedThinkingLevel(context),
        ...thinkingLevelMapFields(context),
        ...thinkingRequestPatchFields(context),
        ...maxThinkingLevelFields(context),
        ...thinkingCompatibilityFields(context),
    };
}
function transportDisablesThinking(input, context) {
    if (input.api !== 'google-generative-ai' || context.enabled)
        return false;
    return context.protocolThinking?.enabled === false || input.thinkingCapable === true;
}
function resolveThinkingContext(input, implicitCustomProviderThinking) {
    const thinkingLevel = input.modelRef.thinking_level;
    const thinkingToggleOn = isThinkingToggleOn(thinkingLevel);
    const selectedEffort = input.modelRef.thinking_effort ??
        readSelectedThinkingEffort(input.modelRef.capabilities);
    const protocolThinking = resolveConfiguredThinkingProtocol(input, thinkingToggleOn, selectedEffort);
    const openPlatform = hasOpenPlatformThinkingVariants(input.modelRef);
    const enabled = resolveThinkingEnabled({
        customProvider: input.customProvider,
        implicitCustomProviderThinking,
        openPlatform,
        thinkingToggleOn,
        selectedEffort,
        protocolThinking,
    });
    return {
        enabled,
        openPlatform,
        ...(protocolThinking ? { protocolThinking } : {}),
        ...resolvePiThinkingLevel({
            enabled,
            protocolThinking,
            selectedEffort,
            thinkingLevel,
            modelId: input.modelId,
        }),
        shouldExposeLevel: shouldExposeThinkingLevel({
            input,
            enabled,
            protocolThinking,
            openPlatform,
            implicitCustomProviderThinking,
        }),
        ...resolveCatalogMaxThinkingLevel(selectedEffort, input.catalogModel),
    };
}
function isThinkingToggleOn(thinkingLevel) {
    return thinkingLevel !== undefined && thinkingLevel !== ThinkingLevel.OFF;
}
function resolveConfiguredThinkingProtocol(input, thinkingToggleOn, selectedEffort) {
    const configurable = input.customProvider || input.api === 'openai-codex-responses';
    if (!configurable || (!thinkingToggleOn && !selectedEffort))
        return undefined;
    const api = supportedByokThinkingApi(input.api);
    return api ? resolveByokThinkingProtocol(api, selectedEffort, input.modelId) : undefined;
}
function supportedByokThinkingApi(api) {
    return isModelProviderApi(api) || api === 'openai-codex-responses' ? api : undefined;
}
function resolveThinkingEnabled(input) {
    if (isThinkingEffortDisabled(input.selectedEffort))
        return false;
    if (input.selectedEffort)
        return true;
    if (!input.customProvider || input.openPlatform)
        return input.thinkingToggleOn;
    if (input.protocolThinking)
        return input.protocolThinking.enabled !== false;
    return input.implicitCustomProviderThinking && input.thinkingToggleOn;
}
function resolvePiThinkingLevel(input) {
    if (!input.enabled)
        return {};
    const piLevel = input.protocolThinking?.piLevel ??
        selectedEffortPiLevel(input.selectedEffort, input.thinkingLevel, input.modelId) ??
        piThinkingLevelFor(input.thinkingLevel);
    return piLevel ? { piLevel } : {};
}
function selectedEffortPiLevel(selectedEffort, thinkingLevel, modelId) {
    if (isMiniMaxM3ModelId(modelId) && isMiniMaxM3ThinkingMode(selectedEffort)) {
        return piThinkingLevelFor(thinkingLevel);
    }
    return selectedEffort;
}
function piThinkingLevelFor(thinkingLevel) {
    return thinkingLevel === undefined ? undefined : THINKING_LEVEL_TO_PI[thinkingLevel];
}
function shouldExposeThinkingLevel(options) {
    if (!options.enabled)
        return false;
    return (options.protocolThinking !== undefined ||
        options.input.api !== 'anthropic-messages' ||
        options.openPlatform ||
        (options.implicitCustomProviderThinking && options.input.customProvider));
}
function resolveCatalogMaxThinkingLevel(selectedEffort, catalogModel) {
    const maxLevel = catalogModel?.thinkingLevelMap?.max;
    return selectedEffort === 'max' && typeof maxLevel === 'string' ? { maxLevel } : {};
}
function exposedThinkingLevel(context) {
    return context.shouldExposeLevel && context.piLevel ? { exposedLevel: context.piLevel } : {};
}
function thinkingLevelMapFields(context) {
    return (context.enabled || context.protocolThinking?.enabled === false) &&
        context.protocolThinking
        ? { thinkingLevelMap: context.protocolThinking.thinkingLevelMap }
        : {};
}
function thinkingRequestPatchFields(context) {
    return context.protocolThinking ? { requestPatch: context.protocolThinking.requestPatch } : {};
}
function maxThinkingLevelFields(context) {
    return context.maxLevel ? { maxLevel: context.maxLevel } : {};
}
function thinkingCompatibilityFields(context) {
    if (!context.enabled || !context.protocolThinking)
        return {};
    if (context.protocolThinking.forceAdaptiveThinking)
        return { forceAdaptiveThinking: true };
    if (context.protocolThinking.completionsThinkingFormat === 'openai') {
        return {
            completionsThinkingCompat: {
                thinkingFormat: 'openai',
                supportsReasoningEffort: true,
            },
        };
    }
    return {};
}
function normalizeResolvedBaseUrl(api, baseUrl) {
    return isModelProviderApi(api)
        ? normalizeProviderBaseUrl(api, baseUrl)
        : baseUrl.replace(/\/+$/u, '');
}
function doesLocalRouteExternalizeMedia(input, baseUrl, hasFileApiAuth) {
    const capabilities = input.modelRef.capabilities;
    return (input.api === 'anthropic-messages' &&
        input.managedProvider === true &&
        hasFileApiAuth &&
        capabilities?.support_files_api === true &&
        canResolveGatewayFileUploadEndpoint(capabilities.files_api_upload_endpoint, baseUrl));
}
function buildResolvedModel(scope) {
    const { input, contextWindow, maxTokens, baseUrl, thinking, externalizesRequestMedia } = scope;
    const thinkingLevelMap = resolvedThinkingLevelMap(thinking);
    const compat = resolvedModelCompatibility(input, thinking);
    const capabilities = input.modelRef.capabilities;
    const maxImagesPerRequest = normalizeMaxImagesPerRequest(capabilities?.max_images_per_request) ??
        knownMaxImagesPerRequestForBaseUrl(baseUrl) ??
        DEFAULT_MAX_IMAGES_PER_REQUEST;
    const model = {
        id: input.modelId,
        name: input.modelId,
        api: input.api,
        provider: input.runtimeProvider ?? input.provider,
        baseUrl,
        reasoning: thinking.enabled || thinking.transportDisablesThinking === true,
        ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        input: deriveModelInput(input.modelRef),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens,
        ...(compat ? { compat } : {}),
        // Request builders read this from the model so agent turns, compaction
        // checkpoints and footprint estimates share one image ceiling (#425).
        ...(maxImagesPerRequest === undefined ? {} : { maxImagesPerRequest }),
        ...(externalizesRequestMedia ? { externalizesRequestMedia: true } : {}),
        ...modelMediaFlags(capabilities),
    };
    return model;
}
function modelMediaFlags(capabilities) {
    const thinkingPrefixBinding = capabilities?.thinking_prefix_binding;
    return {
        // A model that cannot hear gets videos without their audio track.
        ...(capabilities?.support_audio === true ? { audioInput: true } : {}),
        // `input` folds video into `image` (see deriveModelInput); these flags keep
        // the two apart so request projection drops history media this model
        // cannot accept — videos for an image-only model, still images for a
        // video-only model — on the request copy, never in history.
        supportsImageInput: capabilities?.support_image === true,
        supportsVideoInput: capabilities?.support_video === true,
        // A declared value overrides the model-id inference in
        // `hasThinkingPrefixBinding`, which every prefix-protecting step reads.
        ...(typeof thinkingPrefixBinding === 'boolean' ? { thinkingPrefixBinding } : {}),
    };
}
function resolvedThinkingLevelMap(thinking) {
    if (thinking.thinkingLevelMap)
        return thinking.thinkingLevelMap;
    return thinking.maxLevel ? { max: thinking.maxLevel } : undefined;
}
function resolvedModelCompatibility(input, thinking) {
    let thinkingCompat = thinking.completionsThinkingCompat;
    if (thinking.forceAdaptiveThinking ||
        (input.api === 'anthropic-messages' && thinking.openPlatform && thinking.enabled)) {
        thinkingCompat = { forceAdaptiveThinking: true };
    }
    const firstPartyMinimaxMessages = isFirstPartyMinimaxMessagesRoute(input.api, input.provider);
    const base = firstPartyMinimaxMessages
        ? { ...thinkingCompat, supportsLongCacheRetention: false }
        : thinkingCompat;
    // Pi applies any field present on `model.compat` ahead of its own provider/baseUrl
    // detection, so a provider config that declares its upstream protocol surface wins
    // over a fingerprint the gateway host has already masked.
    if (!input.modelCompat)
        return base;
    return { ...base, ...input.modelCompat };
}
function resolveModelStream(input, streamFn, maxRequestBodyBytes) {
    const dynamicStream = withLocalDynamicMaxTokens(streamFn, maxRequestBodyBytes === undefined ? undefined : { maxRequestBodyBytes });
    if (!input.byokProvider)
        return dynamicStream;
    return withByokErrorAttribution({
        providerId: input.provider,
        ...(dynamicStream ? { streamFn: dynamicStream } : {}),
    });
}
export function resolveLocalProviderCredentials(provider, modelRef, providerConfig, authContext) {
    const options = providerConfig?.[provider]?.options;
    const configuredBaseUrl = modelRef.base_url?.trim() || options?.baseURL?.trim();
    const auth = resolveProviderAuthMode({
        authMode: options?.authMode,
        baseURL: configuredBaseUrl,
    });
    const optionHeaders = readStringRecord(options?.headers);
    const modelHeaders = readStringRecord(providerConfig?.[provider]?.models?.[modelRef.model_id?.trim() ?? '']?.headers);
    const token = authContext?.accessToken?.trim();
    const headers = resolveCredentialHeaders(optionHeaders, modelHeaders, token, auth.authMode);
    return {
        apiKey: resolveCredentialApiKey(provider, modelRef, options, auth.authMode),
        baseUrl: resolveCredentialBaseUrl(configuredBaseUrl, auth.managedBaseURL),
        ...(headers ? { headers } : {}),
        ...(options ? { rawProviderOptions: options } : {}),
        authMode: auth.authMode,
        authModeSource: auth.source,
        managedBaseURL: auth.managedBaseURL,
        warnings: auth.warnings,
    };
}
function resolveCredentialApiKey(provider, modelRef, options, authMode) {
    const configured = resolveProviderCredential({
        field: 'api_key',
        provider,
        value: modelRef.api_key,
    }) ??
        resolveProviderCredential({
            field: 'options.apiKey',
            provider,
            value: options?.apiKey,
        });
    if (configured)
        return configured;
    return authMode === 'managed-login' ? MANAGED_PROVIDER_API_KEY_PLACEHOLDER : undefined;
}
function providerRouteForAuthMode(authMode) {
    if (authMode === 'managed-login')
        return 'token_plan';
    if (authMode === 'oauth')
        return 'oauth';
    return 'provider_api_key';
}
function resolveCredentialBaseUrl(configuredBaseUrl, managedBaseUrl) {
    if (!configuredBaseUrl)
        return undefined;
    return managedBaseUrl ? stripUrlCredentials(configuredBaseUrl) : configuredBaseUrl;
}
function resolveCredentialHeaders(optionHeaders, modelHeaders, token, authMode) {
    if (!optionHeaders && !modelHeaders && !token)
        return undefined;
    const managedToken = authMode === 'managed-login' ? token : undefined;
    return {
        ...optionHeaders,
        ...modelHeaders,
        ...(managedToken ? { Authorization: `Bearer ${managedToken}` } : {}),
    };
}
function requireUsableCredentials(provider, apiKey, baseUrl, credentials) {
    if (!apiKey) {
        throw new Error(provider === OPENAI_CODEX_PROVIDER_ID
            ? 'LocalModelResolver: openai-codex login required; no OAuth credentials found.'
            : `LocalModelResolver: api_key not configured for provider "${provider}".`);
    }
    if (!baseUrl) {
        throw new Error(`LocalModelResolver: base_url not configured for provider "${provider}".`);
    }
    if (credentials.authMode === 'managed-login' && !credentials.managedBaseURL) {
        throw new Error(`LocalModelResolver: managed-login requires a known managed base_url for provider "${provider}".`);
    }
    if (credentials.authMode === 'managed-login' &&
        apiKey === MANAGED_PROVIDER_API_KEY_PLACEHOLDER &&
        !credentials.headers?.Authorization) {
        throw new Error(`LocalModelResolver: managed OAuth bearer is not synced for provider "${provider}".`);
    }
    return { apiKey, baseUrl };
}
/**
 * Pi has one binary input flag, `image`: its transports keep or drop every
 * inline media block (image, video, audio, PDF) on it, so a model that accepts
 * any of them needs `'image'` here. Videos travel as `image` blocks with a
 * `video/*` mimeType; a video-only model therefore still needs `'image'` or its
 * supported videos would be dropped before the payload patcher turns them into
 * video blocks. Still images or videos such a model cannot accept are dropped
 * earlier, by agent-core's request projection, from `supportsImageInput` /
 * `supportsVideoInput` on the resolved model.
 */
function deriveModelInput(modelRef) {
    const capabilities = modelRef.capabilities;
    return capabilities?.support_image ||
        capabilities?.support_video ||
        capabilities?.support_audio ||
        capabilities?.support_pdf
        ? ['text', 'image']
        : ['text'];
}
//# sourceMappingURL=local-model-resolver.js.map