import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { assignmentPeerMeta } from '../../../infra/db/schema/bunny-store.js';
const EXECUTOR_ID_META_KEY = 'executor_id';
const COORDINATOR_ID_META_KEY = 'coordinator_id';
/**
 * Reads a persisted UUID from `assignment_peer_meta`, generating and atomically inserting one on
 * first use. Unlike app-server daemon `instanceId`, this identity survives process restarts.
 */
function ensurePeerMetaId(db, key, generateId = randomUUID) {
    const existing = readPeerMeta(db, key);
    if (existing)
        return existing;
    const candidate = generateId();
    db.insert(assignmentPeerMeta)
        .values({ key, value: candidate })
        .onConflictDoNothing({ target: assignmentPeerMeta.key })
        .run();
    return readPeerMeta(db, key) ?? candidate;
}
export function ensureExecutorId(db, generateId) {
    return ensurePeerMetaId(db, EXECUTOR_ID_META_KEY, generateId);
}
export function ensureCoordinatorId(db, generateId) {
    return ensurePeerMetaId(db, COORDINATOR_ID_META_KEY, generateId);
}
export function readPeerMeta(db, key) {
    const row = db
        .select({ value: assignmentPeerMeta.value })
        .from(assignmentPeerMeta)
        .where(eq(assignmentPeerMeta.key, key))
        .get();
    return row?.value;
}
export function writePeerMeta(db, key, value) {
    db.insert(assignmentPeerMeta)
        .values({ key, value })
        .onConflictDoUpdate({
        target: assignmentPeerMeta.key,
        set: { value },
    })
        .run();
}
export function deletePeerMeta(db, key) {
    db.delete(assignmentPeerMeta).where(eq(assignmentPeerMeta.key, key)).run();
}
//# sourceMappingURL=identity.js.map