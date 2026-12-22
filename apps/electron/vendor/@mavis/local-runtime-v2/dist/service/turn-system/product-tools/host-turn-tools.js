import { buildLocalTurnToolSources } from './local-native-tools.js';
import { buildLocalTaskAdapter, buildLocalTaskAppendAdapter, shouldEnableLocalTaskTool, } from '../../team/index.js';
/**
 * Runtime owners whose users reach managed web tools (native web_search, the
 * web_fetch server reader). Diagnostic and unknown owners read pages locally.
 */
const MANAGED_WEB_TOOL_OWNERS = new Set(['electron', 'tui', 'cli']);
export async function buildLocalTurnToolSourcesForHost(input) {
    const runtimeConfig = input.host.configGetter();
    const memoryAgentScopeEnabled = input.excludeAgentResources || input.session.sessionKind === 'task'
        ? false
        : input.memoryAgentScopeEnabled;
    const sources = await buildLocalTurnToolSources({
        skillRuntime: input.host.skillRuntime,
        toolsDisabled: input.toolsDisabled,
        dataDir: runtimeConfig.dataDir,
        configGetter: input.host.configGetter,
        workspaceRoot: input.session.workspaceDir,
        agentName: input.resourceAgentName,
        ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
        ...(input.expectedAgentInstanceId
            ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
            : {}),
        ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
        sessionId: input.session.sessionId,
        turnId: input.turnId,
        authContext: input.host.authContextGetter?.(),
        ...liveAuthSources(input.host),
        routingContextGetter: input.host.routingContextGetter,
        fetchImpl: input.host.fetchImpl,
        matrixLogger: input.host.matrixLogger,
        ...accountHoldSources(input.host),
        ...managedWebToolSources(input.host),
        mcpService: input.host.mcpService,
        questionnaireContext: input.host.supportsInteraction('questionnaireReply')
            ? input.host.questionnaireServiceDeps()
            : undefined,
        emitBusEvent: (type, payload) => input.host.emitBusEvent(type, payload),
        enableTaskTool: shouldEnableLocalTaskTool(input.session),
        bashAdapter: input.host.backgroundTasks.buildBashAdapter(input.session, input.sandboxOperationsFactory),
        sandboxOperationsFactory: input.sandboxOperationsFactory,
        taskAdapter: buildLocalTaskAdapter(input.host, input.session),
        taskAppendAdapter: buildLocalTaskAppendAdapter(input.host),
        taskControlAdapter: input.host.backgroundTaskService,
        memoryFacade: input.host.memoryFacade,
        memoryEnabled: input.memoryEnabled ?? runtimeConfig.memory?.enabled !== false,
        memoryReadEnabled: input.memoryReadEnabled,
        memoryWriteEnabled: input.memoryWriteEnabled,
        ...optionalResourceSelectors(input, memoryAgentScopeEnabled),
        metrics: input.host.metrics,
        ...optionalHostMetrics(input.host),
        ...hostProductToolAdapters(input),
        ...optionalToolCapabilities(input),
    });
    observeToolCatalog(input, sources);
    return sources;
}
function hostProductToolAdapters(input) {
    return {
        mavisAgentAdapter: input.mavisAgentAdapter,
        ...(input.cronEnabled !== false && input.mavisCronAdapter
            ? { mavisCronAdapter: input.mavisCronAdapter }
            : {}),
        mavisSessionAdapter: input.mavisSessionAdapter,
        ...(input.taskFileAdapter ? { taskFileAdapter: input.taskFileAdapter } : {}),
        ...(input.bunnySshAssignmentEnabled ? { bunnySshAssignmentEnabled: true } : {}),
        sidebarToolsAdapter: input.sidebarToolsAdapter,
        sidebarManageAdapter: input.sidebarManageAdapter,
        sessionManageAdapter: input.sessionManageAdapter,
        appManageAdapter: input.appManageAdapter,
        uiRequestAdapter: input.uiRequestAdapter,
        ...optionalImNotify(input),
    };
}
/**
 * Diagnostic and unknown owners keep native web_search off and read pages with
 * the plain local client (the tool assembly default when no adapter is given).
 */
