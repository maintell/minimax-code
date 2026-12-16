/** @internal */
export const BUNNY_SPACE_SESSION_PREFIX = 'bunny_space_';
const MAX_TRAJECTORY_ID_LENGTH = 128;
const VALID_TRAJECTORY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;
const EPOCH_SUFFIX_RE = /^(.+)_e([2-9]|[1-9]\d+)$/u;
export function isBunnySpaceSessionId(sessionId) {
    return (sessionId.startsWith(BUNNY_SPACE_SESSION_PREFIX) &&
        sessionId.length > BUNNY_SPACE_SESSION_PREFIX.length);
}
/**
 * Formats the logical Clio session_id / trajectory_id for a Bunny space epoch.
 *
 * Server validation enforces `^[A-Za-z0-9._-]{1,128}$` (no colons) and forbids
 * incrementing `input_version` on reopen; reopens after a 72h seal advance the
 * epoch suffix (`_e2`, `_e3`, ...).
 */
export function formatBunnySpaceSessionId(spaceId, epoch = 1) {
    const sanitized = spaceId.replace(/[^A-Za-z0-9._-]/gu, '_');
    if (sanitized.length === 0) {
        throw new Error('Bunny spaceId must not be empty');
    }
    const normalizedEpoch = Math.max(1, Math.floor(epoch));
    const suffix = normalizedEpoch === 1 ? '' : `_e${normalizedEpoch}`;
    const maxSpaceLen = MAX_TRAJECTORY_ID_LENGTH - BUNNY_SPACE_SESSION_PREFIX.length - suffix.length;
    const stem = sanitized.length > maxSpaceLen ? sanitized.slice(0, maxSpaceLen) : sanitized;
    const id = `${BUNNY_SPACE_SESSION_PREFIX}${stem}${suffix}`;
    if (!VALID_TRAJECTORY_ID_RE.test(id)) {
        throw new Error(`Invalid Bunny space session id: ${id}`);
    }
    return id;
}
export function parseBunnySpaceSessionId(sessionId) {
    if (!isBunnySpaceSessionId(sessionId))
        return undefined;
    const body = sessionId.slice(BUNNY_SPACE_SESSION_PREFIX.length);
    const epochMatch = EPOCH_SUFFIX_RE.exec(body);
    if (epochMatch?.[1] && epochMatch[2]) {
        return {
            spaceId: epochMatch[1],
            epoch: Number.parseInt(epochMatch[2], 10),
        };
    }
    return { spaceId: body, epoch: 1 };
}
/** @internal */
export function buildBunnySpaceSessionMetadata(input) {
    return {
        agentName: 'bunny',
        sessionKind: 'bunny_space',
        ...(input.sessionOrigin ? { sessionOrigin: input.sessionOrigin } : {}),
        ...(input.parentTrajectoryId ? { parentTrajectoryId: input.parentTrajectoryId } : {}),
        sessionPurpose: input.spaceId,
    };
}
function extractOriginFromRecord(payloadJson) {
    try {
        const payload = JSON.parse(payloadJson);
        const scopedId = payload.turn?.turn_id ?? payload.query_activity?.query_id;
        if (!scopedId)
            return undefined;
        const [origin, parentTrajectoryId] = scopedId.split(':');
        if ((origin === 'main' || origin === 'task_session') && parentTrajectoryId) {
            return { sessionOrigin: origin, parentTrajectoryId };
        }
    }
    catch {
        return undefined;
    }
    return undefined;
}
export function deriveBunnyBatchMetadata(sessionId, batch) {
    const parsed = parseBunnySpaceSessionId(sessionId);
    if (!parsed)
        return undefined;
    for (const record of batch) {
        const extracted = extractOriginFromRecord(record.payloadJson);
        if (extracted) {
            return buildBunnySpaceSessionMetadata({ spaceId: parsed.spaceId, ...extracted });
        }
    }
    return buildBunnySpaceSessionMetadata({ spaceId: parsed.spaceId });
}
//# sourceMappingURL=space-id.js.map