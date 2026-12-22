import { memoryContextCharsUsed } from '@mavis/shared/memory-context-budget';
import { isLegacyMemoryRecallEnabled, isMemoryV2Enabled, resolveAgentCapabilities, } from '@mavis/config';
import { join } from 'node:path';
import { AuthStorage } from '@earendil-works/pi-coding-agent/auth-storage';
import { parseBunnyAssignmentPurpose } from '@mavis/shared/bunny-assignment-purpose';
import { createHostedBackgroundReminderCapabilities } from '../../background-bash/index.js';
import { createTaskSubagentWait } from '../../background-task/index.js';
import { isLocalChildWorkerSession } from '../../session-system/index.js';
import { memoryToolsRegistered, namespacedToolGates } from '../../turn-system/index.js';
import { HttpRemoteTokenCounter, createContextUsageCapabilities } from '@mavis/harness';
import { recordMemorySessionTerminal, v1AutoMemoryWritesStopped, } from '../../memory-system/index.js';
import { PI_TURN_RUNNER_LOGGER } from '../../../infra/observability/pi-turn-logger.js';
import { createWebsiteDeployTurnProjection, prepareDeployedSources } from '../../website/index.js';
import { createHostedAttachmentCapabilities } from './hosted-agent-attachments.js';
import { toLocalSessionRecord } from './hosted-agent-session.js';
import { createCliRefusalTools, resolveHostedToolCapabilities, shouldExposeCliRefusals, } from './hosted-agent-capability-restrictions.js';
import { createHostedAgentPermissionCapabilities } from './hosted-agent-permission-capabilities.js';
import { HostedReviewCapability, resolveBuiltinReviewPromptDir } from '../../review/index.js';
import { createHostedSkillCapabilities } from './hosted-agent-skill-capabilities.js';
export {} from './hosted-agent-session.js';
/**
 * Narrow, immutable v1 capability bundle consumed by the v2 composition root.
 * It exposes product-owned facts and adapters, never the v1 Host itself.
 */
