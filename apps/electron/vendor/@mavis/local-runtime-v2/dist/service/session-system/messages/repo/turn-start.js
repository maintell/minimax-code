import { inArray, sql } from 'drizzle-orm';
import { messageRows } from '../../../../infra/db/schema/messages.js';
import { isInvalidForkAssistantDisplayRow, isSettledCompactionDisplayRow, isSpecialDisplayMessageRow, isUserMessageId, } from '../../shared/user-message-id.js';
function parseOptionalSourceContext(raw) {
    if (!raw)
        return undefined;
    try {
        return JSON.parse(raw);
    }
    catch {
        return undefined;
    }
}
function resolveProjectedTurnId(row) {
    return row.turn_id || row.json_turn_id || row.meta_turn_id || undefined;
}
function applyFailureActionFields(record, row) {
    if (row.finish_reason)
        record.finish_reason = row.finish_reason;
    if (row.finish_reason_camel)
        record.finishReason = row.finish_reason_camel;
    if (row.has_preparation_error)
        record.preparation_error = {};
}
function toActionDisplayRecord(row) {
    const record = { msg_id: row.msg_id };
    const turnId = resolveProjectedTurnId(row);
    const sourceContext = parseOptionalSourceContext(row.source_context_json);
    if (row.role)
        record.role = row.role;
    if (turnId)
        record.turnId = turnId;
    if (row.kind)
        record.kind = row.kind;
    if (row.display_kind)
        record.displayKind = row.display_kind;
    if (row.has_delivered_as)
        record.delivered_as = true;
    if (row.source)
        record.source = row.source;
    applyFailureActionFields(record, row);
    if (row.msg_head)
        record.msg_content = row.msg_head;
    if (sourceContext)
        record.sourceContext = sourceContext;
    return record;
}
export function readFromTurnStart(db, sessionId, fromId, throughId) {
    if (fromId === undefined)
        return lightweightRowsFrom(db, sessionId).map(toActionDisplayRecord);
    const pageEnd = throughId !== undefined && throughId >= fromId ? throughId : undefined;
    const firstTurnRowId = db.get(turnStartRowIdQuery(sessionId, fromId, pageEnd))?.id;
    const startId = firstTurnRowId == null ? fromId : Math.min(fromId, firstTurnRowId);
    const rawRows = lightweightRowsFrom(db, sessionId, startId);
    const decoded = rawRows.map(toActionDisplayRecord);
    const priorAssistantId = needsEarlierCompactionAnchor(decoded)
        ? db.get(earlierSettledAssistantIdQuery(sessionId, startId))
            ?.id
        : undefined;
    const neededTurns = pageEnd === undefined ? [] : laterUserTurnsWithoutAssistantLight(rawRows, decoded, pageEnd);
    const turnAssistantIds = neededTurns.length === 0
        ? []
        : db
            .all(earlierTurnAssistantIdsQuery(sessionId, neededTurns, startId))
            .flatMap((row) => (row.id == null ? [] : [row.id]));
    const earlierIds = [
        ...new Set([...(priorAssistantId == null ? [] : [priorAssistantId]), ...turnAssistantIds]),
    ];
    if (earlierIds.length === 0)
        return decoded;
    const earlier = lightweightRowsByIds(db, sessionId, earlierIds).map(toActionDisplayRecord);
    return [...earlier, ...decoded];
}
function lightweightRowsFrom(db, sessionId, startId) {
    const startClause = startId === undefined ? sql `` : sql ` AND id >= ${startId}`;
    return db.all(sql `
    SELECT
      id,
      msg_id,
      role,
      turn_id,
      json_extract(data_json, '$.turnId') AS json_turn_id,
      json_extract(data_json, '$.meta.turnId') AS meta_turn_id,
      json_extract(data_json, '$.kind') AS kind,
      json_extract(data_json, '$.displayKind') AS display_kind,
      CASE WHEN json_type(data_json, '$.delivered_as') IS NOT NULL AND json_type(data_json, '$.delivered_as') <> 'null' THEN 1 ELSE 0 END AS has_delivered_as,
      source,
      json_extract(data_json, '$.finish_reason') AS finish_reason,
      json_extract(data_json, '$.finishReason') AS finish_reason_camel,
      CASE WHEN json_type(data_json, '$.preparation_error') = 'object' THEN 1 ELSE 0 END AS has_preparation_error,
      CASE
        WHEN role = 'user' AND instr(
          COALESCE(json_extract(data_json, '$.msg_content'), json_extract(data_json, '$.msgContent'), ''),
          '<questionnaire-response'
        ) > 0 THEN COALESCE(json_extract(data_json, '$.msg_content'), json_extract(data_json, '$.msgContent'))
        ELSE NULL
      END AS msg_head,
      CASE WHEN role = 'user' THEN source_context_json ELSE NULL END AS source_context_json
    FROM ${messageRows}
    WHERE session_id = ${sessionId}${startClause}
    ORDER BY id ASC
  `);
}
function lightweightRowsByIds(db, sessionId, ids) {
    return db.all(sql `
    SELECT
      id,
      msg_id,
      role,
      turn_id,
      json_extract(data_json, '$.turnId') AS json_turn_id,
      json_extract(data_json, '$.meta.turnId') AS meta_turn_id,
      json_extract(data_json, '$.kind') AS kind,
      json_extract(data_json, '$.displayKind') AS display_kind,
      CASE WHEN json_type(data_json, '$.delivered_as') IS NOT NULL AND json_type(data_json, '$.delivered_as') <> 'null' THEN 1 ELSE 0 END AS has_delivered_as,
      source,
      json_extract(data_json, '$.finish_reason') AS finish_reason,
      json_extract(data_json, '$.finishReason') AS finish_reason_camel,
      CASE WHEN json_type(data_json, '$.preparation_error') = 'object' THEN 1 ELSE 0 END AS has_preparation_error,
      NULL AS msg_head,
      NULL AS source_context_json
    FROM ${messageRows}
    WHERE session_id = ${sessionId} AND ${inArray(messageRows.id, [...ids])}
    ORDER BY id ASC
  `);
}
function laterUserTurnsWithoutAssistantLight(rawRows, decoded, pageEnd) {
    const turnsWithAssistant = new Set();
    const needed = new Set();
    for (let index = 0; index < decoded.length; index += 1) {
        const raw = rawRows[index];
        const message = decoded[index];
        if (!raw || !message || isSpecialMessage(message))
            continue;
        const turnId = turnIdOf(message);
        if (!turnId)
            continue;
        if (message.role === 'assistant') {
            turnsWithAssistant.add(turnId);
            continue;
        }
        if (raw.id > pageEnd && isCommittedUser(message) && !turnsWithAssistant.has(turnId)) {
            needed.add(turnId);
        }
    }
    return [...needed];
}
function isCommittedUser(message) {
    return message.role === 'user' && isUserMessageId(message.msg_id);
}
function isSpecialMessage(message) {
    return isSpecialDisplayMessageRow(message);
}
function turnIdOf(message) {
    const turnId = message.turnId ?? message.meta?.turnId;
    return typeof turnId === 'string' && turnId.length > 0 ? turnId : undefined;
}
/**
 * The first row of the Turns of rows `fromId`..`throughId` (open-ended without `throughId`).
 * @internal Exported only for focused tests.
 */
