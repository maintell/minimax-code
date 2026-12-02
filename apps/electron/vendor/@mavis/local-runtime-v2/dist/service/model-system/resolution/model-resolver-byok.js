import { resolveProviderCredential, minimaxApiModels, getRuntimeRegion } from '@mavis/config';
import { formatModelKey, parseSourceQualifiedModelKey } from './model-key.js';
import { mergeProviderHeaders } from '../connectivity/provider-request.js';
import { enabledApiKeys, resolveApiKeyValue } from '../byok-keys/key-list.js';
import { isModelProviderApi, MINIMAX_API_PROVIDER_ID, MODEL_ACCESS_PROVIDER_KIND, } from '../identity.js';
export const BYOK_FALLBACK_MODEL_LIMITS = {
    contextWindow: 512_000,
    maxTokens: 16_384,
};
export const BYOK_FALLBACK_CONTEXT_WINDOW = BYOK_FALLBACK_MODEL_LIMITS.contextWindow;
export const CODEX_OAUTH_FALLBACK_CONTEXT_WINDOW = 282_000;
export function isCodexOAuthProviderConfig(config) {
    return Boolean(config &&
        (config.api === 'openai-codex-responses' ||
            config.kind === 'oauth' ||
            config.options?.authMode === 'oauth'));
}
const MESSAGES_API_COMPAT_PATH = '\x61\x6e\x74\x68\x72\x6f\x70\x69\x63';
export function planMinimaxApiResolution(input) {
    const config = input.byok?.minimax_api;
    if (!config)
        return undefined;
    const apiKey = resolveProviderCredential({
        field: 'minimax_api.apiKey',
        provider: MINIMAX_API_PROVIDER_ID,
        value: config.apiKey,
    });
    if (!apiKey) {
        throw new Error('LocalModelResolver: minimax_api apiKey is not configured.');
    }
    const catalogModel = minimaxApiModels({ provider: input.providerConfig, minimax_api: config })[input.modelId];
    return {
        provider: MINIMAX_API_PROVIDER_ID,
        api: 'anthropic-messages',
        apiKey,
        baseUrl: config.baseURL?.trim() || defaultMinimaxApiBaseUrl(),
        contextWindow: catalogModel?.limit?.context ??
            (input.catalog.fromCatalog
                ? input.catalog.contextWindow
                : BYOK_FALLBACK_MODEL_LIMITS.contextWindow),
        maxTokens: catalogModel?.limit?.output ??
            (input.catalog.fromCatalog ? input.catalog.maxTokens : BYOK_FALLBACK_MODEL_LIMITS.maxTokens),
    };
}
export function planCustomProviderResolution(input) {
    const config = input.byok?.custom_provider?.[input.providerKey];
    assertNotUnboundExtensionProvider(config, input.provider);
    if (!config || config.enabled === false)
        return undefined;
    const modelConfig = config.models?.[input.modelId];
    if (!modelConfig)
        return undefined;
    const credentials = resolveCustomProviderCredentials(config, input);
    const configHeaders = mergeProviderHeaders(readStringRecord(config.options?.headers), readStringRecord(modelConfig.headers));
    const modelCompat = readModelCompat(modelConfig.compat);
    return {
        provider: input.provider,
        api: resolveCustomProviderApi(config.api),
        ...credentials,
        ...customProviderLimits(modelConfig, config),
        ...(configHeaders ? { configHeaders } : {}),
        ...(modelCompat ? { modelCompat } : {}),
        ...(modelConfig.reasoning === true ? { thinkingCapable: true } : {}),
    };
}
/**
 * The `provider/model` a configured key resolves to, when that differs from the key itself.
 *
 * An OAuth custom provider runs under its bare provider key (see
 * `resolveCustomProviderCredentials`), so `custom_provider:openai-codex/gpt-5.1` really runs as
 * `openai-codex/gpt-5.1` and anything comparing against a resolved model has to use that form.
 * Every other provider keeps its configured key.
 *
 * `undefined` when the two routes cannot be told apart: a same-named entry of the `provider`
 * tree is a different route — its own endpoint and credentials — that resolves to the same
 * runtime key, so reporting one would call two models the same.
 */
export function resolveRuntimeModelKey(input) {
    const parsed = parseSourceQualifiedModelKey(input.modelKey);
    if (!parsed || parsed.source !== 'custom_provider')
        return undefined;
    const config = input.customProviders?.[parsed.providerKey];
    if (!config)
        return undefined;
    if (config.kind !== 'oauth' && config.options?.authMode !== 'oauth')
        return undefined;
    if (input.providers?.[parsed.providerKey] !== undefined)
        return undefined;
    return formatModelKey(parsed.providerKey, parsed.modelId);
}
/**
 * Owned bindings are routed before this point. An extension entry reaching
 * the BYOK planner has lost its binding: never route a stray stored key/URL.
 */