export function createHostedAgentCapabilities(host, restrictions = {}) {
    const review = createHostedReview(host);
    return {
        config: host.configGetter,
        runnerLogger: PI_TURN_RUNNER_LOGGER,
        llmRequestFailureHook: host.llmRequestFailureHook,
        observeLLMRequest: host.observeLLMRequest,
        authContextGetter: host.authContextGetter,
        accountHold: host.accountHold,
        authContextInvalidator: host.authContextInvalidator,
        routingContextGetter: host.routingContextGetter,
        fetchImpl: host.fetchImpl,
        providerAuthGetter: (provider) => AuthStorage.create(join(host.configGetter().dataDir, 'codex-auth.json')).getApiKey(provider, {
            includeFallback: false,
        }),
        skills: createHostedSkillCapabilities(host, restrictions),
        skillToolGates: (input) => hostedSkillToolGates(host, restrictions, input),
        memory: host.memoryFacade,
        toolSources: {
            resolve: (input) => resolveHostedToolSources(host, restrictions, input),
        },
        review,
        websiteDeploy: createHostedWebsiteDeployCapabilities(host),
        createChildBashLifecycle: (input) => {
            const scope = {
                sessionId: input.session.sessionId,
                turnId: input.turnId,
                signal: input.signal,
            };
            if (isLocalChildWorkerSession(input.session)) {
                return host.backgroundTasks.createChildBashLifecycle(scope);
            }
            // A Bunny task's Turn waits for the subagents it started, so it reports after them.
            return parseBunnyAssignmentPurpose(input.session.purpose) !== undefined
                ? createTaskSubagentWait(host.backgroundTaskService, scope)
                : undefined;
        },
        checkpointState: {
            captureSubagents: (input) => host.backgroundTaskService.captureCheckpointSnapshot(input.sessionId),
        },
        reminders: {
            ...createHostedBackgroundReminderCapabilities(host.backgroundTaskService),
            buildSystem: async (input) => {
                const session = {
                    ...toLocalSessionRecord(input.session),
                    agentName: input.resourceAgentName,
                };
                const reminderSession = {
                    ...host.localDataCollector.toSessionInfo(session, undefined, {
                        recallEnabled: input.session.memoryPolicy?.recallEnabled !== false && !input.memoryOff,
                        writeEnabled: input.session.memoryPolicy?.writeEnabled !== false,
                    }),
                    environmentInSystemPrompt: true,
                    ...(input.sessionIdInContext ? { sessionIdInContext: true } : {}),
                    ...(input.reminderAllowlist ? { reminderAllowlist: input.reminderAllowlist } : {}),
                    ...(input.reminderDenylist ? { reminderDenylist: input.reminderDenylist } : {}),
                    memoryContextCharsUsed: memoryContextCharsUsed(input.contextUsagePromptRanges),
                };
                const reminderMessage = host.localDataCollector.toMessage(input.promptText, input.turnId, input.model);
                const reminder = await host.systemReminderService.buildReminder(reminderSession, reminderMessage, { ...systemReminderBuildOptions(input), splitStatic: true });
                const staticContent = reminder.staticText ? asSingleReminderBlock(reminder.staticText) : '';
                return {
                    content: asSingleReminderBlock(reminder.text),
                    ...(staticContent ? { staticContent } : {}),
                    ...(reminder.diagnostic !== undefined ? { diagnostic: reminder.diagnostic } : {}),
                    ...(reminder.finalizeTelemetry
                        ? {
                            finalizeTelemetry: (final) => reminder.finalizeTelemetry?.({
                                text: final.content,
                                ...(final.diagnostic !== undefined ? { diagnostic: final.diagnostic } : {}),
                            }),
                        }
                        : {}),
                };
            },
        },
        attachments: createHostedAttachmentCapabilities(host),
        permissions: createHostedAgentPermissionCapabilities(host),
        hooks: {
            beforeToolCall: (...args) => host.hookService.beforeToolCall(...args),
            afterToolCall: (...args) => host.hookService.afterToolCall(...args),
        },
        reviewContent: host.contentSafetyChecker,
        fileChanges: {
            begin: async (input) => {
                await host.turnFileChanges.begin(toLocalSessionRecord({
                    sessionId: input.sessionId,
                    agentName: input.agentName,
                    workspaceDir: input.workspaceDir,
                    sessionType: 'branch',
                    archived: false,
                    status: 'started',
                    createdAtMs: host.nowMs(),
                    updatedAtMs: host.nowMs(),
                }), input.turnId);
            },
            finalize: (input) => host.turnFileChanges.finalizeLatestPending(input.sessionId, {
                turnId: input.turnId,
                ...(input.assistantMessageId ? { assistantMessageId: input.assistantMessageId } : {}),
            }),
            markFailed: (input) => host.turnFileChanges.markPendingFailed(input.sessionId, input.turnId),
            takeToolProgress: (input) => host.turnFileChanges.takeToolArtifactProgress(input),
        },
        terminalMemory: {
            record: (input) => {
                if (restrictions.disableMemory ||
                    host.configGetter().memory?.enabled === false ||
                    // v2 写入互斥（§15.16）：daily 记账是 daily digest 的唯一来源，一并停写。
                    v1AutoMemoryWritesStopped(host.configGetter().memory)) {
                    return Promise.resolve();
                }
                return recordMemorySessionTerminal({
                    ...input,
                    nowMs: host.nowMs,
                    memoryFacade: host.memoryFacade,
                    emitBusEvent: (type, payload) => host.emitBusEvent(type, payload),
                });
            },
        },
        contextUsage: createContextUsageCapabilities({
            isEnabled: host.isContextWindowUsageEnabled,
            ...(host.fetchImpl ? { fetchImpl: host.fetchImpl } : {}),
        }),
        reportFailure: (sessionId, message) => host.reportPiTurnFailure(sessionId, message),
        metricsClient: host.metricsClient,
    };
}
function createHostedReview(host) {
    return new HostedReviewCapability({
        reviewPromptDir: host.reviewPromptDir ?? resolveBuiltinReviewPromptDir(),
        configGetter: host.configGetter,
        ...(host.runtimeConversation ? { conversation: host.runtimeConversation } : {}),
        ...(host.metricsClient ? { metricsClient: host.metricsClient } : {}),
        remoteCounter: new HttpRemoteTokenCounter({
            timeoutMs: 3_000,
            ...(host.fetchImpl ? { fetchFn: host.fetchImpl } : {}),
        }),
        nowMs: host.nowMs,
        // 两个读取器在最小 host（单测夹具、精简装配）上可缺席；消费方本就接受 undefined。
        promptSnapshots: () => host.getPromptSnapshots?.(),
        internalTurnPromptReads: () => host.getInternalTurnPromptReads?.(),
        subSessionRoundAttribution: () => host.subSessionRoundAttribution,
    });
}
function createHostedWebsiteDeployCapabilities(host) {
    return {
        materializeSources: (input) => prepareDeployedSources({
            authContextGetter: host.authContextGetter,
            routingContextGetter: host.routingContextGetter,
            fetchImpl: host.fetchImpl,
        }, { content: input.content, signal: input.signal }, input.workspaceDir),
        createTurnProjection: createWebsiteDeployTurnProjection,
    };
}
async function resolveHostedToolSources(host, restrictions, input) {
    const sources = await resolveHostedOwnerToolSources(host, restrictions, input);
    if (input.toolsDisabled || !shouldExposeCliRefusals(restrictions, input.coordination)) {
        return sources;
    }
    const refusals = createCliRefusalTools();
    const refusalNames = new Set(refusals.map((tool) => tool.def.name));
    return {
        ...sources,
        nativeTools: [
            ...sources.nativeTools.filter((tool) => !refusalNames.has(tool.def.name)),
            ...refusals,
        ],
    };
}
function resolveHostedOwnerToolSources(host, restrictions, input) {
    const builtinCapabilities = resolveHostedToolCapabilities(input.builtinCapabilities ?? resolveAgentCapabilities(), restrictions, input.coordination);
    return host.buildOwnerTurnToolSources({
        session: toLocalSessionRecord(input.session),
        turnId: input.turnId,
        resourceAgentName: input.resourceAgentName,
        ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
        ...(input.expectedAgentInstanceId
            ? { expectedAgentInstanceId: input.expectedAgentInstanceId }
            : {}),
        ...(input.skipAgentResolution ? { skipAgentResolution: true } : {}),
        builtinCapabilities,
        toolsDisabled: input.toolsDisabled,
        computerUseActive: input.computerUseActive,
        ...hostedToolMemoryOptions(host, restrictions, input),
        ...hostedToolSkillOptions(restrictions, input),
        cronEnabled: !restrictions.disableCron,
        ...(restrictions.resumeCodexAvailable === true ? { resumeCodexAvailable: true } : {}),
        ...(input.miniappAvailable === true ? { miniappAvailable: true } : {}),
        ...(input.pptPreviewAvailable === true ? { pptPreviewAvailable: true } : {}),
        ...(input.pluginRecommendationAvailable === true
            ? { pluginRecommendationAvailable: true }
            : {}),
        ...(input.desktopCapabilities ? { desktopCapabilities: input.desktopCapabilities } : {}),
        ...hostedToolCoordinationOptions(input),
    });
}
/** The Skill catalog and the `skill` tool both gate on the coordinator declaration. */
function hostedToolCoordinationOptions(input) {
    return input.coordination ? { coordination: input.coordination } : {};
}
function hostedToolMemoryOptions(host, restrictions, input) {
    const memoryEnabled = !restrictions.disableMemory &&
        host.configGetter().memory?.enabled !== false &&
        !isMemoryV2Enabled(host.configGetter().memory);
    const memoryReadEnabled = memoryEnabled &&
        isLegacyMemoryRecallEnabled(host.configGetter().memory, input.resourceAgentName) &&
        input.session.memoryPolicy?.recallEnabled !== false;
    const memoryWriteEnabled = memoryEnabled &&
        // v2 写入互斥（§15.16）：v2 接管后 v1 记忆工具停写，读取注入保留。
        !v1AutoMemoryWritesStopped(host.configGetter().memory) &&
        input.session.memoryPolicy?.writeEnabled !== false;
    return { memoryEnabled, memoryReadEnabled, memoryWriteEnabled };
}
/**
 * The four namespace Skill gates for one Turn, decided by the same adapters
 * and the same memory predicate `buildOwnerTurnToolSources` uses. The prompt's
 * Skill catalog is rendered before the Turn's tools exist, so it asks here
 * instead of recomputing availability per call site — which is how the catalog
 * and the `skill` tool drifted apart before.
 */
