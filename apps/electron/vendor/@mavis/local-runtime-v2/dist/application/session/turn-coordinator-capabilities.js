import path from 'node:path';
import { resolveBunnyHomeDir } from '@mavis/shared/local-runtime-paths';
import { createAssignmentPermissionDecisions } from '../../service/assignment/index.js';
import { bunnyMemoryRoot } from '../../service/bunny/index.js';
import { createProtectedRootDecisions, readLocalPermissionMode, runtimeStateProtectedRoots, } from '../../service/permission/index.js';
import { BUNNY_DATABASE_DIR, BUNNY_TRASH_DIR } from '../../service/session-system/index.js';
import { agentHomeDirectories } from './agent-homes.js';
import { createTurnAgentKindResolver } from './turn-agent-kind.js';
export function withCoordinatorCapabilities(input) {
    const { roster } = input.sessionSystem.coordinatorOwnership;
    return {
        ...input.product,
        inputPreparation: {
            ...input.product.inputPreparation,
            resolveAgentKind: createTurnAgentKindResolver(input.sessionSystem.coordinatorOwnership),
        },
        // Bunny reads its own home (worklines, memory, notes) without asking.
        agentHomeDirectories: (agentName) => agentHomeDirectories(roster, input.options.dataDir, agentName),
        permission: {
            ...input.product.permission,
            decisions: createProtectedRootDecisions({
                sessions: input.sessionSystem.repositories.sessions,
                roots: runtimeStateProtectedRoots(input.options.dataDir),
            }, createAssignmentPermissionDecisions({
                sessions: input.sessionSystem.repositories.sessions,
                tasks: input.sessionSystem.repositories.assignmentTasks,
                ...(input.externalAssignmentTasks
                    ? { externalTasks: input.externalAssignmentTasks }
                    : {}),
                ownership: input.sessionSystem.coordinatorOwnership,
                resolveAssignmentProject: input.resolveAssignmentProject,
                // The same live view the hosted facade reads, so both see one mode.
                localPermissionMode: async () => readLocalPermissionMode(input.product.preparation.configBuilder.config().permissionMode),
            }, input.product.permission.decisions, input.bunnyPermissionMode, {
                memory: bunnyMemoryRoot(input.options.dataDir),
                spaces: path.join(resolveBunnyHomeDir(input.options.dataDir), 'spaces'),
                runtime: [
                    path.join(resolveBunnyHomeDir(input.options.dataDir), BUNNY_DATABASE_DIR),
                    path.join(resolveBunnyHomeDir(input.options.dataDir), BUNNY_TRASH_DIR),
                ],
            })),
        },
    };
}
//# sourceMappingURL=turn-coordinator-capabilities.js.map