function managedWebToolSources(host) {
    if (!MANAGED_WEB_TOOL_OWNERS.has(host.getRuntimeOwnerKind())) {
        return { nativeWebSearchEnabled: false };
    }
    return {
        nativeWebSearchEnabled: true,
        ...(host.webFetchRouter ? { webFetchAdapter: host.webFetchRouter } : {}),
    };
}
/**
 * Passes the host getter itself, not its result: the host swaps in a new auth
 * object on every token refresh, so website_deploy must read it per request
 * instead of the Turn-start snapshot in `authContext`.
 */
function liveAuthSources(host) {
    return {
        ...(host.authContextGetter ? { authContextGetter: host.authContextGetter } : {}),
        ...(host.authContextInvalidator ? { authContextInvalidator: host.authContextInvalidator } : {}),
    };
}
/**
 * 封控相关的宿主输入，整体展开。
 *
 * 这条链路（组合根 → host → 这里 → 前台 Bash 工具）每一层都手写对象字面量，
 * 漏一个可选字段整条链就断，而各层自己的单测照样全绿。集中成一个展开，
 * 新增封控输入时只需要改这一处。
 */
function accountHoldSources(host) {
    return {
        ...(host.accountHoldBashShimDir ? { accountHoldBashShimDir: host.accountHoldBashShimDir } : {}),
        ...(host.accountHoldReporter ? { accountHoldReporter: host.accountHoldReporter } : {}),
    };
}
/** Native tool behaviour counters, omitted entirely when the host wires no metrics sink. */
function optionalHostMetrics(host) {
    return host.metricsClient ? { metricsClient: host.metricsClient } : {};
}
function optionalResourceSelectors(input, memoryAgentScopeEnabled) {
    return {
        ...(memoryAgentScopeEnabled === undefined ? {} : { memoryAgentScopeEnabled }),
        ...(input.memoryReadAgentNames === undefined
            ? {}
            : { memoryReadAgentNames: input.memoryReadAgentNames }),
    };
}
/** Proactive IM notification, omitted entirely on hosts without a bound IM subsystem. */
function optionalImNotify(input) {
    return input.imNotifyAdapter ? { imNotifyAdapter: input.imNotifyAdapter } : {};
}
function optionalToolCapabilities(input) {
    return {
        ...(input.miniappAvailable === true ? { miniappAvailable: true } : {}),
        ...(input.pptPreviewAvailable === true ? { pptPreviewAvailable: true } : {}),
        ...(input.pluginRecommendationAvailable === true
            ? { pluginRecommendationAvailable: true }
            : {}),
        ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
        computerUseActive: input.computerUseActive === true,
        ...(input.builtinCapabilities ? { builtinCapabilities: input.builtinCapabilities } : {}),
        ...(input.disabledBuiltinSkillNames
            ? { disabledBuiltinSkillNames: input.disabledBuiltinSkillNames }
            : {}),
        ...(input.resumeCodexAvailable === true ? { resumeCodexAvailable: true } : {}),
        ...(input.codeReviewAdapter ? { codeReviewAdapter: input.codeReviewAdapter } : {}),
        ...(input.coordination ? { coordination: input.coordination } : {}),
    };
}
function observeToolCatalog(input, sources) {
    try {
        // A READY index is not proof that even the raw tool catalog contains search.
        // AgentRuntime still owns the final model gates after this boundary.
        input.host.metricsClient?.counter('workspace_indexing_tool_catalog_total', 1, {
            os: process.platform === 'darwin' ||
                process.platform === 'linux' ||
                process.platform === 'win32'
                ? process.platform
                : 'other',
            outcome: sources.nativeTools.some((tool) => tool.def.name === 'workspace_semantic_search')
                ? 'present'
                : 'absent',
        });
    }
    catch {
        // Observation must not prevent tool assembly.
    }
}
//# sourceMappingURL=host-turn-tools.js.map