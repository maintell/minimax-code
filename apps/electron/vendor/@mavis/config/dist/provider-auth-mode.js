import { isLegacyManagedMinimaxCustomProvider, isManagedMinimaxBaseUrl, } from '@mavis/shared/byok-model-policy';
/** Recognizes generated MiniMax aliases, including dangling refs, while preserving custom endpoints. */
export function isLegacyManagedMinimaxProvider(providerId, baseURL) {
    return (providerId.startsWith('custom_provider:') &&
        isLegacyManagedMinimaxCustomProvider(providerId, baseURL));
}
export function isManagedProviderBaseUrl(baseURL) {
    return isManagedMinimaxBaseUrl(baseURL);
}
function parseExplicitAuthMode(value) {
    if (value !== 'managed-login' && value !== 'api-key' && value !== 'oauth')
        return undefined;
    return value;
}
export function resolveProviderAuthMode(input) {
    const baseURL = typeof input?.baseURL === 'string' ? input.baseURL.trim() : '';
    const managedBaseURL = baseURL.length > 0 && isManagedProviderBaseUrl(baseURL);
    const explicitAuthMode = parseExplicitAuthMode(input?.authMode);
    const warnings = [];
    if (typeof input?.authMode === 'string' && !explicitAuthMode) {
        warnings.push(`Unknown provider authMode "${input.authMode}"; falling back to compatibility resolution.`);
    }
    if (explicitAuthMode) {
        if (explicitAuthMode === 'managed-login' &&
            baseURL.length > 0 &&
            !managedBaseURL &&
            !input?.allowManagedBaseURLOverride) {
            warnings.push('Provider authMode is managed-login but baseURL is not a known managed MiniMax host.');
        }
        return {
            authMode: explicitAuthMode,
            source: 'explicit',
            managedBaseURL,
            warnings,
        };
    }
    if (managedBaseURL) {
        warnings.push('Provider authMode is inferred from a managed MiniMax baseURL; set options.authMode: managed-login to make this explicit.');
        return {
            authMode: 'managed-login',
            source: 'inferred-managed-base-url',
            managedBaseURL,
            warnings,
        };
    }
    return {
        authMode: 'api-key',
        source: 'default-api-key',
        managedBaseURL,
        warnings,
    };
}
//# sourceMappingURL=provider-auth-mode.js.map