function assertNotUnboundExtensionProvider(config, provider) {
    if (config?.kind !== MODEL_ACCESS_PROVIDER_KIND)
        return;
    throw new Error(`LocalModelResolver: extension provider "${provider}" has no current binding.`);
}
function resolveCustomProviderCredentials(config, input) {
    const authProvider = config.kind === 'oauth' || config.options?.authMode === 'oauth' ? input.providerKey : undefined;
    const keys = authProvider ? [] : resolveEnabledApiKeys(config, input.provider);
    const apiKey = keys[0]?.value ?? configuredApiKey(config, input.provider);
    if (!apiKey && !authProvider) {
        throw new Error(`LocalModelResolver: api_key not configured for provider "${input.provider}".`);
    }
    return {
        ...(apiKey ? { apiKey } : {}),
        ...(authProvider ? { authProvider, runtimeProvider: authProvider } : {}),
        ...(keys.length > 1 ? { apiKeys: { providerKey: input.providerKey, keys } } : {}),
        baseUrl: requireCustomProviderBaseUrl(config, input.provider),
    };
}
function requireCustomProviderBaseUrl(config, provider) {
    const baseUrl = config.options?.baseURL?.trim();
    if (!baseUrl) {
        throw new Error(`LocalModelResolver: base_url not configured for provider "${provider}".`);
    }
    return baseUrl;
}
function configuredApiKey(config, provider) {
    return resolveProviderCredential({
        field: 'custom_provider options.apiKey',
        provider,
        value: config.options?.apiKey,
    });
}
/**
 * The enabled keys whose value resolves. A key whose `${VAR}` is unset is skipped while another
 * resolves; when none does, the first error stands, as for a single key.
 */
function resolveEnabledApiKeys(config, provider) {
    const keys = [];
    let firstError;
    for (const key of enabledApiKeys(config)) {
        try {
            const value = resolveApiKeyValue(key, provider)?.trim();
            if (value)
                keys.push({ id: key.id, value });
        }
        catch (error) {
            firstError ??= error;
        }
    }
    if (keys.length === 0 && firstError !== undefined)
        throw firstError;
    return keys;
}
function customProviderLimits(modelConfig, config) {
    return {
        contextWindow: modelConfig.limit?.context ??
            (isCodexOAuthProviderConfig(config)
                ? CODEX_OAUTH_FALLBACK_CONTEXT_WINDOW
                : BYOK_FALLBACK_MODEL_LIMITS.contextWindow),
        maxTokens: byokEffectiveOutputLimit(modelConfig),
    };
}
/**
 * Output budget a real BYOK turn sends for this model, configured limit or
 * default. The connection probe sends the same value so it stays a dry run of
 * the first real turn; a budget rejection can then only be a real one.
 */
export function byokEffectiveOutputLimit(modelConfig) {
    return modelConfig?.limit?.output ?? BYOK_FALLBACK_MODEL_LIMITS.maxTokens;
}
function resolveCustomProviderApi(value) {
    if (typeof value === 'string' &&
        (isModelProviderApi(value) || value === 'openai-codex-responses')) {
        return value;
    }
    return 'anthropic-messages';
}
export function readStringRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const entries = Object.entries(value).filter((entry) => typeof entry[1] === 'string');
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
const BOOLEAN_COMPAT_KEYS = [
    'supportsStore',
    'supportsDeveloperRole',
    'supportsReasoningEffort',
    'supportsUsageInStreaming',
    'requiresToolResultName',
    'requiresAssistantAfterToolResult',
    'requiresThinkingAsText',
    'requiresReasoningContentOnAssistantMessages',
    'supportsStrictMode',
    'supportsLongCacheRetention',
    'supportsEagerToolInputStreaming',
    'supportsCacheControlOnTools',
    'supportsTemperature',
    'sendSessionAffinityHeaders',
    'sendSessionIdHeader',
    'zaiToolStream',
    'forceAdaptiveThinking',
    'allowEmptySignature',
];
const MAX_TOKENS_FIELDS = [
    'max_tokens',
    'max_completion_tokens',
];
const THINKING_FORMATS = [
    'openai',
    'openrouter',
    'together',
    'deepseek',
    'zai',
    'qwen',
    'qwen-chat-template',
    'string-thinking',
    'ant-ling',
];
const CACHE_CONTROL_FORMATS = ['anthropic'];
function readCompatEnum(value, allowed) {
    return typeof value === 'string' ? allowed.find((option) => option === value) : undefined;
}
/**
 * Read model-level compatibility overrides out of untrusted provider config.
 *
 * The `custom_provider` config subtree is persisted as opaque JSON, so each field is
 * accepted only at its declared type. A value of the wrong type is dropped rather than
 * forwarded, because pi treats any present field as an explicit override and a truthy
 * string such as `"false"` would otherwise invert the intended behavior.
 */
function readModelCompat(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const source = { ...value };
    const compat = {};
    for (const key of BOOLEAN_COMPAT_KEYS) {
        const candidate = source[key];
        if (typeof candidate === 'boolean')
            compat[key] = candidate;
    }
    const maxTokensField = readCompatEnum(source.maxTokensField, MAX_TOKENS_FIELDS);
    if (maxTokensField)
        compat.maxTokensField = maxTokensField;
    const thinkingFormat = readCompatEnum(source.thinkingFormat, THINKING_FORMATS);
    if (thinkingFormat)
        compat.thinkingFormat = thinkingFormat;
    const cacheControlFormat = readCompatEnum(source.cacheControlFormat, CACHE_CONTROL_FORMATS);
    if (cacheControlFormat)
        compat.cacheControlFormat = cacheControlFormat;
    return Object.keys(compat).length > 0 ? compat : undefined;
}
function defaultMinimaxApiBaseUrl() {
    const origin = getRuntimeRegion() === 'cn' ? 'https://api.minimaxi.com' : 'https://api.minimax.io';
    return `${origin}/${MESSAGES_API_COMPAT_PATH}`;
}
//# sourceMappingURL=model-resolver-byok.js.map