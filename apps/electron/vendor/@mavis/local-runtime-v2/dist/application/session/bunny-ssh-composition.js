import { createPeerRuntimeRegistry, } from '../../service/peer-runtime/index.js';
import { ExternalAssignmentExecutor, RemoteAssignmentCoordinator, routeAssignmentAssets, routeAssignmentFacts, SshAssignmentGate, TaskFilesService, } from '../../service/assignment/index.js';
import { servesDesktopClients } from './runtime-client-capabilities.js';
export function composeExternalAssignmentExecutor(deps) {
    if (deps.runtimeOwnerKind !== undefined && !servesDesktopClients(deps.runtimeOwnerKind)) {
        return undefined;
    }
    const executor = new ExternalAssignmentExecutor({
        bunnyDb: deps.bunnyDb,
        acceptPermissionSnapshot: deps.runtimeOwnerKind === 'app-server',
        storeGate: {
            get unavailable() {
                return deps.bunnyStore.unavailable;
            },
            hasData: () => deps.bunnyStore.hasData(),
            open: () => deps.bunnyStore.open?.(),
        },
        sessions: deps.sessionSystem.repositories.sessions,
        records: deps.sessionSystem.sessions.records,
        conversation: deps.conversation,
        facts: deps.facts,
        assets: deps.assets,
        events: deps.eventBus,
        agents: { taskAgent: deps.taskAgent },
        ...(deps.taskModelCheck ? { checkModel: deps.taskModelCheck } : {}),
        ...(deps.listAvailableSkills ? { listAvailableSkills: deps.listAvailableSkills } : {}),
        logger: deps.logger,
        nowMs: deps.nowMs,
    });
    deps.bunnyStore.whenOpened?.(() => executor.tasks.initializeIndex());
    return executor;
}
export function composeRemoteCoordinator(deps) {
    if (!deps.peerRuntimeHost) {
        return {
            peerRegistry: undefined,
            remoteCoordinator: undefined,
            facts: deps.localFacts,
            assets: deps.localAssets,
        };
    }
    const peerRegistry = createPeerRuntimeRegistry(deps.peerRuntimeHost);
    const remoteCoordinator = new RemoteAssignmentCoordinator({
        bunnyDb: deps.bunnyDb,
        registry: peerRegistry,
        permission: deps.permission,
        questions: deps.questions,
        tasks: deps.sessionSystem.repositories.assignmentTasks,
        worklines: deps.worklines,
        agents: {
            displayName: async (name) => (await deps.agentService.get(name)).displayName,
        },
        onRemoteReport: deps.onRemoteReport,
        onTaskChanged: deps.onTaskChanged,
        onRemoteTurnStarted: deps.onRemoteTurnStarted,
        onRemoteSlotReleased: deps.onRemoteSlotReleased,
        onClosedBackgroundTasks: deps.onClosedBackgroundTasks,
        logger: deps.logger,
        nowMs: deps.nowMs,
    });
    return {
        peerRegistry,
        remoteCoordinator,
        facts: routeAssignmentFacts({
            local: deps.localFacts,
            remote: remoteCoordinator.facts,
            tasks: deps.sessionSystem.repositories.assignmentTasks,
        }),
        assets: routeAssignmentAssets({
            local: deps.localAssets,
            remote: remoteCoordinator.facts,
            tasks: deps.sessionSystem.repositories.assignmentTasks,
        }),
    };
}
export function buildSshBunnyServices(deps) {
    const { sessionSystem, assignmentExecutor, peerRegistry, remoteCoordinator } = deps;
    const taskFiles = new TaskFilesService({
        sessions: sessionSystem.repositories.sessions,
        tasks: sessionSystem.repositories.assignmentTasks,
        ...(peerRegistry ? { registry: peerRegistry } : {}),
        ...(remoteCoordinator ? { remoteFacts: remoteCoordinator.facts } : {}),
    });
    const sshAssignmentGate = new SshAssignmentGate({
        sessions: sessionSystem.repositories.sessions,
        tasks: sessionSystem.repositories.assignmentTasks,
        ...(peerRegistry ? { peerRegistry } : {}),
        ...(remoteCoordinator ? { remoteFacts: remoteCoordinator.facts } : {}),
    });
    return {
        taskFiles,
        sshAssignmentGate,
        ...(assignmentExecutor ? { assignmentExecutor, externalTasks: assignmentExecutor.tasks } : {}),
        ...(peerRegistry ? { peerRegistry } : {}),
        ...(remoteCoordinator ? { remoteCoordinator } : {}),
    };
}
//# sourceMappingURL=bunny-ssh-composition.js.map