import { and, eq, isNull } from 'drizzle-orm';
import { bunnySpaces, bunnySpaceSessions } from '../../../infra/db/schema/bunny-store.js';
function isActiveSpace(db, spaceId) {
    return Boolean(db
        .select({ id: bunnySpaces.id })
        .from(bunnySpaces)
        .where(and(eq(bunnySpaces.id, spaceId), isNull(bunnySpaces.deletedAtMs)))
        .get());
}
/** The search index's Session -> active space links, read from the Bunny store's space links. */
export function createBunnyStoreSearchSpaceLinks(db) {
    return {
        sessionSpace: (sessionId) => {
            const spaceId = db
                .select({ spaceId: bunnySpaceSessions.spaceId })
                .from(bunnySpaceSessions)
                .where(eq(bunnySpaceSessions.sessionId, sessionId))
                .get()?.spaceId;
            return spaceId && isActiveSpace(db, spaceId) ? spaceId : undefined;
        },
        spaceSessions: (spaceId) => !isActiveSpace(db, spaceId)
            ? []
            : db
                .select({ sessionId: bunnySpaceSessions.sessionId })
                .from(bunnySpaceSessions)
                .where(eq(bunnySpaceSessions.spaceId, spaceId))
                .all()
                .map((row) => row.sessionId),
    };
}
//# sourceMappingURL=space-links.js.map