export function turnStartRowIdQuery(sessionId, fromId, throughId) {
    const pageEnd = throughId === undefined ? sql `` : sql ` AND t.id <= ${throughId}`;
    return sql `SELECT min(a.id) AS id
    FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
    WHERE a.session_id = ${sessionId} AND a.turn_id IN (
      SELECT t.turn_id FROM ${messageRows} AS t INDEXED BY idx_local_runtime_message_rows_session_id
      WHERE t.session_id = ${sessionId} AND t.id >= ${fromId}${pageEnd}
        AND t.turn_id IS NOT NULL AND t.turn_id <> '')`;
}
/**
 * One non-special Assistant row before `startId` for each Turn in `turnIds`, or null when none.
 * @internal Exported only for focused tests.
 */
export function earlierTurnAssistantIdsQuery(sessionId, turnIds, startId) {
    return sql `SELECT (
      SELECT a.id
      FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_turn_source
      WHERE a.session_id = ${sessionId}
        AND a.turn_id = t.value
        AND a.role = 'assistant'
        AND a.id < ${startId}
        AND NOT (coalesce(json_type(a.data_json, '$.kind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.kind'), '')) > 0)
        AND NOT (coalesce(json_type(a.data_json, '$.displayKind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.displayKind'), '')) > 0)
        AND json_type(a.data_json, '$.delivered_as') IS NULL
      ORDER BY a.id ASC
      LIMIT 1
    ) AS id
    FROM json_each(${JSON.stringify(turnIds)}) AS t`;
}
function needsEarlierCompactionAnchor(decoded) {
    for (const message of decoded) {
        if (isSettledCompactionDisplayRow(message)) {
            return true;
        }
        if (!isSpecialMessage(message) &&
            message.role === 'assistant' &&
            !isInvalidForkAssistantDisplayRow(message)) {
            return false;
        }
    }
    return false;
}
function earlierSettledAssistantIdQuery(sessionId, startId) {
    return sql `SELECT a.id AS id
    FROM ${messageRows} AS a INDEXED BY idx_local_runtime_message_rows_session_id
    WHERE a.session_id = ${sessionId}
      AND a.role = 'assistant'
      AND a.id < ${startId}
      AND (a.source IS NULL OR a.source NOT IN ('optimistic', 'error', 'turn-preparation'))
      AND coalesce(json_extract(a.data_json, '$.finish_reason'), '') <> 'error'
      AND coalesce(json_extract(a.data_json, '$.finishReason'), '') <> 'error'
      AND json_type(a.data_json, '$.preparation_error') IS NULL
      AND NOT (coalesce(json_type(a.data_json, '$.kind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.kind'), '')) > 0)
      AND NOT (coalesce(json_type(a.data_json, '$.displayKind'), '') = 'text' AND length(coalesce(json_extract(a.data_json, '$.displayKind'), '')) > 0)
      AND json_type(a.data_json, '$.delivered_as') IS NULL
    ORDER BY a.id DESC
    LIMIT 1`;
}
//# sourceMappingURL=turn-start.js.map