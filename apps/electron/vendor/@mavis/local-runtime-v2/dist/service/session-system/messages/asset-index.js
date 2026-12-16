import { desc, eq } from 'drizzle-orm';
import { messageRows, sessionAssetIndexState } from '../../../infra/db/schema/messages.js';
import { isSessionAssetIndexCurrent, SESSION_ASSET_INDEX_VERSION } from '../files/index-policy.js';
import { replaceMessageAssets as replaceMessageAssetsInRepository } from '../files/repo/assets.js';
/** Message-owned transaction helper backed by the target Files asset DAO/schema. */
export function replaceMessageAssets(db, sessionId, message, nowMs) {
    replaceMessageAssetsInRepository(db, sessionId, message, nowMs);
}
/**
 * True when incremental message writes can safely advance the asset index watermark without
 * masking pre-existing unindexed v1 rows.
 */
export function canAdvanceSessionAssetIndex(db, sessionId) {
    const previousLatestRowId = db
        .select({ id: messageRows.id })
        .from(messageRows)
        .where(eq(messageRows.sessionId, sessionId))
        .orderBy(desc(messageRows.id))
        .limit(1)
        .get()?.id ?? 0;
    if (previousLatestRowId === 0)
        return true;
    const state = db
        .select()
        .from(sessionAssetIndexState)
        .where(eq(sessionAssetIndexState.sessionId, sessionId))
        .get();
    return isSessionAssetIndexCurrent(state, previousLatestRowId);
}
export function markSessionAssetIndexCurrent(db, sessionId, nowMs) {
    const latestRowId = db
        .select({ id: messageRows.id })
        .from(messageRows)
        .where(eq(messageRows.sessionId, sessionId))
        .orderBy(desc(messageRows.id))
        .limit(1)
        .get()?.id ?? 0;
    const state = {
        sessionId,
        indexVersion: SESSION_ASSET_INDEX_VERSION,
        indexedThroughMessageRowId: latestRowId,
        indexedAtMs: nowMs,
        status: 'ready',
        errorJson: null,
    };
    db.insert(sessionAssetIndexState)
        .values(state)
        .onConflictDoUpdate({ target: sessionAssetIndexState.sessionId, set: state })
        .run();
}
//# sourceMappingURL=asset-index.js.map