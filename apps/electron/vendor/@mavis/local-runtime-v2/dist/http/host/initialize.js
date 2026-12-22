import { isDeepStrictEqual } from 'node:util';
import { getConfig } from '@mavis/config';
import { LocalRuntimeApiHost } from './host.js';
import { copyV2LayoutMigrationReceipt } from '../../infra/legacy-db/v2-migration.js';
import { withEffectiveAdvisorConfig } from '../../infra/config/effective-advisor.js';
import { withEffectiveBunnyConfig } from '../../infra/config/effective-bunny.js';
import { withEffectiveGenUiConfig } from '../../infra/config/effective-gen-ui.js';
import { withEffectiveMiniAppSuggestionConfig } from '../../infra/config/effective-miniapp-suggestion.js';
import { withEffectivePromptSuggestionConfig } from '../../infra/config/effective-prompt-suggestion.js';
import { updateLocalConfigFile } from '../../infra/config/update.js';
import { logger } from '../../infra/logging/logger.js';
import { ACCOUNT_HOLD_QUERY_TIMEOUT_MS, ACCOUNT_HOLD_STATUS_PATH, initializeAccountHoldService, readAccountHoldStatusAnswer, withAccountHoldPassiveLearning, } from '../../service/account-hold/index.js';
import { LocalMatrixClient } from '../../service/matrix/index.js';
import { createSessionClioIdentityPort, LocalEvalReporterFactory, } from '../../service/session-clio/index.js';
import { createDesktopErrorReporter, createLLMFailureReportHook, } from '../../infra/error-reporting/index.js';
import { LocalSessionController } from '../../service/session-system/index.js';
import { createLocalRuntimeTelemetrySink, createMatrixToolLogger, createObservabilityEventSink, JsonlFileObservabilitySink, } from '../../infra/observability/index.js';
import { formatV2TimestampParts, resolveV2EventDir } from '../../infra/legacy-db/v2-paths.js';
import { SqliteLocalMessageStore, SqliteLocalQueueStore, SqliteLocalSessionStore, } from '../../infra/legacy-db/sqlite-persistence.js';
import { FileSessionLedgerStore } from '../../infra/file/session-ledger.js';
import { SqliteLocalSessionProjectionStore } from '../../infra/file/session-projection.js';
import { FileSessionSnapshotStore } from '../../infra/file/session-snapshot.js';
import { LedgerBackedLocalSessionStore, LiveSessionWriter, } from '../../infra/file/session-writer.js';
import { buildLocalRuntimeMetricsClient } from '../../infra/observability/host-metrics.js';
import { LocalBashCompletionCorrelation } from '../../infra/observability/bash-completion-correlation.js';
import { composeTelemetrySinks, createLocalRuntimeMetricsReporter, } from '../../infra/observability/host-wiring.js';
export function createLocalRuntimeHost(options) {
    const { dataDir, nowMs } = options;
    // Expose resolved dataDir so skill content template variables
    // ({{DATA_DIR}}) resolve correctly regardless of entry point
    // (Electron, CLI, daemon).
    process.env.MINIMAX_DATA_DIR = dataDir;
    const { observability, telemetry, metricsClient, evalReporterFactory, errorReporter, llmRequestFailureHook, bashCompletionCorrelation, metricsReporter, } = createHostTelemetry(options);
    const { configGetter, configUpdater } = resolveHostConfig(options, metricsClient);
    // Agent state is owned by the composed Agent service. This compatibility
    // factory only constructs Session/queue and other local runtime stores.
    const messageStore = new SqliteLocalMessageStore(dataDir);
    const ledgerStore = new FileSessionLedgerStore(dataDir, { metricsClient });
    const projectionStore = new SqliteLocalSessionProjectionStore(dataDir);
    const snapshotStore = new FileSessionSnapshotStore(dataDir, { metricsClient });
    const sessionWriter = new LiveSessionWriter({
        ledgerStore,
        messageStore,
        projectionStore,
        snapshotStore,
    });
    const sessionStore = new LedgerBackedLocalSessionStore({
        delegate: new SqliteLocalSessionStore(dataDir),
        writer: sessionWriter,
    });
    const queuedMessageStore = new SqliteLocalQueueStore(dataDir);
    const legacyOpencodeEnabled = options.legacyOpencodeEnabled ?? false;
    const controller = new LocalSessionController({
        store: sessionStore,
        nowMs,
        ...(evalReporterFactory ? { evalReporterFactory } : {}),
        assertSessionMutationAllowed: (operation) => assertConversationUnavailable(`session-controller-${operation}`),
    });
    const { accountHold, authContextGetter } = composeAccountHold(options, nowMs);
    // 模型代理回 40321 时本地记下封控，之后 60 秒内的请求在本地判定。
    const accountHoldAwareFailureHook = withAccountHoldPassiveLearning(llmRequestFailureHook, accountHold);
    const apiHostOptions = copyV2LayoutMigrationReceipt(options, {
        controller,
        messageStore,
        ledgerStore,
        projectionStore,
        snapshotStore,
        sessionWriter,
        queuedMessageStore,
        runtimeMode: options.runtimeMode,
        capabilities: options.capabilities,
        shellFamily: options.shellFamily,
        capabilityProfile: options.capabilityProfile,
        mavisCronAdapterProvider: options.mavisCronAdapterProvider,
        deleteAgentCronTasks: options.deleteAgentCronTasks,
        cronConsumerEnabled: options.cronConsumerEnabled,
        runtimeConversation: options.runtimeConversation,
        reviewPromptDir: options.reviewPromptDir,
        deferChannelStartup: options.deferChannelStartup,
        channelComposition: options.channelComposition,
        globalEventPublisher: options.globalEventPublisher,
        agentResolver: options.agentResolver,
        agentRuntimePort: options.agentRuntimePort,
        promptSnapshots: options.promptSnapshots,
        disableLegacyConversation: options.disableLegacyConversation,
        deferQuestionnaireRecovery: options.deferQuestionnaireRecovery,
        workspaceIndexingEnabled: options.workspaceIndexingEnabled,
        workspaceEvalTurnCaptures: options.workspaceEvalTurnCaptures,
        composerSendBehavior: options.composerSendBehavior,
        createBackgroundTaskRuntime: options.createBackgroundTaskRuntime,
        runLegacyImCredentialMigration: options.runLegacyImCredentialMigration,
        runtimeOwnerKind: options.runtimeOwnerKind,
        runtimeStartupToken: options.runtimeStartupToken,
        startupExecutionPolicy: options.startupExecutionPolicy,
        configGetter,
        modelResolver: options.modelResolver,
        authContextGetter,
        accountHold,
        accountHoldBashShimDir: options.accountHoldBashShimDir,
        authContextInvalidator: options.authContextInvalidator,
        routingContextGetter: options.routingContextGetter,
        isContextWindowUsageEnabled: options.isContextWindowUsageEnabled,
        fetchImpl: options.fetchImpl,
        errorReporter,
        llmRequestFailureHook: accountHoldAwareFailureHook,
        bashCompletionCorrelation,
        configUpdater,
        hostDiagnosticsProvider: options.hostDiagnosticsProvider,
        remoteSessionHost: options.remoteSessionHost,
        peerRuntimeHost: options.peerRuntimeHost,
        skillRegistryDiagnostics: options.skillRegistryDiagnostics,
        skillEnabledState: options.skillEnabledState,
        skillRuntime: options.skillRuntime,
        pluginHookPermissionStore: options.pluginHookPermissionStore,
        mergeRequests: options.mergeRequests,
        contentSafety: options.contentSafety,
        cliSunsetNotice: options.cliSunsetNotice,
        defaultWorkspaceDir: options.defaultWorkspaceDir,
        legacyOpencodeEnabled,
        telemetry,
        ...(evalReporterFactory ? { evalReporterFactory } : {}),
        matrixLogger: createMatrixToolLogger(observability),
        nowMs,
        metricsReporter,
        metricsClient,
        getCollectionPolicy: options.getCollectionPolicy,
        ptcDefault: options.ptcDefault,
        createWorkspaceIndexingObservationSink: options.createWorkspaceIndexingObservationSink,
        ...(options.mcpRuntime ? { mcpService: options.mcpRuntime } : {}),
        ...(options.wechatRuntimeSdk ? { wechatRuntimeSdk: options.wechatRuntimeSdk } : {}),
    });
    const apiHost = new LocalRuntimeApiHost(apiHostOptions);
    if (options.sandboxOperationsFactory) {
        const buildOwnerTurnToolSources = apiHost.buildOwnerTurnToolSources.bind(apiHost);
        apiHost.buildOwnerTurnToolSources = (input) => buildOwnerTurnToolSources({
            ...input,
            sandboxOperationsFactory: options.sandboxOperationsFactory,
        });
    }
    const ready = Promise.resolve();
    const handleRequest = apiHost.handleRequest.bind(apiHost);
    apiHost.handleRequest = async (request) => {
        await ready;
        return handleRequest(request);
    };
    return {
        apiHost,
        controller,
        dataDir,
        ready,
        metricsClient,
        observability,
        ...(evalReporterFactory ? { evalReporterFactory } : {}),
    };
}
/**
 * 封控标记叠加在取登录态的唯一入口上：桌面端、TUI 和 `mcode exec` 都从这里读，
 * 所以每个判断点拿到的登录态都已经带 `accountHold`。宿主自己不用改。
 */
