/** The resolved model's own facts, minus the two the caller supplies itself. */
export function compactionBindingFacts(resolved) {
    return {
        model: resolved.model,
        thinkingLevel: resolved.thinkingLevel ?? 'off',
        ...(resolved.maxTokens === undefined ? {} : { maxTokens: resolved.maxTokens }),
        ...(resolved.maxRequestBodyBytes === undefined
            ? {}
            : { maxRequestBodyBytes: resolved.maxRequestBodyBytes }),
        ...(resolved.apiKey === undefined ? {} : { apiKey: resolved.apiKey }),
        ...(resolved.headers === undefined ? {} : { headers: resolved.headers }),
        ...(resolved.cacheRetention === undefined ? {} : { cacheRetention: resolved.cacheRetention }),
        ...(resolved.managedProvider === undefined
            ? {}
            : { managedProvider: resolved.managedProvider }),
    };
}
//# sourceMappingURL=compaction-model-binding-facts.js.map