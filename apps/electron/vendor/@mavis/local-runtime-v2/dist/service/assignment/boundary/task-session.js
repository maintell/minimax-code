import { isRemoteAssignment, } from '../../session-system/index.js';
/**
 * Unified task-session lookup for coordinator orchestration: resolves a local SessionRecord from
 * SQLite when local, or the cached/live synthetic SessionRecord view when the task executes on an
 * SSH host. Never returns undefined for a remote SSH task just because no local session row exists.
 */
export async function resolveAssignmentTaskSession(stores, sessionId, knownAssignment) {
    const local = await stores.sessions.get(sessionId);
    if (local)
        return local;
    const assignment = knownAssignment ?? (await stores.tasks.get(sessionId));
    if (!isRemoteAssignment(assignment))
        return undefined;
    return stores.remote?.facts.getSessionView(sessionId, assignment);
}
//# sourceMappingURL=task-session.js.map