import { sql } from 'drizzle-orm';
import { messageRows, sessionAssets } from '../../../../../infra/db/schema/messages.js';
/** @internal Exported for query-plan verification tests. */
export function windowCandidateDiffMessageIdsQuery(sessionId, window) {
    const upperBound = window.endRowId === undefined ? sql `` : sql ` AND m.id < ${window.endRowId}`;
    return sql `SELECT m.msg_id AS messageId
    FROM ${messageRows} AS m INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE m.session_id = ${sessionId}
      AND m.id >= ${window.startRowId}${upperBound}
      AND coalesce(+m.role, '') != 'user'`;
}
/** @internal Exported for query-plan verification tests. */
export function windowAssetsQuery(sessionId, window) {
    const upperBound = window.endRowId === undefined ? sql `` : sql ` AND +m.id < ${window.endRowId}`;
    return sql `SELECT
      a.id AS assetRowId,
      m.id AS messageRowId,
      a.msg_id AS messageId,
      a.message_created_at_ms AS messageCreatedAtMs,
      a.asset_index AS assetIndex,
      a.asset_key AS assetKey,
      a.source_tag AS sourceTag,
      a.path AS path,
      a.name AS name,
      a.asset_type AS assetType,
      a.data_json AS dataJson
    FROM ${sessionAssets} AS a INDEXED BY idx_local_runtime_session_assets_session_message
    INNER JOIN ${messageRows} AS m INDEXED BY local_runtime_message_rows_session_message
      ON m.session_id = a.session_id AND m.msg_id = a.msg_id
    WHERE a.session_id = ${sessionId}
      AND +m.id >= ${window.startRowId}${upperBound}
      AND json_valid(m.data_json)
      AND json_type(m.data_json) = 'object'`;
}
/** @internal Exported for query-plan verification tests. */
export function windowDiffRowIdsQuery(sessionId, messageIds, window) {
    const upperBound = window.endRowId === undefined ? sql `` : sql ` AND +m.id < ${window.endRowId}`;
    const idParams = sql.join(messageIds.map((id) => sql `${id}`), sql `, `);
    return sql `SELECT m.id AS id, m.msg_id AS messageId
    FROM ${messageRows} AS m INDEXED BY local_runtime_message_rows_session_message
    WHERE m.session_id = ${sessionId}
      AND m.msg_id IN (${idParams})
      AND +m.id >= ${window.startRowId}${upperBound}
      AND json_valid(m.data_json)
      AND json_type(m.data_json) = 'object'`;
}
//# sourceMappingURL=window-queries.js.map