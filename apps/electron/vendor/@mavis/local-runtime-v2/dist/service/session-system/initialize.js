import { PeekContextService, StaleCompactionMessageRepair } from './messages/index.js';
import { initializeSessionDiffCapability } from './diffs/index.js';
import { RootArchiveTitleService, SessionDeletionService, SessionLifecycleService, SessionMaintenanceService, } from './sessions/index.js';
import { ConnectorMediaClient, SessionMediaIdentityService, } from './media-identity/index.js';
export * from './sessions/repo/drizzle.js';
export * from './sessions/representation/canonical-history.js';
export * from './usage/repo/drizzle.js';
export * from './projects/repo/drizzle.js';
export { createSessionAssetRepository } from './files/repo/assets.js';
export * from './messages/repo/drizzle.js';
export * from './queue/repo/drizzle.js';
export * from './legacy-migration/repo/migration-repository.js';
export * from './owner.js';
/**
 * Adds Application use cases to the already-owned Session graph. This function
 * intentionally accepts no AppDb and creates no repository or duplicate
 * Session service.
 */
export function initializeSessionApplicationSystem(options) {
    const owner = options.owner;
    const maintenance = new SessionMaintenanceService(options.maintenance);
    const lifecycle = new SessionLifecycleService({
        clearSessionReference: (session) => owner.sessions.root.clearSessionReference(session),
        records: owner.sessions.records,
        maintenance,
        preferences: { removePin: (sessionId) => options.pin.removeSession(sessionId) },
        facts: options.facts.session,
    });
    const staleCompactionRepair = new StaleCompactionMessageRepair({
        messages: owner.repositories.messages,
        processStartedAtMs: options.processStartedAtMs,
    });
    const peekContext = new PeekContextService({
        sessions: owner.repositories.sessions,
        messages: owner.repositories.messages,
        readiness: owner.legacy,
    });
    const archiveTitle = new RootArchiveTitleService({
        sessions: owner.repositories.sessions,
        messages: {
            listRecent: async (sessionId, input) => (await owner.repositories.messages.listRecent(sessionId, input)).flatMap((message) => {
                if (typeof message.role !== 'string')
                    return [];
                return [
                    {
                        role: message.role,
                        content: message.msg_content ?? message.msgContent ?? message.content,
                    },
                ];
            }),
        },
        model: options.archiveTitleModel,
        ...(options.promptSnapshots ? { promptSnapshots: options.promptSnapshots } : {}),
        ...(options.facts.archiveTitle ? { facts: options.facts.archiveTitle } : {}),
        ...(options.locale ? { locale: options.locale } : {}),
    });
    const cleanup = {
        deleteCanvas: (sessionId) => options.canvas.deleteSession(sessionId),
        deleteArtifacts: (sessionId, artifactOptions) => owner.artifacts.deleteSession(sessionId, artifactOptions),
        deleteDiff: (sessionId) => options.compatibility.diff.deleteSession(sessionId),
        deleteCommunication: (sessionId) => options.compatibility.communication.deleteSession(sessionId),
        deleteChannelBindings: (sessionId) => options.compatibility.channelBindings.deleteSession(sessionId),
        deleteQuestionnaires: (sessionId) => options.compatibility.questionnaires.deleteSession(sessionId),
        deleteAssignment: async (sessionId) => {
            await owner.repositories.assignmentCleanup.deleteForSession(sessionId);
        },
        deletePermissions: (sessionId) => options.compatibility.permissions.deleteSession(sessionId),
        deleteGoal: (sessionId) => options.compatibility.goals.deleteSession(sessionId),
        deleteQueryCollapse: (sessionId) => owner.queryCollapse.state.deleteSession(sessionId),
        removePin: (sessionId) => options.pin.removeSession(sessionId),
        markLegacyMigrationDeleted: (sessionId) => owner.legacy.markDeleted(sessionId),
        deletePptPreview: async (sessionId) => options.pptPreview?.deleteSession(sessionId),
    };
    return {
        repositories: owner.repositories,
        sideChats: owner.sideChats,
        session: {
            query: owner.sessions.query,
            lifecycle,
            maintenance,
            deletion: {
                create: () => new SessionDeletionService({
                    sessions: owner.repositories.sessions,
                    clearSessionReference: (session) => owner.sessions.root.clearSessionReference(session),
                    records: owner.sessions.records,
                    cleanup,
                    facts: options.facts.session,
                    sideChats: owner.sideChats,
                }),
            },
        },
        messages: {
            query: owner.messages.query,
            sources: owner.messages.sources,
            conversationActions: owner.messages.conversationActions,
            inputSummaries: owner.messages.inputSummaries,
            staleCompactionRepair,
            peekContext,
        },
        files: owner.files,
        artifactCatalog: owner.artifactCatalog,
        mediaIdentity: options.compatibility.mediaIdentityCloud
            ? new SessionMediaIdentityService({
                sessions: owner.repositories.sessions,
                messages: owner.repositories.messages,
                history: owner.canonicalHistory,
                cloud: new ConnectorMediaClient(options.compatibility.mediaIdentityCloud),
            })
            : undefined,
        usage: owner.usage.service,
        queryCollapse: owner.queryCollapse.state,
        root: {
            invariant: owner.sessions.root,
            archiveTitle,
            archiveTitleModel: options.archiveTitleModel,
        },
        diff: initializeSessionDiffCapability(owner.repositories.sessions),
        queue: {
            facts: owner.queue.facts,
            committed: owner.queue.committed,
        },
        stream: owner.stream,
        project: owner.projects.service,
        sidebar: owner.projects.sidebar,
        cleanup,
    };
}
//# sourceMappingURL=initialize.js.map