import { MiniAppSuggestionApplication } from './miniapp-suggestion-application.js';
import { getRuntimeBuildEnv, getRuntimeRegion } from '@mavis/config';
import { createMiniAppLaunchpadService, miniAppAccountId, } from './miniapp-launchpad-application.js';
import { LaunchpadApplication } from './launchpad-application.js';
import { ModelFavoritesPreference } from '../../service/model-system/index.js';
import { composeProcessLocalApplication } from './process-local-composition.js';
import { readLocalInstructionSources, createMiniAppIdeasCompletion, } from '../../service/turn-system/index.js';
import { createRuntimeConversationApplication } from '../conversation/runtime-conversation-application.js';
import { createRuntimeTaskChildResume } from '../conversation/task-child-resume-composition.js';
import { RemoteMessageDelivery } from '../conversation/remote-message-delivery.js';
import { ComposerSendBehaviorPreference, } from '../../service/session-system/index.js';
import { UndeliveredSideMessages, } from '../conversation/undelivered-side-messages.js';
/** Undelivered side messages over the Session's message rows, stream and Goal owner. */
export function createRuntimeUndeliveredSideMessages(input) {
    return new UndeliveredSideMessages({
        messages: input.sessionSystem.messages.repository,
        stream: input.sessionSystem.stream,
        goals: input.goalPort,
        ...(input.reportFailure ? { reportFailure: input.reportFailure } : {}),
    });
}
export function createRuntimeUserApplications(input) {
    const undeliveredMessages = createRuntimeUndeliveredSideMessages(input);
    // Replacing the objective keeps the Goal id: its undelivered rows stay but
    // stop pausing or resuming it (spec 4.6).
    input.goalPort.observeObjectiveReplaced((goal) => undeliveredMessages.detachGoal(goal.sessionId, goal.goalId));
    const composerSendBehavior = new ComposerSendBehaviorPreference(input.options.db);
    const conversation = createRuntimeConversationApplication({
        undeliveredMessages,
        sessionSystem: input.sessionSystem,
        turnSystem: input.owners.turnSystem,
        runtimeConversation: input.owners.runtimeConversation,
        prepareForSessionStart: async (sessionId) => {
            await input.workspaceIndexing.prepareSessionStart(sessionId);
        },
        attachmentRegistration: input.options.compatibility.attachmentRegistration,
        pauseActiveForAbort: input.goalPort.pauseActiveForAbort,
        noteUserMessageAccepted: input.noteUserMessageAccepted,
        metrics: input.options.metrics,
        queryCollapseKeys: input.queryCollapseKeys,
        taskChildResume: createRuntimeTaskChildResume({
            taskHost: input.options.compatibility.extensionTaskHost,
            messages: input.sessionSystem.messages.repository,
            inspection: () => input.owners.turnSystem.inspection,
            isSessionDeleting: (sessionId) => input.sessionSystem.sessions.deletion.isDeleting(sessionId),
        }),
        userInputInbox: () => input.options.compatibility.userInputInbox?.(),
    });
    const launchpad = new LaunchpadApplication({
        db: input.options.db,
        deployment: `${getRuntimeRegion()}-${getRuntimeBuildEnv()}`,
        publish: input.publish,
        suggestions: new MiniAppSuggestionApplication({
            db: input.options.db,
            quality: input.owners.turnSystem.turns.miniAppQuality,
            messages: input.sessionSystem.messages.repository,
            sessions: input.sessionSystem.sessions.repository,
        }),
        createMiniAppCreationObservationSink: input.options.createMiniAppCreationObservationSink,
        suggestIdeas: input.miniAppIdeaModel
            ? {
                complete: createMiniAppIdeasCompletion(input.miniAppIdeaModel, (id) => input.sessionSystem.sessions.repository.get(id)),
                readUserInputs: (id, options) => input.sessionSystem.messages.query.recentUserInputs(id, options),
            }
            : undefined,
        applications: input.owners.applications,
        conversation,
        plugins: input.owners.plugin,
        hasPendingQuestion: async (sessionId) => Boolean(await input.options.compatibility.peripherals.questionnaires.getPending({
            agentName: 'mavis',
            sessionId,
        })),
    });
    return {
        launchpad,
        refreshMiniAppSuggestionAccount: () => launchpad.setSuggestionAccount(miniAppAccountId(input.options.compatibility.plugin.authContextGetter())),
        services: {
            conversation,
            /** Messages from sessions on other devices (SendRemoteMessage); `auto` follows the composer. */
            remoteMessage: new RemoteMessageDelivery({
                sessions: input.owners.runtimeConversation.query,
                ingress: input.owners.runtimeConversation.ingress,
                composerSendBehavior: () => composerSendBehavior.get(),
                ...(input.options.metrics ? { metrics: input.options.metrics } : {}),
            }),
            ...createMiniAppLaunchpadService(input.options.runtimeOwnerKind, launchpad, input.options.compatibility.plugin.authContextGetter),
            skill: input.createSkillApplication(input.owners.plugin, input.sessionSystem.sessions.query, input.agentSessionPorts, { nowMs: input.nowMs, management: input.owners.skillSystem.management }),
        },
    };
}
export function createRuntimeProcessLocalApplication(input) {
    const { goals, modelAccess, options, owners, sessionSystem, skill, planEntryEnabled, bunnyFeedback, modelSystem, modelProviderApplication, } = input;
    return {
        ...composeProcessLocalApplication({
            goals,
            eventBus: options.eventBus,
            usageCommits: sessionSystem.usage.commits,
            compatibility: options.compatibility,
            listRuntimeSkills: (request) => skill.listRuntimeSkills(request),
            listSkills: owners.skillSystem.management.listSkills,
            setSkillEnabled: owners.skillSystem.management.setSkillEnabled,
            plugins: owners.plugin.plugin,
            ...(modelAccess ? { modelAccess } : {}),
            pluginControl: owners.plugin,
            miniApp: owners.miniAppComposition.services.miniApp,
            miniAppAgent: owners.miniAppAgent,
            ...(owners.miniAppComposition.services.miniAppTools
                ? { miniAppTools: owners.miniAppComposition.services.miniAppTools }
                : {}),
            ...(owners.miniAppComposition.services.miniAppMemory
                ? { miniAppMemory: owners.miniAppComposition.services.miniAppMemory }
                : {}),
            ...(owners.miniAppComposition.services.miniAppGrantWaits
                ? { miniAppGrantWaits: owners.miniAppComposition.services.miniAppGrantWaits }
                : {}),
            ...(owners.miniAppAutostart ? { miniAppAutostart: owners.miniAppAutostart } : {}),
            planEntryEnabled,
            sessionReports: sessionSystem.reporting,
            ...(bunnyFeedback ? { bunnyFeedback } : {}),
            instructions: {
                listSources: (request) => readLocalInstructionSources({ ...request, dataDir: options.dataDir }),
            },
            mcp: owners.mcp.public,
            ...(owners.mcp.auth ? { mcpAuth: owners.mcp.auth } : {}),
            pluginHookSessions: owners.turnSystem.pluginHooks,
            modelProvider: {
                application: modelProviderApplication,
                providers: modelSystem.providers,
                listProviderPresets: modelSystem.listProviderPresets,
                oauth: modelSystem.oauth,
                favorites: new ModelFavoritesPreference(options.db),
            },
        }),
        ...(input.pptPreview ? { pptPreview: input.pptPreview } : {}),
        ...(owners.plugin.appearance ? { pluginAppearance: owners.plugin.appearance } : {}),
    };
}
//# sourceMappingURL=runtime-user-applications.js.map