import { and, asc, desc, eq, gt, isNull, lt } from 'drizzle-orm';
import { bunnySettings, bunnySpaceLedger, bunnySpaces, bunnySpaceSessions, } from '../../../../../infra/db/schema/bunny-store.js';
import { SPACE_LEDGER_COORDINATOR_ACTOR, } from '../../../../coordinator-text/index.js';
import { ArtifactCatalogError } from '../errors.js';
export { SPACE_LEDGER_COORDINATOR_ACTOR };
export const BUNNY_SPACE_LEDGER_ACTIONS = [
    'space.created',
    'space.updated',
    'space.deleted',
    'space.merged',
    'space.split',
    'task.dispatched',
    'task.taken_over',
    'task.completed',
    'task.cancelled',
    'task.failed',
    'task.moved_in',
    'task.moved_out',
    'session.linked',
    'session.unlinked',
    'session.delivered',
    'artifact.imported',
    'context.user_edited',
];
const ACTIONS_NOT_TRIGGERING_REFRESH = new Set([
    'space.deleted',
    'context.user_edited',
]);
export function shouldTriggerSpaceBriefRefresh(action, spaceDeleted) {
    if (spaceDeleted)
        return false;
    return !ACTIONS_NOT_TRIGGERING_REFRESH.has(action);
}
function toEntry(row) {
    return {
        seq: row.seq,
        spaceId: row.spaceId,
        action: row.action,
        actor: row.actor,
        payload: row.payload ?? {},
        ...(row.dedupeKey ? { dedupeKey: row.dedupeKey } : {}),
        createdAtMs: row.createdAtMs,
    };
}
export function appendSpaceLedger(db, input) {
    const createdAtMs = input.createdAtMs ?? Date.now();
    const dedupeKey = input.dedupeKey?.trim() || null;
    const payload = { ...(input.payload ?? {}) };
    const inserted = db
        .insert(bunnySpaceLedger)
        .values({
        spaceId: input.spaceId,
        action: input.action,
        actor: input.actor,
        payload,
        dedupeKey,
        createdAtMs,
    })
        .onConflictDoNothing()
        .returning()
        .get();
    if (inserted)
        return { entry: toEntry(inserted), inserted: true };
    if (dedupeKey) {
        const existing = db
            .select()
            .from(bunnySpaceLedger)
            .where(eq(bunnySpaceLedger.dedupeKey, dedupeKey))
            .get();
        if (existing)
            return { entry: toEntry(existing), inserted: false };
    }
    throw new Error(`Failed to append space ledger entry for ${input.spaceId}`);
}
const DEFAULT_LEDGER_LIMIT = 20;
const MAX_LEDGER_LIMIT = 100;
function encodeLedgerCursor(spaceId, seq) {
    return Buffer.from(JSON.stringify({ spaceId, seq })).toString('base64url');
}
function isLedgerCursorPayload(parsed, spaceId) {
    if (!parsed || typeof parsed !== 'object')
        return false;
    const candidate = parsed;
    return (candidate.spaceId === spaceId &&
        typeof candidate.seq === 'number' &&
        Number.isSafeInteger(candidate.seq) &&
        candidate.seq > 0);
}
function decodeLedgerCursor(cursor, spaceId) {
    if (!cursor)
        return undefined;
    try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (isLedgerCursorPayload(parsed, spaceId))
            return parsed.seq;
    }
    catch {
        /* invalid cursor handled below */
    }
    throw new ArtifactCatalogError('Invalid space ledger cursor', 400);
}
export function listSpaceLedgerPage(bunnyDb, input) {
    const rawLimit = input.limit ?? DEFAULT_LEDGER_LIMIT;
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_LEDGER_LIMIT) {
        throw new ArtifactCatalogError(`Invalid ledger limit: must be 1..${MAX_LEDGER_LIMIT}`, 400);
    }
    const beforeSeq = decodeLedgerCursor(input.cursor, input.spaceId);
    const rows = bunnyDb
        .select()
        .from(bunnySpaceLedger)
        .where(and(eq(bunnySpaceLedger.spaceId, input.spaceId), beforeSeq !== undefined ? lt(bunnySpaceLedger.seq, beforeSeq) : undefined))
        .orderBy(desc(bunnySpaceLedger.seq))
        .limit(rawLimit + 1)
        .all();
    const hasMore = rows.length > rawLimit;
    const entries = rows.slice(0, rawLimit).map(toEntry);
    const last = entries.at(-1);
    return {
        entries,
        hasMore,
        ...(hasMore && last ? { nextCursor: encodeLedgerCursor(input.spaceId, last.seq) } : {}),
    };
}
export function recentSpaceLedger(bunnyDb, spaceId, limit = 10) {
    return bunnyDb
        .select()
        .from(bunnySpaceLedger)
        .where(eq(bunnySpaceLedger.spaceId, spaceId))
        .orderBy(desc(bunnySpaceLedger.seq))
        .limit(limit)
        .all()
        .map(toEntry);
}
export function spaceLedgerAfterSeq(bunnyDb, spaceId, afterSeq) {
    return bunnyDb
        .select()
        .from(bunnySpaceLedger)
        .where(and(eq(bunnySpaceLedger.spaceId, spaceId), gt(bunnySpaceLedger.seq, afterSeq)))
        .orderBy(asc(bunnySpaceLedger.seq))
        .all()
        .map(toEntry);
}
function classifyTaskHistoryEvent(event) {
    if (event.type === 'task.opened') {
        return { action: 'task.dispatched', actor: SPACE_LEDGER_COORDINATOR_ACTOR };
    }
    if (event.type === 'task.closed') {
        const actor = event.payload.by === 'user' ? 'user' : SPACE_LEDGER_COORDINATOR_ACTOR;
        const state = event.payload.state;
        if (state === 'taken_over')
            return { action: 'task.taken_over', actor };
        if (state === 'completed')
            return { action: 'task.completed', actor };
        if (state === 'cancelled')
            return { action: 'task.cancelled', actor };
        return undefined;
    }
    if (event.type === 'task.round_ended' && event.payload.state === 'failed') {
        return { action: 'task.failed', actor: 'system' };
    }
    return undefined;
}
function resolveActiveTaskSpaceId(tx, event) {
    const payloadSpaceId = typeof event.payload.spaceId === 'string' && event.payload.spaceId
        ? event.payload.spaceId
        : undefined;
    const spaceId = payloadSpaceId ??
        tx
            .select({ spaceId: bunnySpaceSessions.spaceId })
            .from(bunnySpaceSessions)
            .where(eq(bunnySpaceSessions.sessionId, event.sessionId))
            .get()?.spaceId;
    if (!spaceId)
        return undefined;
    const activeSpace = tx
        .select({ id: bunnySpaces.id })
        .from(bunnySpaces)
        .where(and(eq(bunnySpaces.id, spaceId), isNull(bunnySpaces.deletedAtMs)))
        .get();
    return activeSpace ? spaceId : undefined;
}
export function recordSpaceTaskHistoryEvents(tx, rootAgents, events) {
    const insertedEntries = [];
    for (const event of events) {
        if (!rootAgents.includes(event.assignerAgentName))
            continue;
        const classified = classifyTaskHistoryEvent(event);
        if (!classified)
            continue;
        const spaceId = resolveActiveTaskSpaceId(tx, event);
        if (!spaceId)
            continue;
        const appended = appendSpaceLedger(tx, {
            spaceId,
            action: classified.action,
            actor: classified.actor,
            payload: {
                sessionId: event.sessionId,
                taskId: event.taskId,
                ...event.payload,
            },
            dedupeKey: `${classified.action}:${event.taskId}:${event.seq}`,
            createdAtMs: event.createdAtMs,
        });
        if (appended.inserted)
            insertedEntries.push(appended.entry);
    }
    return insertedEntries;
}
function normalizeDirectoryPrefix(value) {
    const normalized = value.replace(/\\/gu, '/');
    if (normalized === '/' || /^[A-Za-z]:\/$/u.test(normalized))
        return normalized;
    return normalized.replace(/\/+$/u, '');
}
function shouldComparePathsIgnoreCase(oldTrimmed, explicit) {
    if (explicit !== undefined)
        return explicit;
    return process.platform === 'win32' || /^[A-Za-z]:\//u.test(oldTrimmed);
}
function formatRelocatedRemainder(newDir, remainder) {
    const useBackslash = newDir.includes('\\') && !newDir.includes('/');
    const cleanNew = newDir.replace(/[\\/]+$/u, '');
    if (!remainder)
        return cleanNew || newDir;
    const sep = useBackslash ? '\\' : '/';
    const formatted = useBackslash ? remainder.replace(/\//gu, '\\') : remainder;
    return `${cleanNew}${sep}${formatted}`;
}
/**
 * Cross-platform directory prefix replacement (macOS & Windows).
 * Matches strictly on a directory boundary so `/spaces/a` never matches `/spaces/ab`.
 */
const SPACE_BRIEF_DIGESTED_SEQS_KEY = 'space_brief_digested_seqs';
function isValidSeqCursor(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function parseBriefDigestedSeqMap(raw) {
    if (!raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        return Object.fromEntries(Object.entries(parsed).filter((entry) => Boolean(entry[0]) && isValidSeqCursor(entry[1])));
    }
    catch {
        return {};
    }
}
function saveBriefDigestedSeqMap(db, map) {
    const keys = Object.keys(map);
    if (keys.length === 0) {
        db.delete(bunnySettings).where(eq(bunnySettings.key, SPACE_BRIEF_DIGESTED_SEQS_KEY)).run();
        return;
    }
    const valueJson = JSON.stringify(map);
    db.insert(bunnySettings)
        .values({ key: SPACE_BRIEF_DIGESTED_SEQS_KEY, valueJson })
        .onConflictDoUpdate({ target: bunnySettings.key, set: { valueJson } })
        .run();
}
export function readSpaceBriefDigestedSeq(db, spaceId) {
    const row = db
        .select({ valueJson: bunnySettings.valueJson })
        .from(bunnySettings)
        .where(eq(bunnySettings.key, SPACE_BRIEF_DIGESTED_SEQS_KEY))
        .get();
    return parseBriefDigestedSeqMap(row?.valueJson)[spaceId];
}
export function writeSpaceBriefDigestedSeq(db, spaceId, seq) {
    const normalized = Math.max(0, Math.trunc(seq));
    const apply = (tx) => {
        const row = tx
            .select({ valueJson: bunnySettings.valueJson })
            .from(bunnySettings)
            .where(eq(bunnySettings.key, SPACE_BRIEF_DIGESTED_SEQS_KEY))
            .get();
        const map = parseBriefDigestedSeqMap(row?.valueJson);
        const prev = map[spaceId];
        if (prev !== undefined && prev >= normalized)
            return;
        map[spaceId] = normalized;
        saveBriefDigestedSeqMap(tx, map);
    };
    if ('transaction' in db && typeof db.transaction === 'function') {
        db.transaction((tx) => apply(tx));
    }
    else {
        apply(db);
    }
}
export function deleteSpaceBriefDigestedSeq(db, spaceId) {
    if (spaceId === undefined) {
        db.delete(bunnySettings).where(eq(bunnySettings.key, SPACE_BRIEF_DIGESTED_SEQS_KEY)).run();
        return;
    }
    const apply = (tx) => {
        const row = tx
            .select({ valueJson: bunnySettings.valueJson })
            .from(bunnySettings)
            .where(eq(bunnySettings.key, SPACE_BRIEF_DIGESTED_SEQS_KEY))
            .get();
        const map = parseBriefDigestedSeqMap(row?.valueJson);
        if (!(spaceId in map))
            return;
        delete map[spaceId];
        saveBriefDigestedSeqMap(tx, map);
    };
    if ('transaction' in db && typeof db.transaction === 'function') {
        db.transaction((tx) => apply(tx));
    }
    else {
        apply(db);
    }
}
export function relocatePathPrefix(targetPath, oldDir, newDir, options = {}) {
    if (!targetPath || !oldDir || !newDir)
        return targetPath;
    const oldTrimmed = normalizeDirectoryPrefix(oldDir);
    if (!oldTrimmed)
        return targetPath;
    const targetNorm = targetPath.replace(/\\/gu, '/');
    const ignoreCase = shouldComparePathsIgnoreCase(oldTrimmed, options.caseInsensitive);
    const cmpTarget = ignoreCase ? targetNorm.toLowerCase() : targetNorm;
    const cmpOld = ignoreCase ? oldTrimmed.toLowerCase() : oldTrimmed;
    if (cmpTarget === cmpOld)
        return formatRelocatedRemainder(newDir, '');
    const oldWithSlash = cmpOld.endsWith('/') ? cmpOld : `${cmpOld}/`;
    if (!cmpTarget.startsWith(oldWithSlash))
        return targetPath;
    return formatRelocatedRemainder(newDir, targetNorm.slice(oldWithSlash.length));
}
export function trackTemporaryIds(target, ids) {
    const added = [];
    for (const id of ids) {
        if (!target.has(id)) {
            target.add(id);
            added.push(id);
        }
    }
    return () => {
        for (const id of added)
            target.delete(id);
    };
}
//# sourceMappingURL=space-ledger.js.map