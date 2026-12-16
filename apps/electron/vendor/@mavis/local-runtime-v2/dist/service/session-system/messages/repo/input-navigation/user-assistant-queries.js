import { sql } from 'drizzle-orm';
import { messageRows } from '../../../../../infra/db/schema/messages.js';
/**
 * Explicit INDEXED BY queries pinned for deterministic query plans regardless of whether
 * `sqlite_stat1` (ANALYZE) is populated.
 * @internal Exported for query-plan verification tests.
 */
export function userCandidateRoleQuery(sessionId, rolePredicate) {
    return sql `SELECT
      u.id AS id,
      u.msg_id AS messageId,
      u.role AS role,
      u.source AS source,
      u.created_at_ms AS createdAtMs,
      CASE WHEN json_valid(u.data_json) THEN
        CASE WHEN json_type(u.data_json) = 'object' THEN json_object(
          'role', json_extract(u.data_json, '$.role'),
          'source', json_extract(u.data_json, '$.source'),
          'kind', json_extract(u.data_json, '$.kind'),
          'displayKind', json_extract(u.data_json, '$.displayKind'),
          'msg_content', json_extract(u.data_json, '$.msg_content'),
          'msgContent', json_extract(u.data_json, '$.msgContent')
        ) END END AS dataJson
    FROM ${messageRows} AS u INDEXED BY idx_local_runtime_message_rows_session_role_id
    WHERE u.session_id = ${sessionId} AND ${rolePredicate}
    ORDER BY u.id ASC`;
}
/** @internal Exported for query-plan verification tests. */
export function latestAssistantHeadQuery(sessionId, startRowId, endRowId) {
    const upperBound = endRowId === undefined ? sql `` : sql ` AND a.id < ${endRowId}`;
    return sql `SELECT
      a.msg_id AS messageId,
      a.created_at_ms AS createdAtMs,
      json_extract(a.data_json, '$.msg_content', '$.msgContent') AS contentJson
    FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE a.session_id = ${sessionId}
      AND a.id > ${startRowId}${upperBound}
      AND coalesce(+a.role, '') IN ('assistant', '')
      AND json_valid(a.data_json)
      AND json_type(a.data_json) = 'object'
      AND coalesce(nullif(a.role, ''), json_extract(a.data_json, '$.role')) = 'assistant'
      AND json_extract(a.data_json, '$.kind') IS NULL
      AND json_extract(a.data_json, '$.displayKind') IS NULL
    ORDER BY a.id DESC
    LIMIT 1`;
}
//# sourceMappingURL=user-assistant-queries.js.map