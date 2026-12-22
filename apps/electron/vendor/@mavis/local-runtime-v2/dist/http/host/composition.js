import { v1ContentSafetyAccountHoldOptions } from './host-account-hold.js';
import { isBackgroundTelemetryDisabled, memoryV2OffConfigUpdates, parseSubagentConfig, resolveEffectivePtc, } from '@mavis/config';
import { closeAgentDb } from '../../infra/legacy-db/agent-db.js';
import { createLocalWorkspaceGitFacade, listFileTree, searchFiles, scanWorkspace, ManagedWorktreeService, } from '../../service/workspace/index.js';
import { resolveTaskTarget } from '../../service/agent/index.js';
import { managedBackendRoutingHeaders } from '../../infra/config/routing-headers.js';
import { LocalQuestionnaireService, } from '../../service/questionnaire/index.js';
import { readLocalPermissionMode, replyLocalPermissionRequests, } from '../../service/permission/index.js';
import { withAgentNameConflictMigrationScope } from '../../infra/legacy-db/agent-name-conflict-migration.js';
import { discardLocalAssetRegistrations, registerLocalAsset, registerMessageAttachments, resolveSessionLocalAsset, } from '../../infra/file/assets-store.js';
import { loadUserImages } from '../../infra/conversation/user-media.js';
import { SqliteQuestionnaireRequestStore } from '../../infra/legacy-db/questionnaire-request-store.js';
import {} from '@mavis/agent-tools/desktop';
import { listAllV1BackgroundTasks } from './goal-background-tasks.js';
import { createBackgroundTaskNotificationProjection, } from './background-task-notifications.js';
import { createV1WorkspaceLocalActionsPort, createV1WorkspaceIndexingWorker, } from './workspace-local-actions.js';
import {} from './initialize.js';
import { updateLocalConfigFile } from '../../infra/config/update.js';
import { createV1McpOptions, createV1PluginOptions, createV1SkillRuntimeOptions, } from './v1-runtime-options.js';
import {} from '../../service/channel-system/index.js';
import { createV1CanvasCompatibility, createV1CommerceCompatibility, createV1AttachmentRegistration, legacyCollisionMigrationId, resolveDelegatableAgentReference, createV1AgentHostProductCapabilities, createV1MiniAppToolRules, createV1ExtensionPermission, } from './agent-product-capabilities.js';
import { createV1SessionCompatibility } from './session-capabilities.js';
import { createV1BunnyHostBindings, } from './bunny-host-compatibility.js';
/**
 * Legacy Agent storage scope for the V2 cutover. Takes no lock: the caller
 * must hold the dataDir startup migration lock for the whole operation.
 */
export function withAgentStorageScope(dataDir, operation) {
    return withAgentNameConflictMigrationScope(dataDir, async (legacyScope) => {
        let active = true;
        const applyCollision = (nowMs) => {
            if (!active)
                throw new Error('Agent storage lock scope is no longer active');
            let result;
            let didApplyThrow = false;
            let applyError;
            try {
                result = legacyScope.applyCollision(nowMs);
            }
            catch (error) {
                didApplyThrow = true;
                applyError = error;
            }
            try {
                closeAgentDb(dataDir);
            }
            catch (closeError) {
                if (didApplyThrow) {
                    const details = applyError && typeof applyError === 'object'
                        ? applyError
                        : {};
                    throw Object.assign(new AggregateError([applyError, closeError], 'Agent storage migration apply and cached DB cleanup failed', { cause: applyError }), {
                        migrationId: legacyCollisionMigrationId(applyError),
                        failureStep: details.failureStep,
                        secondaryFailureStep: details.secondaryFailureStep,
                    });
                }
                throw Object.assign(new AggregateError([closeError], 'Agent storage migration cached DB cleanup failed', {
                    cause: closeError,
                }), { migrationId: result?.migrationId });
            }
            if (didApplyThrow)
                throw applyError;
            if (!result)
                throw new Error('legacy_agent_source_collision_apply_missing_result');
            return result;
        };
        try {
            return await operation({
                inspectLegacyAgentStorage: () => {
                    if (!active)
                        throw new Error('Agent storage lock scope is no longer active');
                    return legacyScope.inspectCollision();
                },
                applyLegacyAgentStorage: applyCollision,
                repairBuiltinAgentNameConflicts: async (input) => {
                    if (!active)
                        throw new Error('Agent storage lock scope is no longer active');
                    await legacyScope.repairBuiltinAgentNameConflicts(input);
                },
            });
        }
        finally {
            active = false;
        }
    });
}
/**
 * MR2: the v1 host exposes ONE authoritative capability bundle for channel
 * assembly; the v2 services own every store/adapter/runner. Only hosts with
 * a runtime conversation can execute channel turns.
 */