function hostedSkillToolGates(host, restrictions, input) {
    const availability = host.resolveNamespacedToolAvailability?.() ?? {
        desktopToolsAvailable: false,
        cronToolsAvailable: false,
    };
    const memory = hostedToolMemoryOptions(host, restrictions, input);
    return namespacedToolGates({
        desktopToolsAvailable: availability.desktopToolsAvailable,
        cronToolsAvailable: !restrictions.disableCron && availability.cronToolsAvailable,
        genUiToolsAvailable: availability.genUiToolsAvailable === true,
        memoryToolsAvailable: memoryToolsRegistered({
            memoryFacade: host.memoryFacade,
            memoryEnabled: memory.memoryEnabled,
            ...(input.excludeAgentResources ? { excludeAgentResources: true } : {}),
            ...(hostedMemoryAgentScopeEnabled(input) === undefined
                ? {}
                : { memoryAgentScopeEnabled: hostedMemoryAgentScopeEnabled(input) }),
            memoryReadEnabled: memory.memoryReadEnabled,
            memoryWriteEnabled: memory.memoryWriteEnabled,
        }),
        // The website adapters are built unconditionally for every Turn with native
        // tools and need no host adapter, exactly as `namespacedToolAvailability`
        // answers on the owner path; there is no host fact to ask for.
        websiteToolsAvailable: true,
    });
}
/** Mirrors `buildLocalTurnToolSourcesForHost`: a task child has no Agent memory scope. */
function hostedMemoryAgentScopeEnabled(input) {
    if (input.excludeAgentResources || input.session.sessionKind === 'task')
        return false;
    return input.agentMemoryEnabled;
}
function hostedToolSkillOptions(restrictions, input) {
    return {
        ...(input.agentMemoryEnabled === undefined
            ? {}
            : { memoryAgentScopeEnabled: input.agentMemoryEnabled }),
        ...(input.agentMemoryReadNames === undefined
            ? {}
            : { memoryReadAgentNames: input.agentMemoryReadNames }),
        ...(restrictions.disabledBuiltinSkillNames
            ? { disabledBuiltinSkillNames: restrictions.disabledBuiltinSkillNames }
            : {}),
    };
}
/** Options for one system reminder build; the override may leave mcode-tools-master out. */
function systemReminderBuildOptions(input) {
    return {
        ...(input.deferTelemetry ? { deferTelemetry: true } : {}),
        ...(input.availableSkillNames ? { availableSkillNames: input.availableSkillNames } : {}),
        ...(input.reminderDenylist?.has('mcodeToolsMasterReminder')
            ? { omitMcodeToolsMasterReminder: true }
            : {}),
    };
}
function asSingleReminderBlock(text) {
    const normalized = text
        .trim()
        .replaceAll(/<\s*system-reminder\s*>/giu, '')
        .replaceAll(/<\s*\/\s*system-reminder\s*>/giu, '')
        .trim();
    return normalized ? ['<system-reminder>', normalized, '</system-reminder>'].join('\n') : '';
}
//# sourceMappingURL=hosted-agent-capabilities.js.map