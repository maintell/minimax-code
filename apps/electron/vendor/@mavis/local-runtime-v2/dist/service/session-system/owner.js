import { SessionTitleReviewService, } from './sessions/title/session-title-review-service.js';
import path, { join } from 'node:path';
import { deleteLegacyDaemonSessionMessages } from '../../infra/legacy-db/cleanup.js';
import { createLegacyOpencodeReadonlySource } from '../../infra/legacy-db/readonly-source.js';
import { createSessionSystemAgentProjection, } from './agent-projection.js';
import { SessionFilesService } from './files/service.js';
import { SessionArtifactsService } from './files/artifacts-service.js';
import { createSideChatDataCapability } from './sessions/sidechat-data-capability.js';
import { createSessionForkDataCapability } from './fork/index.js';
import { createSessionAssetRepository } from './files/repo/assets.js';
import { createSessionFileSyncRepository } from './files/repo/file-syncs.js';
import { createHistoryPersistenceRepository, createLegacyHistorySourceReader, LegacyOpencodeImporter, } from './legacy-migration/index.js';
import { createLegacySessionMigrationRepository } from './legacy-migration/repo/migration-repository.js';
import { createReleasedSessionHistoryReader, createSessionHistoryActivity, createSessionHistoryIoLane, createSessionHistoryLocationResolver, createSessionSystemCanonicalHistoryProvider, createSessionHistoryMutationAdapter, createSessionRewindCapability, ConversationActionProjectionService, MessageQueryService, SessionSourceQueryService, SessionInputSummaryService, UserMessageCommitService, } from './messages/index.js';
import { createHistoryMutationReceiptRetentionPolicy } from './retention/history-mutation-receipt-retention.js';
import { createMessageRepository } from './messages/repo/drizzle.js';
import { MessageWriteObservers, } from './messages/repo/write-observers.js';
import { createSessionSourceProjectionRepository } from './messages/repo/source-query.js';
import { createQueryCollapseProjector } from './query-collapse-projector.js';
import { createQueryCollapseState } from './query-collapse-state.js';
import { SidebarQueryService } from './projects/sidebar/query.js';
import { initializeProjectDomain } from './projects/initialize.js';
import { createProjectRepository } from './projects/repo/drizzle.js';
import { CommittedQueueService } from './queue/committed-service.js';
import { QueueCommittedFactHub } from './queue/committed-fact-hub.js';
import { createQueueDispatchCapability } from './queue/dispatch-capability.js';
import { createQueueRepository } from './queue/repo/drizzle.js';
import { EMPTY_COORDINATOR_ROSTER, createCoordinatorOwnership, } from './assignment-tasks/index.js';
import { QueueService } from './queue/service.js';
import { createQueueTurnAdmissionPriorityFence } from './queue/turn-priority-fence.js';
import { initializeSessionDomain } from './sessions/initialize.js';
import { createSessionInteractionModeCapability } from './sessions/interaction-mode-capability.js';
import { createTaskExecutionAdmissionCapability } from './sessions/task-execution-admission.js';
import { createSessionExecutionSource, createSessionStateWriter, } from './sessions/recovery/capabilities.js';
import { createSessionRepository, readSessionAgentName } from './sessions/repo/drizzle.js';
import { SessionActivationService } from './sessions/lifecycle/activation-service.js';
import { createNativeSessionRecordService, } from './sessions/support/native-record-factory.js';
import { SessionArtifactService } from './sessions/support/artifact-service.js';
import { createPlanDocumentOwner } from './sessions/support/plan-document.js';
import { SessionDeletionGate } from './sessions/lifecycle/deletion-gate.js';
import { createConversationMutationState, createSessionOperationIntentRepository, } from './mutation/index.js';
import { SessionRecoveryService, } from './sessions/recovery/recovery-service.js';
import { createSubagentExecutionEvents, } from './session-send/subagent-execution-events.js';
import { RootSessionInvariantService, } from './sessions/root/root-invariant-service.js';
import { SessionTitleService, sweepStaleEmptyRootSessions, } from './sessions/index.js';
import { SessionStreamService } from './stream/session-stream-service.js';
import { createSessionStreamProjection } from './stream/projection-writer.js';
import { createSessionUsageRepository } from './usage/repo/drizzle.js';
import { recordCommittedPiUsage } from './usage/pi-usage.js';
import { SessionUsageService } from './usage/service.js';
import { createSessionUsageCommitSignal } from './usage/commit-signal.js';
import { SessionLlmCallReportStore, SessionReportService } from '@mavis/session-report';
import { createLegacyHistoryRetentionPolicy } from './retention/legacy-history-retention.js';
import { createTurnDiffRetentionPolicy, } from './retention/turn-diff-retention.js';
import { formatRuntimeModelIdentity } from '../model-system/index.js';
import { repairRootProjectHistory, } from './_migration-root-project-history-repair.js';
import { repairLegacyDefaultProjectHistory, } from './projects/legacy-default-project-history-repair.js';
import { applyArchivedProjectSidebarBaseline, } from './projects/archived-project-sidebar-baseline.js';
/** The artifact catalog lists session deliveries from the shared database and the library's spaces and imports. */
function createArtifactCatalog(options, files) {
    return new SessionArtifactsService(options.db, files, options.artifactLibrary);
}
/** Every writer of the message rows shares one set of write observers. */
function createSessionMessages(options, nowMs, deletionGate, sessions) {
    const writeObservers = new MessageWriteObservers(options.messageWriteObservers);
    const messages = createMessageRepository({
        db: options.db,
        writeObservers,
        sourceProjectionEnabled: options.sourceProjectionEnabled,
        nowMs,
        userMessageAdmission: deletionGate.turnAdmission,
    });
    const rewind = createSessionRewindCapability({
        db: options.db,
        messages,
        sessions,
        nowMs,
        writeObservers,
    });
    return { messages, rewind };
}
function createSidebarQueryService(options, nowMs) {
    return new SidebarQueryService(options.db, nowMs, (agentName) => path.join(options.dataDir, 'agents', agentName, 'workspace'), () => options.assignmentTasks.bunnyCreatedSessionIds());
}
/** One production graph over the shared AppDb; repositories never own the connection. */
export function initializeSessionSystem(options) {
    const nowMs = options.nowMs ?? Date.now;
    const { sessions, historyLocations, interactionMode, planDocuments } = createSessionMetadataCapabilities(options, nowMs);
    const taskExecutionAdmission = createTaskExecutionAdmissionCapability({ db: options.db });
    const deletionGate = new SessionDeletionGate({ db: options.db });
    const { messages, rewind } = createSessionMessages(options, nowMs, deletionGate, sessions);
    const usage = createSessionUsageRepository({ db: options.db });
    const usageCommits = createSessionUsageCommitSignal();
    const projects = createSessionProjectRepository(options);
    const assets = createSessionAssets(options, sessions);
    const operationIntents = createSessionOperationIntentRepository({ nowMs });
    const conversationMutationState = createConversationMutationState(options.db, operationIntents);
    const turnAdmission = createTurnAdmission(deletionGate, operationIntents);
    const queueAdmission = createQueueAdmission(deletionGate, operationIntents);
    const legacyMigrations = createLegacyMigrations(options.db, nowMs);
    const assignmentStores = {
        assignmentTasks: options.assignmentTasks,
        // Session deletion and the startup sweep clean task rows up through the same repository.
        assignmentCleanup: options.assignmentTasks,
    };
    const coordinatorOwnership = createOwnership(options, sessions);
    const queueRepository = createQueueRepository({
        db: options.db,
        nowMs,
        enqueueAdmission: queueAdmission,
        ...queueRuntimeOwnerOptions(options.runtimeOwnerIdentity),
    });
    const queueFacts = new QueueCommittedFactHub(options.queueFacts);
    const sideChats = createSideChatDataCapability({
        db: options.db,
        queue: queueRepository,
        messages,
        deletion: deletionGate.turnAdmission,
        resolveModel: options.resolveQueueModel,
    });
    const queryCollapseState = createQueryCollapseState({ db: options.db, nowMs });
    const { canonicalHistory, historyMutation, historyPersistence, ioLane, llmCalls, reporting } = createSessionHistoryCapabilities(options, sessions, historyLocations, nowMs);
    const { legacy, onLegacyCleanupError } = createLegacySessionCapabilities({
        options,
        migrations: legacyMigrations,
        sessions,
        messages,
        canonicalHistory,
        nowMs,
    });
    const query = new MessageQueryService({ messages, sessions, sideChats, readiness: legacy });
    const stream = new SessionStreamService({ messages: query, nowMs });
    const storageRetentionPolicies = createStorageRetentionPolicies(options, ioLane);
    const records = createSessionRecordService({
        options,
        sessions,
        projects,
        canonicalHistory,
        nowMs,
    });
    const fork = createSessionForkDataCapability({
        sessions,
        records,
        messages,
        assets,
        historyMutation,
    });
    const roots = new RootSessionInvariantService({
        sessions,
        agents: options.rootAgents,
        ...(options.agentSurfaces ? { agentSurfaces: options.agentSurfaces } : {}),
        creation: records,
        legacyRoot: legacy,
    });
    const activation = createSessionActivationService(sessions, options.facts);
    const { titles, titleReviews } = createSessionTitles(sessions, records, options);
    const sessionDomain = initializeSessionDomain({ repository: sessions, discovery: legacy });
    const projectDomain = initializeProjectDomain({ repository: projects, sessions, nowMs });
    const queue = new CommittedQueueService({
        queue: new QueueService({
            store: queueRepository,
            sessions,
            nowMs,
            resolveModel: options.resolveQueueModel,
        }),
        facts: queueFacts,
    });
    const files = createSessionFilesService(options.db, { sessions, messages, assets, nowMs });
    const artifactCatalog = createArtifactCatalog(options, files);
    const inputSummaries = createInputSummaries(options, sessions, legacy, files);
    const artifacts = new SessionArtifactService({
        queue,
        files,
        usage,
        messages,
        history: historyPersistence,
        onLegacyCleanupError,
        canonicalHistory,
        stream,
        ...createSessionDirectoryOwners(historyLocations, sessions),
    });
    const { agentProjection, conversationActions, streamProjection } = createAgentCapabilities({
        options,
        sessions,
        messages,
        stream,
        queryCollapseState,
        operations: operationIntents,
        conversationMutationState,
        llmCalls,
        nowMs,
    });
    const usageProjector = createUsageProjector({ sessions, usage, usageCommits, nowMs });
    return {
        repositories: {
            sessions,
            projects,
            messages,
            queue: queueRepository,
            usage,
            assets,
            legacyMigrations,
            operationIntents,
            ...assignmentStores,
        },
        sessions: {
            ...sessionDomain,
            historyMutation,
            operationIntents,
            records,
            root: roots,
            activation,
            recovery: createRecoveryService({ sessions, messages, canonicalHistory, stream }, options),
            state: createSessionStateWriter(sessions),
            execution: createSessionExecutionSource(sessions, legacy),
            interactionMode,
            taskExecutionAdmission,
            deletion: createSessionDeletionCapability(deletionGate, turnAdmission),
        },
        messages: {
            repository: messages,
            query,
            sources: createSessionSourceHistory(options, messages, sessions, legacy),
            conversationActions,
            userMessages: new UserMessageCommitService({ messages, nowMs }),
            inputSummaries,
            rewind,
        },
        fork,
        sideChats,
        projects: {
            ...projectDomain,
            sidebar: createSidebarQueryService(options, nowMs),
        },
        files,
        artifactCatalog,
        coordinatorOwnership,
        queue: {
            repository: queueRepository,
            committed: queue,
            priorityFence: createQueueTurnAdmissionPriorityFence({ facts: queueFacts }),
            submission: queue,
            facts: queueFacts,
            createDispatch: (acceptance) => createQueueDispatchCapability({
                repository: queueRepository,
                acceptance,
                facts: queueFacts,
            }),
        },
        usage: createSessionUsageCapability(usage, usageProjector, usageCommits),
        titles,
        titleReviews,
        stream,
        canonicalHistory,
        historyLocations,
        planDocuments,
        conversationMutationState,
        legacy,
        artifacts,
        reporting,
        llmCalls,
        agentProjection,
        /** The stream projection's writer, which a capability owner may wrap (event-driven 6.4). */
        streamProjection: { wrap: streamProjection.wrap },
        queryCollapse: { state: queryCollapseState },
        ready: createSessionSystemReadyHandler(options, queryCollapseState, historyLocations),
        storageRetentionPolicies,
        close: createSessionSystemCloser([titles, titleReviews], stream, artifactCatalog, coordinatorOwnership.roster),
    };
}
function createSessionActivationService(sessions, facts) {
    return new SessionActivationService({
        writer: {
            reopenArchivedSession: async (sessionId) => {
                const previous = await sessions.get(sessionId);
                const updated = await sessions.update(sessionId, { archived: false });
                if (updated && (previous?.visibility ?? 'visible') !== (updated.visibility ?? 'visible')) {
                    facts.handle({ kind: 'visibility-updated', session: updated });
                }
                return updated;
            },
        },
        facts,
    });
}
function createSessionUsageCapability(repository, projector, commits) {
    return { repository, service: new SessionUsageService(repository), projector, commits };
}
function createSessionProjectRepository(options) {
    const surfaces = options.agentSurfaces;
    return createProjectRepository({
        db: options.db,
        ...(surfaces ? { privateWorkspaceRoots: () => surfaces.privateWorkspaceRoots() } : {}),
    });
}
function createSessionSystemReadyHandler(options, queryCollapseState, historyLocations) {
    let rootProjectHistoryRepair;
    let legacyDefaultProjectHistoryRepair;
    let archivedProjectSidebarBaselineChecked = false;
    let staleEmptySessionSweep;
    return async () => {
        rootProjectHistoryRepair ??= repairRootProjectHistory({
            db: options.db,
            dataDir: options.dataDir,
            defaultWorkspaceDir: options.defaultWorkspaceDir,
            rootAgents: options.rootAgents,
            diagnostics: options.rootProjectHistoryRepairDiagnostics,
        });
        await rootProjectHistoryRepair;
        legacyDefaultProjectHistoryRepair ??= repairLegacyDefaultProjectHistory({
            db: options.db,
            dataDir: options.dataDir,
            defaultWorkspaceDir: options.defaultWorkspaceDir,
            rootAgents: options.rootAgents,
            ...(options.getAgentOwnerIdentity
                ? { getAgentOwnerIdentity: options.getAgentOwnerIdentity }
                : {}),
            diagnostics: options.legacyDefaultProjectHistoryRepairDiagnostics,
        });
        await legacyDefaultProjectHistoryRepair;
        // After both repairs: they move historical sessions between projects, and
        // the baseline must judge each project by its final session set.
        if (!archivedProjectSidebarBaselineChecked && options.pinnedProjectIds) {
            archivedProjectSidebarBaselineChecked = true;
            await applyArchivedProjectSidebarBaseline({
                db: options.db,
                nowMs: options.nowMs ?? Date.now,
                agentInternalWorkspaceDir: (agentName) => path.join(options.dataDir, 'agents', agentName, 'workspace'),
                pinnedProjectIds: options.pinnedProjectIds,
                diagnostics: options.archivedProjectSidebarBaselineDiagnostics,
            });
        }
        await queryCollapseState.recoverUnfinished();
        staleEmptySessionSweep ??= runStartupStaleEmptySessionSweep(options, historyLocations);
        await staleEmptySessionSweep;
    };
}
function runStartupStaleEmptySessionSweep(options, historyLocations) {
    return sweepStaleEmptyRootSessions({
        db: options.db,
        historyLocations,
        nowMs: options.nowMs ?? Date.now,
        guard: {
            mainDatabaseSafeMode: options.mainDatabaseSafeMode === true,
            persistedStateRecovered: options.recoverPersistedState !== false,
        },
        agentInternalWorkspaceDir: (agentName) => path.join(options.dataDir, 'agents', agentName, 'workspace'),
        rootAgents: options.rootAgents,
        ...(options.pinnedSessionIds ? { pinnedSessionIds: options.pinnedSessionIds } : {}),
        ...(options.staleEmptySessionSweepDiagnostics
            ? { diagnostics: options.staleEmptySessionSweepDiagnostics }
            : {}),
    });
}
function createSessionRecordService(input) {
    const { options, sessions, projects, canonicalHistory, nowMs } = input;
    return createNativeSessionRecordService({
        sessionRepository: sessions,
        projectRepository: projects,
        agentDirectory: options.agents,
        titlePolicy: options.titlePolicy,
        ...(options.resolveRequestedModel
            ? { resolveRequestedModel: options.resolveRequestedModel }
            : {}),
        artifacts: canonicalHistory,
        facts: options.facts,
        defaultWorkspaceDir: options.defaultWorkspaceDir,
        agentInternalWorkspaceDir: (agentName) => path.join(options.dataDir, 'agents', agentName, 'workspace'),
        sessionDefaultWorkspaceDir: (sessionId) => path.join(options.dataDir, 'sessions', sessionId, 'workspace'),
        ...(options.makeSessionId ? { makeSessionId: options.makeSessionId } : {}),
        ...(options.backfillDiagnostics ? { backfillDiagnostics: options.backfillDiagnostics } : {}),
        ...(options.toolCallMode ? { toolCallMode: options.toolCallMode } : {}),
        ...(options.agentSurfaces ? { agentSurfaces: options.agentSurfaces } : {}),
        ...(options.worktreeProgress ? { worktreeProgress: options.worktreeProgress } : {}),
        nowMs,
    });
}
function createSessionSourceHistory(options, messages, sessions, readiness) {
    return new SessionSourceQueryService({
        enabled: options.sourceProjectionEnabled,
        sources: createSessionSourceProjectionRepository({ db: options.db }),
        messages,
        sessions,
        readiness,
    });
}
function createSessionMetadataCapabilities(options, nowMs) {
    const sessions = createSessionRepository({
        db: options.db,
        nowMs,
        agentInternalWorkspaceDir: (agentName) => path.join(options.dataDir, 'agents', agentName, 'workspace'),
    });
    const historyLocations = createSessionHistoryLocationResolver({
        dataDir: options.dataDir,
        sessions,
    });
    const interactionMode = createSessionInteractionModeCapability({ db: options.db, nowMs });
    const planDocuments = createPlanDocumentOwner({
        dataDir: options.dataDir,
        sessions,
        modes: interactionMode,
        locations: historyLocations,
    });
    return { sessions, historyLocations, interactionMode, planDocuments };
}
function createSessionDirectoryOwners(historyLocations, sessions) {
    const locate = async (sessionId) => {
        const session = await sessions.get(sessionId);
        if (!session)
            throw new Error(`Session not found: ${sessionId}`);
        return historyLocations.ensure(session);
    };
    return {
        reports: {
            ensureDirectory: async (sessionId) => (await locate(sessionId)).reports,
            inspectDirectory: async (sessionId) => (await historyLocations.inspectSession(sessionId))?.paths.reports,
        },
        snapshots: {
            resolveDirectory: async (sessionId) => (await locate(sessionId)).snapshots,
            inspectDirectory: async (sessionId) => (await historyLocations.inspectSession(sessionId))?.paths.snapshots,
        },
    };
}
function createLegacySessionCapabilities(input) {
    const source = createLegacyOpencodeReadonlySource({ sourceDataDir: input.options.dataDir });
    const onLegacyCleanupError = (error, sessionId) => input.options.storageRetention?.logger?.warn({ error, sessionId }, 'Legacy Session copy cleanup failed');
    const legacy = new LegacyOpencodeImporter({
        source,
        migrations: input.migrations,
        sessions: input.sessions,
        messages: input.messages,
        history: createLegacyMigrationHistory(input.canonicalHistory),
        assets: input.options.legacyMigration.assets,
        sourceDeletion: {
            deleteSessionMessages: (identity) => {
                deleteLegacyDaemonSessionMessages({ dataDir: input.options.dataDir, identity });
            },
            onError: onLegacyCleanupError,
        },
        defaultWorkspaceDir: input.options.defaultWorkspaceDir,
        primaryAgentName: input.options.legacyMigration.primaryAgentName,
        onPinnedSessionImported: input.options.onPinnedSessionImported ??
            (async () => {
                throw new Error('Imported Session Pin callback is not bound');
            }),
        onCanonicalRecovery: input.options.legacyMigration.onCanonicalRecovery,
        nowMs: input.nowMs,
    });
    return { legacy, onLegacyCleanupError };
}
function createQueryCollapseAgentProjectionOptions(state, messages, stream) {
    return {
        queryKeyForTurn: async (sessionId, turnId) => (await state.findProcessingByCurrentTurn(sessionId, turnId))?.queryKey,
        queryCollapse: createQueryCollapseProjector({ state, messages, stream }),
    };
}
function createLegacyMigrations(db, nowMs) {
    return createLegacySessionMigrationRepository({ db, nowMs });
}
function createSessionHistoryCapabilities(options, sessions, locations, nowMs) {
    const llmCalls = new SessionLlmCallReportStore({ locations });
    const reporting = new SessionReportService({ sessions, locations });
    const releasedHistory = createReleasedSessionHistoryReader({
        dataDir: options.dataDir,
        sessions,
        locations,
    });
    const ioLane = createSessionHistoryIoLane();
    const activity = createSessionHistoryActivity();
    const historyPersistence = createHistoryPersistenceRepository({ db: options.db });
    const legacyHistory = {
        sources: createLegacyHistorySourceReader({
            db: options.db,
            readLedgerSnapshot: (sessionId) => releasedHistory.readLedgerSnapshot(sessionId),
        }),
        checkpoints: historyPersistence,
    };
    const canonicalHistory = createSessionSystemCanonicalHistoryProvider({
        dataDir: options.dataDir,
        sessions,
        locations,
        legacyHistory,
        ioLane,
        activity,
        nowMs,
    });
    const historyMutation = createSessionHistoryMutationAdapter({
        dataDir: options.dataDir,
        sessions,
        locations,
        legacyHistory,
        ioLane,
        activity,
        onRewindCommitted: (input) => llmCalls.pruneAfterRewind({ sessionId: input.sessionId }),
        onForkCommitted: (input) => llmCalls.copySnapshotCompanions(input),
    });
    return { canonicalHistory, historyMutation, historyPersistence, ioLane, llmCalls, reporting };
}
/** Session-owned storage retention; the Runtime runner applies config, limits and metrics. */
function createStorageRetentionPolicies(options, ioLane) {
    return [
        ...(options.storageRetention ? [createTurnDiffRetentionPolicy(options.storageRetention)] : []),
        createHistoryMutationReceiptRetentionPolicy({ dataDir: options.dataDir, ioLane }),
        createLegacyHistoryRetentionPolicy({ db: options.db, dataDir: options.dataDir }),
    ];
}
function queueRuntimeOwnerOptions(identity) {
    if (!identity)
        return {};
    return {
        claimOwnerId: identity.createOwnerId('queue-claim'),
        isClaimOwnerAlive: (ownerId) => identity.isOwnerAlive(ownerId) !== false,
    };
}
function createSessionAssets(options, sessions) {
    return createSessionAssetRepository({
        db: options.db,
        resolveSessionWorkspaceRoot: async (sessionId) => (await sessions.get(sessionId))?.workspaceDir,
        resolveLegacySessionAssetRoot: (sessionId) => join(options.dataDir, 'v2', 'session-assets', sessionId),
    });
}
function createSessionDeletionCapability(deletionGate, turnAdmission) {
    return {
        begin: (sessionId) => deletionGate.begin(sessionId),
        complete: (sessionId) => deletionGate.complete(sessionId),
        isDeleting: (sessionId) => deletionGate.isDeleting(sessionId),
        turnAdmission,
    };
}
function createTurnAdmission(deletionGate, operations) {
    return {
        rejectionInTransaction: (db, input) => deletionGate.turnAdmission.rejectionInTransaction(db, input) ??
            (operations.blocksSessionInTransaction(db, input.sessionId)
                ? 'session-mutating'
                : undefined),
    };
}
function createQueueAdmission(deletionGate, operations) {
    return {
        rejectionInTransaction: (db, input) => deletionGate.queueAdmission.rejectionInTransaction(db, input) ??
            (operations.blocksSessionInTransaction(db, input.sessionId)
                ? 'maintenance-active'
                : undefined),
    };
}
/** Recovery closes durable child-turn markers before clearing stale Session state. */
function createRecoveryService(deps, options) {
    const { stream, ...recovery } = deps;
    return new SessionRecoveryService({
        ...recovery,
        subagentExecutions: createSubagentExecutionEvents({
            sessions: deps.sessions,
            messages: deps.messages,
            stream,
            onCommitted: options.onSubagentExecutionCommitted,
        }),
    });
}
function createAgentCapabilities(input) {
    const conversationActions = new ConversationActionProjectionService({
        sessions: input.sessions,
        messages: input.messages,
        operations: input.operations,
        availability: input.conversationMutationState,
    });
    const streamProjection = createSessionStreamProjection(input.stream);
    const agentProjection = createSessionSystemAgentProjection({
        subagentExecutions: createSubagentExecutionEvents({
            sessions: input.sessions,
            messages: input.messages,
            stream: input.stream,
            onCommitted: input.options.onSubagentExecutionCommitted,
        }),
        state: createSessionStateWriter(input.sessions),
        sessions: input.sessions,
        messages: input.messages,
        stream: input.stream,
        projectionStream: streamProjection.writer,
        conversationActions,
        conversationFacts: input.options.conversationFacts,
        ...createQueryCollapseAgentProjectionOptions(input.queryCollapseState, input.messages, input.stream),
        ...(input.options.steeringProjection
            ? { steeringProjection: input.options.steeringProjection }
            : {}),
        ...(input.options.originProjection ? { originProjection: input.options.originProjection } : {}),
        compactionFacts: composeCompactionFactSink(input.llmCalls, input.options.compactionFacts),
        ...(input.options.toolCallMode
            ? { toolCallMode: { policy: input.options.toolCallMode, sessions: input.sessions } }
            : {}),
        nowMs: input.nowMs,
    });
    return { agentProjection, conversationActions, streamProjection };
}
function composeCompactionFactSink(reports, downstream) {
    return {
        handle: async (fact) => {
            if (fact.kind === 'completed') {
                try {
                    await reports.freezeCompletedCompaction({
                        sessionId: fact.sessionId,
                        compactionId: fact.snapshotId,
                    });
                }
                catch {
                    // Report projection must never replace a committed compaction.
                }
            }
            await downstream?.handle(fact);
        },
    };
}
function createUsageProjector(input) {
    return {
        record: async (record) => {
            const session = await input.sessions.get(record.sessionId);
            if (!session)
                throw new Error(`Session not found: ${record.sessionId}`);
            const recorded = await recordCommittedPiUsage({
                store: input.usage,
                session,
                turnId: record.turnId,
                model: formatRuntimeModelIdentity(record.model) ?? null,
                nowMs: input.nowMs,
                messages: record.messages,
            });
            if (recorded > 0)
                input.usageCommits.publish(record.sessionId);
        },
    };
}
function createSessionFilesService(db, ports) {
    return new SessionFilesService({ ...ports, fileSyncs: createSessionFileSyncRepository({ db }) });
}
function createInputSummaries(options, sessions, legacy, files) {
    return new SessionInputSummaryService({
        db: options.db,
        sessions,
        readiness: {
            ensureDisplayReady: (sessionId) => legacy.ensureDisplayReady(sessionId),
            ensureAssetsReady: (sessionId) => files.ensureSessionFilesReady(sessionId),
        },
        diffs: options.inputNavigationDiffs,
    });
}
function createLegacyMigrationHistory(history) {
    return {
        getPiHistory: async (sessionId) => (await history.read(sessionId)).messages.map(assertCanonicalHistoryMessage),
        replacePiHistory: async (sessionId, messages, options) => {
            const replacementEntries = messages.map((message, index) => ({
                message,
                identity: { kind: 'new', seed: `legacy-migration:${String(index)}` },
            }));
            const baseChange = {
                sessionId,
                turnId: `legacy-migration:${sessionId}`,
                reason: 'replaceMessages',
                messages,
                replacementEntries,
            };
            await history.replace({
                ...baseChange,
                operation: {
                    id: `legacy-migration:${sessionId}${options?.snapshotId ? `:${options.snapshotId}` : ''}`,
                    kind: 'legacy-migration',
                },
                ...(options?.snapshotId ? { metadata: { replacementId: options.snapshotId } } : {}),
            });
        },
    };
}
function assertCanonicalHistoryMessage(value) {
    if (!isCanonicalHistoryMessage(value)) {
        throw new TypeError('Canonical history contains an invalid message');
    }
    return value;
}
function isCanonicalHistoryMessage(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    if (Reflect.get(value, 'role') === 'compactionSummary' &&
        typeof Reflect.get(value, 'summary') === 'string' &&
        !Object.hasOwn(value, 'timestamp') &&
        !Object.hasOwn(value, 'tokensBefore') &&
        Object.keys(value).every((key) => key === 'role' || key === 'summary')) {
        return true;
    }
    return (typeof Reflect.get(value, 'role') === 'string' &&
        typeof Reflect.get(value, 'timestamp') === 'number');
}
function createOwnership(options, sessions) {
    return createCoordinatorOwnership({
        roster: options.coordinatorRoster ?? EMPTY_COORDINATOR_ROSTER,
        tasks: options.assignmentTasks,
        sessions,
        agentOf: (sessionId) => readSessionAgentName(options.db, sessionId),
    });
}
function createSessionSystemCloser(titles, stream, artifactCatalog, roster) {
    let closePromise;
    async function close() {
        roster.close?.();
        const results = await Promise.allSettled([
            ...titles.map((service) => service.close()),
            artifactCatalog.close(),
        ]);
        stream.dispose();
        for (const result of results) {
            if (result.status === 'rejected')
                throw result.reason;
        }
    }
    return () => {
        closePromise ??= close();
        return closePromise;
    };
}
function createTitleCommitter(records, facts) {
    return async (sessionId, title, expectedTitle, outcome) => {
        // A fallback title is truncated user input, not a model summary. Keeping the Session on
        // `default` hands naming to the reply review, which reads the user inputs and the final reply
        // together; claiming `auto` would strand it on a title no model ever wrote. `titleSource` must
        // stay explicit because a title mutation without one is normalized to `manual`.
        const updated = await records.mutateSession(sessionId, outcome === 'success'
            ? { title, titleSource: 'auto', titleReviewState: 'pending' }
            : { title, titleSource: 'default', titleReviewState: 'pending' }, undefined, { title: expectedTitle, source: 'default' });
        facts.handle({ kind: 'title-updated', session: updated, title });
    };
}
function createSessionTitles(sessions, records, options) {
    const titles = new SessionTitleService({
        sessions,
        commitTitle: createTitleCommitter(records, options.facts),
        ...options.title,
    });
    const titleReviews = new SessionTitleReviewService({
        sessions,
        model: options.title.model,
        promptSnapshots: options.title.reviewPromptSnapshots,
        ...(options.title.locale ? { locale: options.title.locale } : {}),
        waitForGeneration: (sessionId) => titles.waitForGeneration(sessionId),
        commitTitle: async (sessionId, title, expected) => {
            // A reviewed title closes the pass: a Session that was still on a fallback must not be
            // reviewed again as an automatic title on the next reply.
            const updated = await records.mutateSession(sessionId, { title, titleSource: 'auto', titleReviewState: 'completed' }, undefined, expected);
            options.facts.handle({ kind: 'title-updated', session: updated, title });
        },
        onOutcome: options.title.onReviewOutcome,
        onFailure: options.title.onFailure,
    });
    return { titles, titleReviews };
}
//# sourceMappingURL=owner.js.map