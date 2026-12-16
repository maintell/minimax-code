import { and, eq, max } from 'drizzle-orm';
import { bunnyReadStates } from '../../../infra/db/schema/bunny-store.js';
import { invalid, requiredId, requiredState } from './read-state-values.js';
/**
 * The per-reply read state behind the "N unread" bar of Bunny's main conversation, one row per
 * (account, conversation). Every desktop build and window on this data directory shares it.
 * A save names the revision it was based on; when another writer got there first nothing is
 * written and the current row comes back so the caller can merge and save again.
 */
export function createBunnyReadStates(options) {
    const { db } = options;
    const read = (userId, sessionId) => db
        .select()
        .from(bunnyReadStates)
        .where(and(eq(bunnyReadStates.userId, userId), eq(bunnyReadStates.sessionId, sessionId)))
        .get();
    return {
        get(userId, sessionId) {
            const session = requiredId(sessionId, 'session_id');
            const state = read(requiredId(userId, 'user_id'), session);
            const newest = db
                .select({ value: max(bunnyReadStates.observedThroughMs) })
                .from(bunnyReadStates)
                .where(eq(bunnyReadStates.sessionId, session))
                .get();
            return { ...(state ? { state } : {}), sessionObservedThroughMs: newest?.value ?? 0 };
        },
        save(input) {
            const userId = requiredId(input.userId, 'user_id');
            const sessionId = requiredId(input.sessionId, 'session_id');
            const stateJson = requiredState(input.stateJson);
            const baseRevision = input.baseRevision;
            if (!Number.isSafeInteger(baseRevision) || baseRevision < 0)
                throw invalid('base_revision must be a non-negative integer');
            const observedThroughMs = input.observedThroughMs ?? 0;
            if (!Number.isSafeInteger(observedThroughMs) || observedThroughMs < 0)
                throw invalid('observed_through_ms must be a non-negative integer');
            return db.transaction((tx) => {
                const current = tx
                    .select()
                    .from(bunnyReadStates)
                    .where(and(eq(bunnyReadStates.userId, userId), eq(bunnyReadStates.sessionId, sessionId)))
                    .get();
                // With no row yet (first save, or Bunny initialization cleared it) the save always lands.
                if (current && current.revision !== baseRevision)
                    return { conflict: true, state: current };
                const state = {
                    userId,
                    sessionId,
                    stateJson,
                    revision: (current?.revision ?? 0) + 1,
                    updatedAtMs: options.nowMs(),
                    observedThroughMs,
                };
                tx.insert(bunnyReadStates)
                    .values(state)
                    .onConflictDoUpdate({
                    target: [bunnyReadStates.userId, bunnyReadStates.sessionId],
                    set: {
                        stateJson: state.stateJson,
                        revision: state.revision,
                        updatedAtMs: state.updatedAtMs,
                        observedThroughMs: state.observedThroughMs,
                    },
                })
                    .run();
                return { conflict: false, state };
            });
        },
    };
}
//# sourceMappingURL=read-state.js.map