function composeAccountHold(options, nowMs) {
    const rawAuthContextGetter = options.authContextGetter ?? (() => undefined);
    // 状态查询的网关客户端在宿主这一层建：account-hold service 不依赖 service/matrix，
    // 否则两个 service 会互相引用成环。
    //
    // 状态查询走宿主注入的 `fetchImpl`：桌面端检测到代理时注入的是走 EnvHttpProxyAgent
    // 的 fetch（代理地址非法时是拒绝一切的 blocked fetch），不接就会退回 undici 默认
    // Agent，既不读代理环境变量、也在本该 fail-closed 时带着 token 直连。
    // 要断言出站 fetch 次数的测试改注入 `accountHoldQueryStatus`，那条路径不发请求。
    const statusClient = new LocalMatrixClient({
        authContextGetter: rawAuthContextGetter,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.authContextInvalidator
            ? { authContextInvalidator: options.authContextInvalidator }
            : {}),
        ...(options.routingContextGetter ? { routingContextGetter: options.routingContextGetter } : {}),
    });
    // 注入 accountHoldQueryStatus 时这个客户端不会被用到：那条路径一次请求都不发。
    const queryStatus = options.accountHoldQueryStatus ?? gatewayAccountHoldStatusQuery(statusClient);
    const accountHold = initializeAccountHoldService({
        authContextGetter: rawAuthContextGetter,
        queryStatus,
        ...(nowMs ? { now: nowMs } : {}),
    });
    return {
        accountHold,
        authContextGetter: options.authContextGetter ? () => accountHold.authContext() : undefined,
    };
}
/** 状态接口查询：读包体，认不出答案就返回 undefined。 */
function gatewayAccountHoldStatusQuery(client) {
    return async (signal) => readAccountHoldStatusAnswer(await client.getGatewayJson(ACCOUNT_HOLD_STATUS_PATH, signal, ACCOUNT_HOLD_QUERY_TIMEOUT_MS));
}
function isPlainConfigObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function readConfigPath(target, pathParts) {
    let cursor = target;
    for (const segment of pathParts) {
        if (!isPlainConfigObject(cursor))
            return undefined;
        cursor = Reflect.get(cursor, segment);
    }
    return cursor;
}
function setConfigPath(base, pathParts, value) {
    const [head, ...rest] = pathParts;
    if (!head)
        return base;
    const clone = { ...base };
    if (rest.length === 0) {
        if (value === undefined)
            Reflect.deleteProperty(clone, head);
        else
            Reflect.set(clone, head, value);
        return clone;
    }
    const existingChild = Reflect.get(clone, head);
    const childBase = isPlainConfigObject(existingChild) ? existingChild : {};
    Reflect.set(clone, head, setConfigPath(childBase, rest, value));
    return clone;
}
function extractUpdatedConfigPaths(body, preparedCommitPayload) {
    const rawPaths = typeof body.field === 'string' && body.field.trim()
        ? [body.field.trim()]
        : Object.keys(preparedCommitPayload ?? body).filter((key) => key !== 'field' && key !== 'set' && key !== 'unset' && key !== 'merge');
    const paths = [];
    for (const rawPath of rawPaths) {
        const parts = rawPath
            .split('.')
            .map((part) => part.trim())
            .filter(Boolean);
        const root = parts[0];
        if (!root || root === 'dataDir' || root === 'provider')
            continue;
        paths.push(parts);
    }
    return paths;
}
function withCommittedFileConfigOverlay(rawGetter, rawUpdater) {
    const overlaidPaths = new Map();
    return {
        configGetter: () => {
            const base = rawGetter();
            if (overlaidPaths.size === 0)
                return base;
            const liveDisk = getConfig();
            let merged = { ...base };
            for (const parts of overlaidPaths.values()) {
                merged = setConfigPath(merged, parts, readConfigPath(liveDisk, parts));
            }
            return merged;
        },
        configUpdater: async (body, extraMutableRoots, preparedCommitPayload) => {
            const result = await rawUpdater(body, extraMutableRoots, preparedCommitPayload);
            const afterBase = rawGetter();
            const afterIssues = Reflect.get(afterBase, 'configIssues');
            const committedIssues = Reflect.get(result.config, 'configIssues');
            const readsLiveFileConfig = Array.isArray(afterIssues) && afterIssues === committedIssues;
            if (readsLiveFileConfig) {
                // Hosts that already read getConfig() live (TUI, Electron) pick up file writes and
                // external hot-reloads on their own while keeping process-scoped launch projections
                // as the final boundary.
                overlaidPaths.clear();
                return result;
            }
            for (const parts of extractUpdatedConfigPaths(body, preparedCommitPayload)) {
                const key = parts.join('.');
                if (!isDeepStrictEqual(readConfigPath(afterBase, parts), readConfigPath(result.config, parts))) {
                    overlaidPaths.set(key, parts);
                }
                else {
                    overlaidPaths.delete(key);
                }
            }
            return result;
        },
    };
}
function resolveBaseConfigBoundary(options) {
    if (options.configGetter && !options.configUpdater) {
        return withCommittedFileConfigOverlay(options.configGetter, updateLocalConfigFile);
    }
    return {
        configGetter: options.configGetter ?? (() => getConfig()),
        configUpdater: options.configUpdater ?? updateLocalConfigFile,
    };
}
function resolveHostConfig(options, metricsClient) {
    // Every config this host hands out carries the effective prompt-suggestion
    // and Next Step opt-ins, the Bunny and advisor switches, the advisor's join
    // mode and review interval, and the signed-in account's MiniApp suggestion
    // switch.
    const baseBoundary = resolveBaseConfigBoundary(options);
    const bunnyConfig = withEffectiveBunnyConfig({
        ...withEffectivePromptSuggestionConfig({
            ...baseBoundary,
            getPromptSuggestionPolicy: options.getPromptSuggestionPolicy,
        }),
        getBunnyPolicy: options.getBunnyPolicy,
        getUserId: () => options.authContextGetter?.()?.realUserID,
        ...(options.bunnyBuildVariant ? { buildVariant: options.bunnyBuildVariant } : {}),
        metricsClient,
    });
    const effective = withEffectiveMiniAppSuggestionConfig({
        ...bunnyConfig,
        // The signed-in account owns the MiniApp suggestion switch; hosts without
        // an account store keep the config file's value.
        ...(options.miniAppSuggestionAccountPreference
            ? { accountPreference: options.miniAppSuggestionAccountPreference }
            : {}),
    });
    const advisorConfig = withEffectiveAdvisorConfig({
        ...effective,
        getAdvisorPolicy: options.getAdvisorPolicy,
    });
    const config = withEffectiveGenUiConfig({
        ...advisorConfig,
        getGenUiPolicy: options.getGenUiPolicy,
    });
    // Read the warnings off the config this host actually runs on, not off the
    // global `getConfig()`. Both product entries derive their getter from
    // `getConfig()`, so a clamped `goal` key still surfaces here; tests that
    // inject a hand-built config carry no warnings and stay silent without this
    // needing to know whether the getter was injected.
    const parsed = config.configGetter();
    for (const warning of parsed.goalWarnings ?? []) {
        logger.warn({ warning }, 'Goal config fell back to a safe default');
    }
    // The shared config parser cannot log (the interactive TUI draws on the same terminal).
    for (const warning of parsed.agents?.warnings ?? []) {
        logger.warn({ warning }, 'Agent capability config ignored unknown IDs');
    }
    return config;
}
function evalAccountIdentityGetter(options) {
    const identity = createSessionClioIdentityPort({
        authContext: () => options.authContextGetter?.(),
    });
    return () => {
        const account = identity.current()?.identityKey;
        const loginEpoch = options.authContextGetter?.()?.loginEpoch;
        return { ...(account ? { account } : {}), ...(loginEpoch ? { loginEpoch } : {}) };
    };
}
function createHostTelemetry(options) {
    const { dataDir, nowMs } = options;
    const runtimeNowMs = nowMs ?? (() => Date.now());
    const observability = options.observability ??
        createObservabilityEventSink({
            component: 'local-runtime',
            context: {
                dataDir,
                runtimeOwnerKind: options.runtimeOwnerKind,
                ...(options.runtimeMode ? { runtimeMode: options.runtimeMode } : {}),
            },
            nowMs,
            sinks: [
                new JsonlFileObservabilitySink({
                    dir: () => resolveV2EventDir(dataDir, runtimeNowMs()),
                    dateStamp: (epochMs) => formatV2TimestampParts(epochMs).date,
                    filePrefix: 'runtime-events',
                    nowMs,
                }),
            ],
        });
    const telemetry = composeTelemetrySinks(options.telemetry, createLocalRuntimeTelemetrySink(observability));
    const uploadsEnabled = options.diagnosticUploadsEnabled !== false;
    const metricsClient = (uploadsEnabled ? options.metricsClient : undefined) ?? buildLocalRuntimeMetricsClient(options);
    const evalReporterFactory = options.evalCapture
        ? new LocalEvalReporterFactory({
            // Trajectory batches are tied to the same account identity Session Clio records use.
            getAccountIdentity: evalAccountIdentityGetter(options),
            ...options.evalCapture,
            metricsClient,
        })
        : undefined;
    const errorReporter = uploadsEnabled
        ? createDesktopErrorReporter({
            authContextGetter: options.authContextGetter,
            routingContextGetter: options.routingContextGetter,
            fetchImpl: options.fetchImpl,
        })
        : undefined;
    const llmRequestFailureHook = errorReporter
        ? createLLMFailureReportHook(errorReporter, {
            appVersion: options.appVersion,
        })
        : undefined;
    const bashCompletionCorrelation = new LocalBashCompletionCorrelation(metricsClient);
    // Runtime-start beacon: one bare-name counter per host boot (stored as
    // `local_runtime_started_total` — the server prepends the service name).
    metricsClient.counter('started_total', 1);
    const metricsReporter = createLocalRuntimeMetricsReporter(metricsClient);
    return {
        observability,
        telemetry,
        metricsClient,
        evalReporterFactory,
        errorReporter,
        llmRequestFailureHook,
        bashCompletionCorrelation,
        metricsReporter,
    };
}
function assertConversationUnavailable(operation) {
    throw new Error(`Local Runtime V1 Conversation is unavailable: ${operation}`);
}
//# sourceMappingURL=initialize.js.map