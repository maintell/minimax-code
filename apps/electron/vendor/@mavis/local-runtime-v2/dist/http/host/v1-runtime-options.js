// Option builders for the v1 service compatibility that `createV1RuntimeCompatibility` hands the
// HTTP host; split out so the composition file stays within its size budget.
export function createV1PluginOptions(host, options, api) {
    return {
        dataDir: host.dataDir,
        configGetter: api.configGetter,
        authContextGetter: options.authContextGetter ?? (() => undefined),
        ...(options.authContextInvalidator
            ? { authContextInvalidator: options.authContextInvalidator }
            : {}),
        routingContextGetter: () => options.routingContextGetter?.(),
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        ...(options.appVersion ? { appVersion: options.appVersion } : {}),
        metrics: host.metricsClient,
    };
}
/** Leaves >= 3 of Chromium's 6 per-origin HTTP/1.1 sockets free for concurrent POST RPCs. */
const ELECTRON_HOST_MAX_STANDALONE_SSE_PER_ORIGIN = 3;
export function createV1McpOptions(host, options, bindRuntime) {
    const usesElectronHostFetch = options.runtimeOwnerKind === 'electron' && Boolean(options.fetchImpl);
    return {
        enableLiveMcp: options.enableLiveMcp === true,
        builtinMatrix: false,
        matrixWebSearchOnly: false,
        bindRuntime,
        diagnostics: host.observability,
        ...(options.mcpLogger ? { logger: options.mcpLogger } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(usesElectronHostFetch
            ? { maxStandaloneSsePerOrigin: ELECTRON_HOST_MAX_STANDALONE_SSE_PER_ORIGIN }
            : {}),
    };
}
export function createV1SkillRuntimeOptions(host, options, bindRuntime) {
    const api = host.apiHost;
    return {
        management: {
            runtimeOwnerKind: options.runtimeOwnerKind,
            electronHost: options.capabilities?.electronHost === true,
            resolveAgentWriteTarget: (name) => api.agentRuntimePort.resolveAgentWriteTarget(name),
            hub: {
                nowMs: options.nowMs,
                fetch: options.fetchImpl,
                authContextGetter: options.authContextGetter,
                ...(options.authContextInvalidator
                    ? { authContextInvalidator: options.authContextInvalidator }
                    : {}),
                routingContextGetter: options.routingContextGetter,
            },
        },
        configGetter: api.configGetter,
        registryDiagnostics: options.skillRegistryDiagnostics,
        resolveAgentReadScope: (name) => api.agentRuntimePort.resolveAgentReadScope(name),
        resourceAmbiguityTelemetry: {
            emitBusEvent: (type, payload) => api.emitBusEvent(type, payload),
            metrics: host.apiHost.metrics,
        },
        bindRuntime,
    };
}
//# sourceMappingURL=v1-runtime-options.js.map