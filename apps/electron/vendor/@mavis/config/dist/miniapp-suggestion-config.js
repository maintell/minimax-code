/** Proactive composer recommendations, separate from Pad and MiniApp creation. */
export function parseMiniAppSuggestionConfig(raw) {
    const value = raw.miniAppSuggestion;
    const obj = value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
    return {
        enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
        ...(typeof obj.enabledSince === 'number' &&
            Number.isFinite(obj.enabledSince) &&
            obj.enabledSince >= 0
            ? { enabledSince: obj.enabledSince }
            : {}),
    };
}
/**
 * Fills the account's own switch into a config snapshot, so the runtime and
 * the config the UI reads see one value. Without an account record the file
 * value stays in charge: the account has not decided yet.
 */
export function withEffectiveMiniAppSuggestion(config, account) {
    if (!account)
        return config;
    return {
        ...config,
        miniAppSuggestion: {
            enabled: account.enabled,
            ...(typeof account.enabledSince === 'number' ? { enabledSince: account.enabledSince } : {}),
        },
    };
}
//# sourceMappingURL=miniapp-suggestion-config.js.map