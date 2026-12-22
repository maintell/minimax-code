import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';
import { assignmentExecutorOutbox } from '../../../infra/db/schema/bunny-store.js';
import { readPeerMeta, writePeerMeta } from './identity.js';
const DEFAULT_OUTBOX_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_OUTBOX_MAX_ROWS_PER_COORDINATOR = 10_000;
const DEFAULT_OUTBOX_PULL_LIMIT = 100;
const TRIMMED_SEQ_PREFIX = 'outbox_trimmed_seq:';
/**
 * Reliable per-coordinator outbox backed by `assignment_executor_outbox`.
 * Unacknowledged entries are bounded by age (30 days) and row count (10 000 per coordinator);
 * when old unacked entries are trimmed, `pull` reports `gap = true` so the coordinator
 * reconciles via `GetAssignmentExecution`.
 */
export class AssignmentExecutorOutbox {
    db;
    maxAgeMs;
    maxRows;
    nowMs;
    constructor(db, options = {}) {
        this.db = db;
        this.maxAgeMs = options.maxAgeMs ?? DEFAULT_OUTBOX_MAX_AGE_MS;
        this.maxRows = options.maxRowsPerCoordinator ?? DEFAULT_OUTBOX_MAX_ROWS_PER_COORDINATOR;
        this.nowMs = options.nowMs ?? (() => Date.now());
    }
    append(input) {
        const atMs = input.atMs ?? this.nowMs();
        const payloadJson = JSON.stringify(input.payload);
        return this.db.transaction(() => {
            const inserted = this.db
                .insert(assignmentExecutorOutbox)
                .values({
                coordinatorId: input.coordinatorId,
                sessionId: input.sessionId,
                turnId: input.turnId ?? null,
                kind: input.kind,
                payloadJson,
                createdAtMs: atMs,
            })
                .returning()
                .get();
            this.enforceRetention(input.coordinatorId, atMs);
            return toOutboxEvent(inserted);
        });
    }
    pull(coordinatorId, afterSeq, requestedLimit) {
        const now = this.nowMs();
        this.enforceRetention(coordinatorId, now);
        const limit = clampPullLimit(requestedLimit);
        const trimmedSeq = this.readTrimmedSeq(coordinatorId);
        const gap = trimmedSeq > 0 && afterSeq < trimmedSeq;
        const rows = this.db
            .select()
            .from(assignmentExecutorOutbox)
            .where(and(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId), gt(assignmentExecutorOutbox.seq, afterSeq)))
            .orderBy(asc(assignmentExecutorOutbox.seq))
            .limit(limit)
            .all();
        const maxRow = this.db
            .select({ maxSeq: sql `max(${assignmentExecutorOutbox.seq})` })
            .from(assignmentExecutorOutbox)
            .where(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId))
            .get();
        const events = rows.map(toOutboxEvent);
        const lastEventSeq = events.at(-1)?.seq ?? afterSeq;
        const lastSeq = Math.max(maxRow?.maxSeq ?? 0, trimmedSeq, lastEventSeq);
        return { events, gap, lastSeq };
    }
    ack(coordinatorId, upToSeq) {
        this.db.transaction(() => {
            this.db
                .delete(assignmentExecutorOutbox)
                .where(and(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId), lte(assignmentExecutorOutbox.seq, upToSeq)))
                .run();
            const trimmedSeq = this.readTrimmedSeq(coordinatorId);
            if (trimmedSeq > 0 && upToSeq >= trimmedSeq) {
                writePeerMeta(this.db, trimmedSeqKey(coordinatorId), '0');
            }
        });
    }
    enforceRetention(coordinatorId, nowMs) {
        const cutoff = nowMs - this.maxAgeMs;
        const expiredMax = this.db
            .select({ maxSeq: sql `max(${assignmentExecutorOutbox.seq})` })
            .from(assignmentExecutorOutbox)
            .where(and(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId), lte(assignmentExecutorOutbox.createdAtMs, cutoff)))
            .get()?.maxSeq;
        let highestTrimmed = this.readTrimmedSeq(coordinatorId);
        if (expiredMax !== null && expiredMax !== undefined) {
            this.db
                .delete(assignmentExecutorOutbox)
                .where(and(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId), lte(assignmentExecutorOutbox.seq, expiredMax)))
                .run();
            highestTrimmed = Math.max(highestTrimmed, expiredMax);
        }
        const countRow = this.db
            .select({ count: sql `count(*)` })
            .from(assignmentExecutorOutbox)
            .where(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId))
            .get();
        const total = countRow?.count ?? 0;
        if (total > this.maxRows) {
            const overflow = total - this.maxRows;
            const toTrim = this.db
                .select({ seq: assignmentExecutorOutbox.seq })
                .from(assignmentExecutorOutbox)
                .where(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId))
                .orderBy(asc(assignmentExecutorOutbox.seq))
                .limit(overflow)
                .all();
            const maxOverflowSeq = toTrim.at(-1)?.seq;
            if (maxOverflowSeq !== undefined) {
                this.db
                    .delete(assignmentExecutorOutbox)
                    .where(and(eq(assignmentExecutorOutbox.coordinatorId, coordinatorId), lte(assignmentExecutorOutbox.seq, maxOverflowSeq)))
                    .run();
                highestTrimmed = Math.max(highestTrimmed, maxOverflowSeq);
            }
        }
        if (highestTrimmed > this.readTrimmedSeq(coordinatorId)) {
            writePeerMeta(this.db, trimmedSeqKey(coordinatorId), String(highestTrimmed));
        }
    }
    readTrimmedSeq(coordinatorId) {
        const raw = readPeerMeta(this.db, trimmedSeqKey(coordinatorId));
        if (!raw)
            return 0;
        const parsed = Number(raw);
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    }
}
function trimmedSeqKey(coordinatorId) {
    return `${TRIMMED_SEQ_PREFIX}${coordinatorId}`;
}
function clampPullLimit(limit) {
    if (!Number.isFinite(limit) || limit <= 0)
        return DEFAULT_OUTBOX_PULL_LIMIT;
    return Math.min(DEFAULT_OUTBOX_PULL_LIMIT, Math.floor(limit));
}
function toOutboxEvent(row) {
    return {
        seq: row.seq,
        coordinatorId: row.coordinatorId,
        sessionId: row.sessionId,
        ...(row.turnId ? { turnId: row.turnId } : {}),
        kind: row.kind,
        atMs: row.createdAtMs,
        payloadJson: row.payloadJson,
    };
}
//# sourceMappingURL=outbox.js.map