// Option builders for the v1 service compatibility that `createV1RuntimeCompatibility` hands the
// HTTP host; split out so the composition file stays within its size budget.
export function createV1PluginOptions(host, options, api) {
    const accountHold = api.accountHold;
    return {
        dataDir: host.dataDir,
        configGetter: api.configGetter,
        // The api host getter is the one entry the account-hold marker is overlaid
        // on; the raw host getter would leave the Plugin System unable to see it.
        authContextGetter: api.authContextGetter ?? (() => undefined),
        ...(options.authContextInvalidator
            ? { authContextInvalidator: options.authContextInvalidator }
            : {}),
        routingContextGetter: () => options.routingContextGetter?.(),
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        ...(options.appVersion ? { appVersion: options.appVersion } : {}),
        metrics: host.metricsClient,
        // 官方插件对账在封控期跳过，解封后补一次；云端通道收到 40321 时上报。
        ...(accountHold
            ? {
                accountHold: {
                    currentHold: () => accountHold.currentHold(),
                    subscribe: (listener) => accountHold.subscribe(listener),
                },
                accountHoldReporter: (body, sender) => accountHold.reportFromResponseBody(body, sender),
            }
            : {}),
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