function buildChannelWireCompatibility(api) {
    return api.runtimeConversation ? { channelWire: () => api.buildChannelWireInput() } : {};
}
/** Binds legacy Goal/session capabilities to the injected V2 background owner. */
function buildBackgroundTaskCompatibility(api, notifications) {
    return {
        bindRuntimeOwner: (owner) => api.backgroundTaskService.bindRuntimeOwner(owner),
        bindNotificationReceipts: (receipts) => notifications.bind(receipts),
        recover: async (recoveredTurnIds) => {
            const lost = await api.backgroundTaskService.reconcileStartupLostTasks({ recoveredTurnIds });
            for (const task of lost ?? []) {
                if (task.metadata?.deliveryRequested === true) {
                    api.backgroundTasks.scheduleDelivery(task.taskId);
                }
            }
            return api.backgroundTaskService.hasPendingStartupRecovery();
        },
        pollRecovery: () => api.backgroundTaskService.pollStartupLostTasks(),
        // Pause before any task is stopped: a terminal task wakes the Session queue,
        // and a live Goal would otherwise sail through its gate and start a Turn.
        createUserStop: ({ pauseActiveGoal }) => api.backgroundTasks.createUserStopCascade(pauseActiveGoal),
    };
}
function createQuestionnaireService(host) {
    return new LocalQuestionnaireService(host.apiHost.questionnaireServiceDeps());
}
/**
 * The three host seams the sidebar tools, the later desktop tools and the UI
 * reply route bind through. Grouped so adding one does not grow the already
 * saturated compatibility factory.
 */
