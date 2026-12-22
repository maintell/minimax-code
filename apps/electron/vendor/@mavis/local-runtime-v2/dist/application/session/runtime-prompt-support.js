import { getRuntimeRegion, getRuntimeBuildEnv } from '@mavis/config';
import { publishBestEffort } from '../events.js';
import { createAgentSessionPorts } from '../agent/agent-application.js';
import { createRuntimeSessionComposition, createRuntimeAgentReferenceProjection, } from './runtime-services-composition.js';
import { GlobalInstructions } from '../../service/turn-system/index.js';
import { channelModelInvalidReceiptText } from '../../service/channel-system/index.js';
import { initializeComputerUseProductCapabilities } from '../../service/computer-use/index.js';
import { resolveRuntimeMiniAppOptions } from '../../service/miniapp/index.js';
import { initializeQuotaAutoResume } from '../../service/quota-auto-resume/index.js';
import { createSubscriptionQuota } from '../../service/subscription-quota/index.js';
import { resolvePluginServiceLogger } from './plugin-service-logger.js';
import { LocalPromptSnapshotSource } from '../../service/agent/index.js';
import { readCoordinatorRoster } from './coordinator-roster.js';
import { initializeRuntimePromptSupport, } from '../../service/prompt-config/index.js';
/** Keeps Prompt-specific wiring outside the shared service composition flow. */
export async function initializeRuntimeServicePromptSupport(input) {
    const local = await input.agentService.frozenPromptSource?.();
    const support = await initializeRuntimePromptSupport({
        // Hotfix: keep package prompts paired with this client, including when an
        // existing profile explicitly enables auto-update. Do not bind old disk caches.
        enabled: false,
        dataDir: input.dataDir,
        ...(input.promptConfigKey ? { promptConfigKey: input.promptConfigKey } : {}),
        plugin: input.plugin,
        agentService: input.agentService,
        snapshotFactory: {
            create: (options) => new LocalPromptSnapshotSource(options),
        },
        ...(input.promptFileReader ? { promptFileReader: input.promptFileReader } : {}),
    });
    return local ? { ...support, promptSnapshots: local } : support;
}
export async function createRuntimePromptSessionSupport(input) {
    const { options, safety, nowMs, writeGlobalEvent, inspector, browserUse } = input;
    const globalInstructions = new GlobalInstructions(options.dataDir);
    const promptSupport = await initializeRuntimeServicePromptSupport({
        ...options,
        promptConfig: options.compatibility.promptConfig,
        plugin: options.compatibility.plugin,
    });
    const { promptSnapshots, internalTurnPromptReads } = promptSupport;
    const agentSessionPorts = createAgentSessionPorts(options.agentService);
    const serviceLogger = resolvePluginServiceLogger(options.logger);
    const configGetter = options.compatibility.agentHost.preparation.configBuilder.config;
    const subscriptionQuota = createSubscriptionQuota({
        ...options.compatibility.sessionHandoff.cloud,
        nowMs,
    });
    const usesBuiltinAccountModel = (modelName) => modelName.startsWith('minimax/') && configGetter().minimaxModelSource !== 'minimax_api_key';
    const quotaAutoResume = initializeQuotaAutoResume({
        db: options.db,
        nowMs,
        // Absent means on; only an explicit `false` turns the setting off.
        enabled: () => configGetter().quotaAutoResume?.enabled !== false,
        desktopHost: options.runtimeOwnerKind === 'electron',
        quota: subscriptionQuota,
        usesBuiltinAccountModel,
        onStateChanged: (payload) => publishBestEffort(writeGlobalEvent, { type: 'quota.auto_resume.updated', payload }),
        ...(options.logger ? { logger: options.logger } : {}),
    });
    const coordinatorRoster = await readCoordinatorRoster(options.agentService, serviceLogger);
    const productionSessionComposition = closeRosterIfThrown(coordinatorRoster, () => createRuntimeSessionComposition({
        // IM MR2/MR3: the pre-queue channel model rejection text is owned by the
        // v2 channel system copy; products no longer inject a v1 formatter.
        options: { ...options, formatChannelModelInvalid: channelModelInvalidReceiptText },
        dependencies: {
            baseProduct: {
                ...options.compatibility.agentHost,
                ...initializeComputerUseProductCapabilities({
                    baseToolSources: options.compatibility.agentHost.toolSources,
                    preferences: options.computerUsePreferences,
                    selectionScope: () => {
                        const principalId = options.compatibility.plugin
                            .authContextGetter()
                            ?.realUserID?.trim();
                        return principalId
                            ? { principalId, deployment: `${getRuntimeRegion()}-${getRuntimeBuildEnv()}` }
                            : undefined;
                    },
                    client: options.computerUseClient,
                    desktopHost: options.runtimeOwnerKind === 'electron',
                    readSessionTitle: async (sessionId) => (await productionSessionComposition.sessionSystem.sessions.repository.get(sessionId))
                        ?.title,
                    logger: options.logger,
                }),
            },
            safety,
            modelAccess: input.modelAccess,
            logger: serviceLogger,
            nowMs,
            publishGlobalEvent: writeGlobalEvent,
            agentSessionPorts,
            coordinatorRoster,
            agentReferenceProjection: createRuntimeAgentReferenceProjection(options.compatibility, options.agentService, serviceLogger),
            inspector,
            internalTurnPromptReads,
            miniappAvailable: resolveRuntimeMiniAppOptions(options) !== undefined,
            pptPreviewAvailable: options.pptPreviewRenderHost !== undefined,
            browserUse,
            promptSnapshots,
            globalInstructions,
            quotaAutoResume: quotaAutoResume.turnObserver,
            subscriptionQuota,
            usesBuiltinAccountModel,
            ...(input.turnCapabilities ? { turnCapabilities: input.turnCapabilities } : {}),
        },
    }));
    return {
        globalInstructions,
        promptSupport,
        productionSessionComposition,
        agentSessionPorts,
        quotaAutoResume,
    };
}
/**
 * The roster's background retries end with the Session System's close once it
 * is composed; a composition that throws first ends them here.
 */
function closeRosterIfThrown(roster, compose) {
    try {
        return compose();
    }
    catch (error) {
        roster.close?.();
        throw error;
    }
}
//# sourceMappingURL=runtime-prompt-support.js.map