import {} from '../../session-system/index.js';
import { EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX } from '../executor/contract.js';
/**
 * Single source of truth for execution-side guardrails (execution reminder, nested-dispatch
 * refusal, permission mode): inspects both this host's own Bunny task table and the isolated
 * SSH executor table (assignment_executor_tasks) so new guardrails automatically cover both
 * local and SSH-dispatched tasks.
 */
export async function resolveManagedAssignmentTask(stores, sessionId) {
    const local = await stores.tasks.get(sessionId);
    if (local)
        return { kind: 'local', assignment: local };
    if (stores.externalTasks?.get) {
        const external = await stores.externalTasks.get(sessionId);
        if (external)
            return { kind: 'external', task: external };
    }
    return undefined;
}
/**
 * Walks parent sessions up to maxDepth looking for a managed task (local Bunny assignment or
 * SSH external assignment), so subagents inherit their owning task's guardrails identically on
 * local and SSH hosts.
 */
export async function findManagedAssignmentAncestor(stores, session, maxDepth = 8) {
    let current = session;
    for (let depth = 0; depth < maxDepth && current; depth += 1) {
        const match = await resolveManagedAssignmentTask(stores, current.sessionId);
        if (match)
            return { ...match, session: current };
        // A missing executor row must not silently grant the host's global mode to its descendants.
        if (current.purpose?.startsWith(EXTERNAL_ASSIGNMENT_PURPOSE_PREFIX))
            return { kind: 'missing-external' };
        if (!current.parentSessionId)
            return undefined;
        current = await stores.sessions.get(current.parentSessionId);
    }
    return undefined;
}
/** Async predicate: true when sessionId is either a local Bunny task or an SSH external task. */
export async function isManagedAssignmentSession(stores, sessionId) {
    const local = await stores.tasks.get(sessionId);
    if (local !== undefined)
        return true;
    if (stores.externalTasks?.has)
        return stores.externalTasks.has(sessionId);
    if (stores.externalTasks?.get)
        return (await stores.externalTasks.get(sessionId)) !== undefined;
    return false;
}
//# sourceMappingURL=managed-assignment-session.js.map