function desktopToolHostPorts(api) {
    return {
        sidebarTools: { bind: (owner) => api.bindSidebarTools(owner) },
        desktopAgentTools: {
            bind: (owner) => api.bindDesktopAgentTools(owner),
        },
        uiRequests: { bind: (broker) => api.bindUiRequestBroker(broker) },
    };
}
/** Projects the runtime-owned reference bridges into the concrete HTTP host. */
export function createV1RuntimeCompatibility(bridges, factories = { createQuestionnaireService }) {
    const { conversation, cron: bridge, cronAgentCleanup: agentCleanup, events: globalEvents, mcp, skill, pluginHookPermissions, mergeRequests, safety, } = bridges;
    return {
        configureHostOptions: (options, agentResolver, ports) => ({
            ...options,
            cronConsumerEnabled: false,
            mcpRuntime: mcp.capability,
            skillRuntime: skill.capability,
            pluginHookPermissionStore: pluginHookPermissions.capability,
            mergeRequests: mergeRequests.port,
            contentSafety: safety.capability,
            agentResolver,
            disableLegacyConversation: true,
            deferQuestionnaireRecovery: true,
            runtimeConversation: conversation,
            globalEventPublisher: globalEvents.publish,
            mavisCronAdapterProvider: () => bridge.adapter,
            deleteAgentCronTasks: (agentName) => agentCleanup.deleteAgentCronTasks(agentName),
            workspaceIndexingEnabled: ports.workspaceIndexing.isEnabled,
            composerSendBehavior: ports.composerSendBehavior,
            miniAppSuggestionAccountPreference: ports.miniAppSuggestionAccountPreference,
            skillEnabledState: ports.skillEnabledState,
            runLegacyImCredentialMigration: ports.runLegacyImCredentialMigration,
            cliSunsetNotice: ports.cliSunsetNotice,
            createBackgroundTaskRuntime: ports.createBackgroundTaskRuntime,
        }),
        createServiceCompatibility: (host, options, hostedCloudHandoff) => {
            const api = host.apiHost;
            const notifications = createBackgroundTaskNotificationProjection(api);
            const processLocal = createV1ProcessLocalSupport(host, notifications, mergeRequests.port);
            const workspaceIndexing = createV1WorkspaceIndexingWorker(api);
            const workspaceLocalActions = createV1WorkspaceLocalActionsPort(api);
            const listRunningWorktreeDirs = async () => (await api.listAllSessions())
                .filter((session) => session.status === 'started')
                .map((session) => session.runLocation?.resolvedDir ?? session.workspaceDir);
            return {
                ...processLocal,
                ...createV1BunnyHostBindings(api),
                bindQuestionnaireGoalProbe: (probe) => {
                    host.apiHost.isQuestionnaireGoalActive = probe;
                },
                goalHost: createV1GoalHostCapabilities(host),
                sandbox: {
                    eval: host.evalReporterFactory,
                    writeConfig: async (candidate) => {
                        await updateLocalConfigFile({}, new Set(['sandbox']), {
                            sandbox: structuredClone(candidate),
                        });
                    },
                },
                managedWorktrees: new ManagedWorktreeService({ listRunningWorktreeDirs }),
                listRunningWorktreeDirs,
                workspaceIndexing,
                workspaceLocalActions,
                cron: {
                    bindAgentCleanup: (service) => {
                        agentCleanup.bind(service);
                        bridge.bindSelfReminders(service);
                    },
                    deleteAgentTasks: (agentName) => api.deleteAgentCronTasks(agentName),
                },
                modelProvider: {
                    refreshOfficialModels: () => api.refreshOfficialModels(),
                },
                memoryMigration: createV1MemoryMigrationCompatibility(api),
                agentReferences: {
                    resolveDelegatable: (requestRef) => resolveDelegatableAgentReference(api.agentResolver, requestRef, resolveTaskTarget),
                },
                agentHost: createV1AgentHostProductCapabilities(host.apiHost, host.evalReporterFactory, hostedCloudHandoff),
                generatedAssets: {
                    registerGeneratedAsset: async (input) => {
                        const record = await registerLocalAsset({
                            ...input,
                            dataDir: api.configGetter().dataDir,
                        });
                        return {
                            assetId: record.assetId,
                            absolutePath: record.absolutePath,
                            fileName: record.fileName,
                            mimeType: record.mimeType,
                            bytes: record.bytes,
                        };
                    },
                },
                promptConfig: api.configGetter().promptConfig,
                promptSnapshots: { bind: (source) => api.bindPromptSnapshots(source) },
                ...desktopToolHostPorts(api),
                internalTurnPromptReads: {
                    bind: (registry) => api.bindInternalTurnPromptReads(registry),
                },
                attachmentRegistration: createV1AttachmentRegistration(host.apiHost),
                ...buildChannelWireCompatibility(api),
                backgroundTasks: buildBackgroundTaskCompatibility(api, notifications),
                conversation: {
                    bind: async (service) => {
                        conversation.bind(service);
                    },
                    fail: (error) => conversation.fail(error),
                    shutdown: (error) => conversation.shutdown(error),
                },
                events: { bindPublisher: globalEvents.bindPublisher },
                ...(options.miniAppSurface ? { miniAppSurface: options.miniAppSurface } : {}),
                miniAppToolRules: createV1MiniAppToolRules(() => host.apiHost.permissionRouteContext()),
                extensionPermission: createV1ExtensionPermission(() => host.apiHost.permissionRouteContext()),
                extensionTaskHost: () => host.apiHost,
                safety: {
                    bind: safety.bind,
                    apiVersion: 'v2',
                    authContextGetter: api.authContextGetter,
                    authContextInvalidator: options.authContextInvalidator,
                    routingContextGetter: api.routingContextGetter,
                    fetchImpl: api.fetchImpl,
                    testBaseURLGetter: () => api.configGetter().contentReview?.testBaseURL,
                    remoteRefreshEnabled: () => !isBackgroundTelemetryDisabled(api.configGetter()),
                    ...v1ContentSafetyAccountHoldOptions(api, options),
                },
                greeting: {
                    canSend: () => Boolean(api.authContextGetter?.()?.accessToken?.trim()),
                    sendSystemReminder: (input) => api.sendGreetingSystemReminder(input),
                },
                questionnaires: {
                    resolveLocale: () => api.questionnaireServiceDeps().resolveLocale?.() ?? 'en',
                    createService: () => factories.createQuestionnaireService(host),
                    bindOwnedAction: (handler, onFailure) => api.bindQuestionnaireOwnedActionHandler(handler, onFailure),
                    bindRequestAdmission: (admission) => api.bindQuestionnaireRequestAdmission(admission),
                },
                sessionV2: createV1SessionCompatibility(host),
                commerce: createV1CommerceCompatibility(api),
                canvas: createV1CanvasCompatibility({
                    ...api,
                    ...(api.accountHoldReporter ? { accountHoldReporter: api.accountHoldReporter } : {}),
                    authContextInvalidator: options.authContextInvalidator,
                }),
                sessionHandoff: createV1SessionHandoffCompatibility(hostedCloudHandoff, options, api),
                workspace: {
                    prepareSessionStart: (sessionId) => api.prepareWorkspaceIndexingForSessionStart(sessionId),
                    captureRevisionAfterTurn: (sessionId) => api.captureWorkspaceRevisionAfterTurn(sessionId),
                    runSessionDeletion: (sessionId, deletion) => api.runWorkspaceIndexingSessionDeletion(sessionId, deletion),
                    prewarmWorkspace: (workspaceDir) => api.prewarmWorkspaceIndexing(workspaceDir),
                    closeWorkspacePrewarm: () => api.closeWorkspaceIndexingPrewarm(),
                },
                plugin: createV1PluginOptions(host, options, api),
                skillRuntime: createV1SkillRuntimeOptions(host, options, skill.bind),
                pluginHookPermissions: { bind: pluginHookPermissions.bind },
                mergeRequests: { bind: mergeRequests.bind },
                mcp: createV1McpOptions(host, options, mcp.bind),
            };
        },
        bindHandleRequest: (handleRequest) => bridge.bindHandleRequest(handleRequest),
        failConversation: (error) => conversation.fail(error),
        shutdownConversation: (error) => conversation.shutdown(error),
    };
}
function createV1SessionHandoffCompatibility(hosted, options, api) {
    return {
        hosted,
        workspace: { scan: scanSessionHandoffWorkspace },
        cloud: {
            // The hold marker is overlaid on the single auth entry the api host
            // exposes; the raw host getter would hand the handoff client a
            // context without it, so a held account would still send prepare.
            authContextGetter: api.authContextGetter ?? (() => undefined),
            ...(options.authContextInvalidator
                ? { authContextInvalidator: options.authContextInvalidator }
                : {}),
            routingHeadersGetter: () => managedBackendRoutingHeaders(options.routingContextGetter?.()),
            fetchImpl: options.fetchImpl ?? globalThis.fetch,
        },
    };
}
function createV1MemoryMigrationCompatibility(api) {
    return {
        async disableLegacyRecall(agentName) {
            // 主 Agent 的旧目录别名属于同一个召回来源。
            const names = agentName === 'main' || agentName === 'mavis' ? ['main', 'mavis'] : [agentName];
            await api.updateConfig(Object.fromEntries(names.map((name) => [`memory.legacyRecallDisabledAgents.${name}`, true])));
        },
        async disableMemoryV2() {
            // 与新安装、旧版关闭迁移写同一组字段。
            await api.updateConfig(memoryV2OffConfigUpdates());
        },
        async setMemoryV2Model({ modelName, reasoningEffort }) {
            // 记忆只用一个模型：两个模型字段同写，与设置页保存一致。
            await api.updateConfig({
                'memory.v2.captureModel': modelName,
                'memory.v2.consolidationModel': modelName,
                'memory.v2.captureReasoningEffort': reasoningEffort,
                'memory.v2.consolidationReasoningEffort': reasoningEffort,
            });
        },
    };
}
async function scanSessionHandoffWorkspace(workspaceDir) {
    const result = await scanWorkspace(workspaceDir, {
        maxFiles: 15_000,
        // 与交接暂存器的内部路径边界一致，避免无关文件阻塞 Result 快照准备。
        excludedDirectoryNames: ['.git', '.mavis'],
        maxFileBytes: Number.MAX_SAFE_INTEGER,
        maxTotalBytes: Number.MAX_SAFE_INTEGER,
        // Handoff 搬运的是工作产物,不是可检索文本:PDF / Office 文档 /
        // 压缩包都是用户交给 Agent 处理的真实交接物。默认扫描面向 rg
        // 文本检索,会把它们整个挡在候选集外,导致推荐列表为空且无法补回。
        includeBinaryArtifacts: true,
    });
    if (result.status !== 'ready') {
        throw Object.assign(new Error('Workspace scan exceeds the candidate limit'), {
            code: 'WORKSPACE_SCAN_TOO_LARGE',
        });
    }
    return {
        revisionId: `sha256:${result.rootHash}`,
        files: result.files.flatMap((file) => file.kind === 'file'
            ? [
                {
                    relativePath: file.path,
                    sizeBytes: file.size,
                    sha256: file.sha256,
                    sensitive: false,
                },
            ]
            : []),
    };
}
export async function cleanupFailedV1Startup(v1, closeV1, warn) {
    const steps = [
        ['stop_v1_cron', () => v1?.apiHost.cronRuntime.stop()],
        ['stop_channels', () => v1?.apiHost.shutdownChannelSubsystem()],
        ['close_v1', () => closeV1?.()],
        ['close_metrics', () => v1?.metricsClient.close()],
    ];
    for (const [cleanupStep, step] of steps) {
        try {
            await step();
        }
        catch (error) {
            try {
                warn(cleanupStep, error);
            }
            catch {
                // Cleanup and its original startup failure stay primary even if reporting fails.
            }
        }
    }
}
function createV1ProcessLocalSupport(host, notifications, mergeRequests) {
    return {
        peripherals: createPeripheralApplication(host, notifications, mergeRequests),
        bindPermissionShellResolver: (resolve) => host.apiHost.bindPermissionShellResolver(resolve),
    };
}
function toQuestionnaireRecord(record) {
    if (!record)
        return undefined;
    return {
        request: record.request,
        status: record.status,
        sessionId: record.sessionId,
        ...(record.agentName ? { agentName: record.agentName } : {}),
        createdAt: record.createdAt,
        ...(record.answeredAt !== undefined ? { answeredAt: record.answeredAt } : {}),
        ...(record.dismissedAt !== undefined ? { dismissedAt: record.dismissedAt } : {}),
    };
}
/**
 * `beta.ptc` as new Sessions and post-compaction refreshes resolve it
 * (`createSessionToolCallModePolicy`): unset follows the build default.
 */
