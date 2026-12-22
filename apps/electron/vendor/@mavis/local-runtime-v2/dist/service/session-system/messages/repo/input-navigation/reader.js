import { sql } from 'drizzle-orm';
import { latestAssistantHeadQuery, userCandidateRoleQuery, } from './user-assistant-queries.js';
import { windowAssetsQuery, windowCandidateDiffMessageIdsQuery, windowDiffRowIdsQuery, } from './window-queries.js';
const DIFF_LOOKUP_CHUNK_SIZE = 200;
export function readInputNavigationUserCandidateRows(db, sessionId) {
    // Separate equality probes on (session_id, role, id) guarantee SQLite never falls back to
    // scanning assistant table leaf pages when sqlite_stat1 is absent.
    const typedUsers = db.all(userCandidateRoleQuery(sessionId, sql `u.role = 'user'`));
    const emptyRoleRows = db.all(userCandidateRoleQuery(sessionId, sql `u.role = ''`));
    const nullRoleRows = db.all(userCandidateRoleQuery(sessionId, sql `u.role IS NULL`));
    if (emptyRoleRows.length === 0 && nullRoleRows.length === 0) {
        return typedUsers;
    }
    return [...typedUsers, ...emptyRoleRows, ...nullRoleRows].sort((left, right) => left.id - right.id);
}
export function readInputNavigationLatestAssistantHead(db, sessionId, startRowId, endRowId) {
    return db.get(latestAssistantHeadQuery(sessionId, startRowId, endRowId));
}
export function readInputNavigationWindowAssets(db, sessionId, window) {
    return db
        .all(windowAssetsQuery(sessionId, window))
        .sort((left, right) => left.messageRowId - right.messageRowId ||
        left.assetIndex - right.assetIndex ||
        left.assetRowId - right.assetRowId);
}
export function readInputNavigationWindowCandidateDiffMessageIds(db, sessionId, window) {
    return db
        .all(windowCandidateDiffMessageIdsQuery(sessionId, window))
        .map((row) => row.messageId);
}
export function readInputNavigationWindowDiffRowIds(db, sessionId, messageIds, window) {
    if (messageIds.length === 0)
        return new Map();
    const rowIdByMessageId = new Map();
    for (let index = 0; index < messageIds.length; index += DIFF_LOOKUP_CHUNK_SIZE) {
        const chunk = messageIds.slice(index, index + DIFF_LOOKUP_CHUNK_SIZE);
        const rows = db.all(windowDiffRowIdsQuery(sessionId, chunk, window));
        for (const row of rows) {
            rowIdByMessageId.set(row.messageId, row.id);
        }
    }
    return rowIdByMessageId;
}
//# sourceMappingURL=reader.js.map