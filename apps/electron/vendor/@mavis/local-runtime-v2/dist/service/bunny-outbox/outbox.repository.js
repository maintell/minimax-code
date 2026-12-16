import { asc, eq, gt, max, sql } from 'drizzle-orm';
import { bunnyOutbox, bunnyOutboxCursors } from '../../infra/db/schema/bunny-store.js';
/** Outbox rows and outlet cursors in the Bunny store; only the outbox service uses it. */
export class BunnyOutboxRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /** The new record, or undefined when the dedupe key was already written. */
    insert(input, nowMs) {
        const row = this.db
            .insert(bunnyOutbox)
            .values({
            kind: input.kind,
            sessionId: input.sessionId,
            ...(input.turnId ? { turnId: input.turnId } : {}),
            ...(input.originChannel ? { originChannel: { ...input.originChannel } } : {}),
            payload: { ...input.payload },
            dedupeKey: input.dedupeKey,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
        })
            .onConflictDoNothing({ target: bunnyOutbox.dedupeKey })
            .returning()
            .get();
        return row ? toRecord(row) : undefined;
    }
    byDedupeKey(dedupeKey) {
        const row = this.db
            .select()
            .from(bunnyOutbox)
            .where(eq(bunnyOutbox.dedupeKey, dedupeKey))
            .get();
        return row ? toRecord(row) : undefined;
    }
    /** Replaces one record's payload; the record after, or undefined. */
    update(seq, payload, nowMs) {
        const row = this.db
            .update(bunnyOutbox)
            // Never before it was written: a wall clock set back cannot fail the timestamp check.
            .set({ payload: { ...payload }, updatedAtMs: sql `max(${bunnyOutbox.createdAtMs}, ${nowMs})` })
            .where(eq(bunnyOutbox.seq, seq))
            .returning()
            .get();
        return row ? toRecord(row) : undefined;
    }
    /** Records after `seq`, oldest first. */
    after(seq, limit) {
        return this.db
            .select()
            .from(bunnyOutbox)
            .where(gt(bunnyOutbox.seq, seq))
            .orderBy(asc(bunnyOutbox.seq))
            .limit(limit)
            .all()
            .map(toRecord);
    }
    position(outlet) {
        return (this.db
            .select({ seq: bunnyOutboxCursors.throughSeq })
            .from(bunnyOutboxCursors)
            .where(eq(bunnyOutboxCursors.outlet, outlet))
            .get()?.seq ?? 0);
    }
    /**
     * An outlet with no cursor yet starts at `throughSeq`, or at the newest record when none is
     * given; a kept cursor stays as it is.
     */
    startCursor(outlet, nowMs, throughSeq) {
        const start = throughSeq ??
            this.db
                .select({ seq: max(bunnyOutbox.seq) })
                .from(bunnyOutbox)
                .get()?.seq;
        this.db
            .insert(bunnyOutboxCursors)
            .values({ outlet, throughSeq: start ?? 0, updatedAtMs: nowMs })
            .onConflictDoNothing({ target: bunnyOutboxCursors.outlet })
            .run();
    }
    advance(outlet, seq, nowMs) {
        this.db
            .insert(bunnyOutboxCursors)
            .values({ outlet, throughSeq: seq, updatedAtMs: nowMs })
            .onConflictDoUpdate({
            target: bunnyOutboxCursors.outlet,
            set: { throughSeq: seq, updatedAtMs: nowMs },
        })
            .run();
    }
}
function toRecord(row) {
    return {
        seq: row.seq,
        kind: row.kind,
        sessionId: row.sessionId,
        ...(row.turnId ? { turnId: row.turnId } : {}),
        ...(row.originChannel ? { originChannel: row.originChannel } : {}),
        payload: row.payload,
        dedupeKey: row.dedupeKey,
        createdAtMs: row.createdAtMs,
        updatedAtMs: row.updatedAtMs,
    };
}
//# sourceMappingURL=outbox.repository.js.map