function readEffectivePtc(host) {
    return resolveEffectivePtc(host.apiHost.configGetter()).mode === 'ptc';
}
function createPeripheralApplication(host, notifications, mergeRequests) {
    const questionnaires = new LocalQuestionnaireService(host.apiHost.questionnaireServiceDeps());
    const resolveQuestionnaireAgentName = async (name) => {
        const requested = name.trim();
        return requested.toLowerCase().startsWith('agent:')
            ? host.apiHost.agentResolver.requireExactAgentKey(requested)
            : requested;
    };
    return {
        questionnaires: {
            begin: async (input) => {
                const result = await questionnaires.begin(input);
                return {
                    requestId: result.requestId,
                    schemaVersion: result.schemaVersion,
                    stepCount: result.stepCount,
                };
            },
            get: async (input) => toQuestionnaireRecord(await questionnaires.get({
                ...input,
                agentName: await resolveQuestionnaireAgentName(input.agentName),
            })),
            getPending: async (input) => (await questionnaires.getPending({
                ...input,
                agentName: await resolveQuestionnaireAgentName(input.agentName),
            }))?.request ?? undefined,
            listUnanswered: async (input) => (await questionnaires.listUnansweredV2({
                ...input,
                agentName: await resolveQuestionnaireAgentName(input.agentName),
            })).map((record) => record.request),
            findAsyncCountdownHold: async (input) => questionnaires.findAsyncCountdownHold({
                ...input,
                agentName: await resolveQuestionnaireAgentName(input.agentName),
            }),
            getLatestPlanReview: async (input) => toQuestionnaireRecord(await questionnaires.getLatestPlanReview({
                ...input,
                agentName: await resolveQuestionnaireAgentName(input.agentName),
            })),
            reply: async (input) => questionnaires.reply({
                agentName: await resolveQuestionnaireAgentName(input.agentName),
                requestId: input.requestId,
                reply: {
                    schemaVersion: 2,
                    requestId: input.requestId,
                    answers: input.answers,
                    submittedAt: input.submittedAt,
                },
            }),
            dismiss: async (input) => questionnaires.dismiss({
                ...input,
                agentName: await resolveQuestionnaireAgentName(input.agentName),
            }),
        },
        workspace: {
            git: createLocalWorkspaceGitFacade(mergeRequests),
            listFileTree: async ({ workspaceDir, path = '', signal }) => {
                signal?.throwIfAborted();
                const entries = await listFileTree(workspaceDir, path);
                signal?.throwIfAborted();
                return entries;
            },
            searchFiles: async ({ workspaceDir, query, limit, signal }) => {
                signal?.throwIfAborted();
                const matches = await searchFiles(workspaceDir, query, limit);
                signal?.throwIfAborted();
                return matches;
            },
        },
        permissions: {
            listPending: async ({ signal } = {}) => {
                signal?.throwIfAborted();
                return host.apiHost.permissionRouteContext().approvalService.listPending();
            },
            reply: ({ requestIds, decision }) => replyLocalPermissionRequests(host.apiHost.permissionRouteContext(), [...requestIds], decision),
            dismiss: ({ requestId }) => host.apiHost.permissionRouteContext().approvalService.dismiss(requestId),
        },
        account: {
            getStatus: ({ sessionId } = {}) => host.apiHost.getProcessLocalAccountStatus(sessionId),
        },
        diagnostics: {
            getRuntimeSnapshot: async () => host.apiHost.getProcessLocalRuntimeDiagnostics(),
        },
        configuration: {
            getPermissionMode: async () => readLocalPermissionMode(host.apiHost.configGetter().permissionMode),
            setPermissionMode: ({ mode }) => host.apiHost.setProcessLocalPermissionMode(mode),
            getPromptSuggestionEnabled: async () => host.apiHost.configGetter().promptSuggestion?.enabled === true,
            setPromptSuggestionEnabled: async ({ enabled }) => {
                // The same validated, lock-protected writer as the Desktop setting; an
                // explicit value then wins over every surface's default.
                await host.apiHost.updateConfig({ field: 'promptSuggestion.enabled', set: enabled });
                return host.apiHost.configGetter().promptSuggestion?.enabled === true;
            },
            getPtcEnabled: async () => readEffectivePtc(host),
            setPtcEnabled: async ({ enabled }) => {
                // The writer behind the Desktop PTC setting; an explicit value wins over the build default.
                await host.apiHost.updateConfig({ field: 'beta.ptc', set: enabled });
                return readEffectivePtc(host);
            },
            getAdvisorEnabled: async () => host.apiHost.configGetter().advisor?.enabled === true,
            setAdvisorEnabled: async ({ enabled }) => {
                // The writer behind the Desktop advisor setting; an explicit value wins over the default.
                await host.apiHost.updateConfig({ field: 'advisor.enabled', set: enabled });
                return host.apiHost.configGetter().advisor?.enabled === true;
            },
            getSubagentConcurrencyLimit: async () => parseSubagentConfig(host.apiHost.configGetter().subagent).maxConcurrentPerSession,
            setSubagentConcurrencyLimit: async ({ limit }) => {
                // The writer behind the Desktop subagent concurrency setting; live Turn admission reads the refreshed config.
                await host.apiHost.updateConfig({
                    field: 'subagent.maxConcurrentPerSession',
                    set: limit,
                });
                return parseSubagentConfig(host.apiHost.configGetter().subagent).maxConcurrentPerSession;
            },
        },
        backgroundTasks: {
            list: async ({ ownerSessionId, statuses, kinds, undeliveredOnly, excludeDeliveryDeferred, limit, cursor, includeNotification, }) => {
                const { items } = await host.apiHost.backgroundTaskService.list({
                    ownerSessionId,
                    ...(statuses ? { statuses: [...statuses] } : {}),
                    ...(kinds ? { kinds: [...kinds] } : {}),
                    ...(undeliveredOnly !== undefined ? { undeliveredOnly } : {}),
                    ...(excludeDeliveryDeferred !== undefined ? { excludeDeliveryDeferred } : {}),
                    limit: Math.min(Math.max(1, limit ?? 50), 100),
                    ...(cursor !== undefined ? { cursor } : {}),
                    orderBy: 'updated_at',
                    order: 'desc',
                });
                return includeNotification ? notifications.annotate(ownerSessionId, items) : items;
            },
        },
    };
}
function createV1GoalHostCapabilities(host) {
    const api = host.apiHost;
    const questionnaireStore = new SqliteQuestionnaireRequestStore(() => host.dataDir);
    return {
        questionnaires: () => new LocalQuestionnaireService(api.questionnaireServiceDeps()).ownedOperations(),
        hasUnresolvedQuestionnaire: (sessionId) => questionnaireStore.hasUnresolvedBySession(sessionId),
        hasPendingPermission: (sessionId) => api.hasPendingPermissionForSession(sessionId),
        hasActiveTeamOwner: (sessionId) => api.hasActiveTeamOwner(sessionId),
        // Raw rows, every page; the Goal owner maps them (`GoalBackgroundTaskRecord`).
        listUnfinishedBackgroundTasks: (sessionId, kinds) => listAllV1BackgroundTasks(api.backgroundTaskService, {
            ownerSessionId: sessionId,
            kinds: [...kinds],
            statuses: ['queued', 'running', 'stopping'],
        }),
        listFinishedBackgroundTasks: (sessionId, kinds) => listAllV1BackgroundTasks(api.backgroundTaskService, {
            ownerSessionId: sessionId,
            kinds: [...kinds],
            statuses: ['succeeded', 'failed', 'canceled', 'lost'],
            orderBy: 'created_at',
            order: 'desc',
        }),
        readSessionFacts: async (sessionId) => {
            const session = await api.getSessionById(sessionId);
            return session
                ? {
                    agentName: session.agentName,
                    parentSessionId: session.parentSessionId,
                    sessionType: session.sessionType,
                    sessionKind: session.sessionKind,
                    ...(session.purpose ? { purpose: session.purpose } : {}),
                }
                : undefined;
        },
        isReadOnlyLegacySession: (sessionId) => api.isReadOnlyLegacySession(sessionId),
        bindQuestionnaireWorkOwner: (owner) => api.bindQuestionnaireWorkOwner(owner),
        bindSubSessionRoundAttribution: (port) => api.bindSubSessionRoundAttribution(port),
        objectiveAssets: {
            resolve: ({ sessionId, assetId }) => resolveSessionLocalAsset({ dataDir: host.dataDir, sessionId, assetId }),
            register: ({ sessionId, attachments }) => registerMessageAttachments({ dataDir: host.dataDir, sessionId, attachments }),
            discard: async ({ sessionId, receipts }) => {
                await discardLocalAssetRegistrations({ dataDir: host.dataDir, sessionId, receipts });
            },
        },
        loadObjectiveImages: loadUserImages,
        verifierTaskRunner: {
            hasSession: async (sessionId) => Boolean(await api.getSessionById(sessionId)),
            inheritSessionRestrictions: (input) => api.inheritSessionPermissionRestrictions(input),
            runForeground: (input) => api.runForegroundDelegation(input),
        },
        observability: {
            logger: host.observability,
            ...(host.evalReporterFactory ? { evalReporterFactory: host.evalReporterFactory } : {}),
        },
    };
}
//# sourceMappingURL=composition.js.map