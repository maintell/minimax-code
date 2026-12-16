import { declaredArtifactRole, resolveArtifactRole, sameArtifactPath, } from '@mavis/shared/asset-markup';
/**
 * The role context of a task its coordinator assigned; the one rule for file lists and counts.
 *
 * A closure whose deliverables the coordinator named, or a task that declared a role in any
 * round, follows the roles. A task that declared none and whose closure named nothing is older
 * than roles, or its model never wrote one: whatever the coordinator attached for the user,
 * short of what it called evidence, is its delivery (C1), even when the closure recorded an
 * empty list. Only that case reads the coordinator's conversation.
 */
export async function artifactRoleContextFor(closure, taskAssets, coordinatorAssets) {
    const named = closure?.deliverablesNamed === true;
    const declaredAny = taskAssets.some((asset) => asset.role !== undefined);
    if (closure?.deliverables && (named || declaredAny || closure.deliverables.length > 0))
        return {
            completion: {
                deliverables: closure.deliverables,
                ...(named ? { namedByBunny: true } : {}),
            },
            attachedByBunny: [],
        };
    if (declaredAny || taskAssets.length === 0)
        return { attachedByBunny: [] };
    const attached = await coordinatorAssets();
    return {
        attachedByBunny: attached
            .filter((asset) => asset.role !== 'evidence')
            .map((asset) => asset.path),
    };
}
/**
 * The role of one artifact of a session whose role context is known.
 *
 * @internal Exported only for focused tests.
 */
export function artifactRoleIn(context, artifact) {
    return artifactRoleOf(context, {
        path: artifact.path,
        role: declaredArtifactRole(artifact.dataJson) ?? context.taskDeclarations?.get(artifact.path),
    });
}
/** The role of one delivered artifact, given what it declared, in a known role context. */
export function artifactRoleOf(context, asset) {
    return resolveArtifactRole({
        path: asset.path,
        ...(asset.role ? { declared: asset.role } : {}),
        ...(context.coordinator ? { inCoordinator: true } : {}),
        ...(context.completion ? { completion: context.completion } : {}),
        attachedByBunny: context.attachedByBunny.some((path) => sameArtifactPath(path, asset.path)),
    });
}
/**
 * Resolves artifact roles for file lists. Bound late: the reader needs the assignment store,
 * which is built after the session system. Unbound, nothing carries a role.
 */
export class ArtifactRoles {
    reader;
    bind(reader) {
        this.reader = reader;
    }
    /** One resolver per listing, so a page reads each session's context once. */
    resolver() {
        const reader = this.reader;
        const contexts = new Map();
        return async (sessionId, artifact) => {
            if (!reader)
                return undefined;
            let context = contexts.get(sessionId);
            if (!context) {
                // A role is decoration: a context that cannot be read leaves the file without one.
                context = safeContext(reader, sessionId);
                contexts.set(sessionId, context);
            }
            const known = await context;
            return known ? artifactRoleIn(known, artifact) : undefined;
        };
    }
}
async function safeContext(reader, sessionId) {
    try {
        return await reader.context(sessionId);
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=artifact-roles.js.map