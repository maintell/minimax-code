import { createHash, randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import { taskSuggestions } from '../../../infra/db/schema/task-suggestions.js';
import { SuggestionError } from './contracts.js';
import { PENDING_SUGGESTIONS_PER_SESSION, QUOTA_REASONS, SUGGESTIONS_PER_READ, SUGGESTIONS_PER_TURN, assertActionable, editBrief, validateSuggestionBrief, validateSuggestionOrigin, } from './policy.js';
/** No Session FK: archiving/deleting the source must not destroy a saved handoff or its target. */
export class TaskSuggestionStore {
    db;
    scopeId;
    nowMs;
    constructor(db, scopeId, nowMs = Date.now) {
        this.db = db;
        this.scopeId = scopeId;
        this.nowMs = nowMs;
        // The caller digests an authenticated stable account identity, never a bearer token.
        if (!DIGEST.test(scopeId))
            throw new SuggestionError('INVALID');
    }
    get(id) {
        const row = this.db.select().from(taskSuggestions).where(this.key(id)).get();
        return row ? JSON.parse(row.recordJson) : undefined;
    }
    list(options = {}) {
        const limit = Math.min(SUGGESTIONS_PER_READ, Math.max(1, Math.floor(options.limit ?? SUGGESTIONS_PER_READ)));
        const offset = Math.max(0, Math.floor(options.offset ?? 0));
        if (!Number.isFinite(limit) || !Number.isFinite(offset))
            throw new SuggestionError('INVALID');
        return (this.db
            .select()
            .from(taskSuggestions)
            .where(and(eq(taskSuggestions.scopeId, this.scopeId), options.sourceSessionId === undefined
            ? undefined
            : eq(taskSuggestions.sourceSessionId, options.sourceSessionId), options.pendingOnly ? eq(taskSuggestions.status, 'pending') : undefined))
            // Pending cards first: one the user can still act on never falls off the page.
            .orderBy(sql `CASE WHEN ${taskSuggestions.status} = 'pending' THEN 0 ELSE 1 END`, desc(taskSuggestions.updatedAtMs), desc(taskSuggestions.id))
            .limit(limit)
            .offset(offset)
            .all()
            .map((row) => JSON.parse(row.recordJson)));
    }
    save(origin, brief) {
        validateSuggestionOrigin(origin);
        validateSuggestionBrief(brief);
        const fingerprint = suggestionDigest([
            origin.projectKey,
            origin.objectiveKey,
            origin.evidenceVersion,
        ]);
        return this.db.transaction(() => {
            const previous = this.byCall(origin);
            if (previous)
                return previous;
            const duplicate = this.db
                .select()
                .from(taskSuggestions)
                .where(and(eq(taskSuggestions.scopeId, this.scopeId), eq(taskSuggestions.fingerprint, fingerprint)))
                .get();
            if (duplicate)
                return JSON.parse(duplicate.recordJson);
            this.assertCapacity(origin);
            const now = this.nowMs();
            const record = {
                id: randomUUID(),
                origin,
                brief,
                revision: 1,
                status: 'pending',
                createdAtMs: now,
                updatedAtMs: now,
            };
            this.db
                .insert(taskSuggestions)
                .values({
                id: record.id,
                scopeId: this.scopeId,
                sourceSessionId: origin.sessionId,
                sourceTurnId: origin.turnId,
                sourceCallId: origin.callId,
                fingerprint,
                revision: record.revision,
                status: record.status,
                recordJson: JSON.stringify(record),
                updatedAtMs: now,
            })
                .run();
            return this.require(record.id);
        }, { behavior: 'immediate' });
    }
    /**
     * The user's edit of a pending card at the expected revision. The card keeps the identity it was
     * saved with, so the model cannot propose the original work again as a second card.
     */
    edit(id, revision, edit) {
        return this.mutate(id, revision, (record) => {
            const brief = editBrief(record.brief, edit);
            validateSuggestionBrief(brief);
            return { ...record, brief };
        });
    }
    /**
     * What saving this tool call runs into before its evidence is read: the card the call already
     * saved, or a full quota. `save` checks both again inside its transaction.
     */
    precheck(call) {
        const previous = this.byCall(call);
        if (previous)
            return previous;
        this.assertCapacity(call);
        return undefined;
    }
    byCall(call) {
        const row = this.db
            .select()
            .from(taskSuggestions)
            .where(and(eq(taskSuggestions.scopeId, this.scopeId), eq(taskSuggestions.sourceSessionId, call.sessionId), eq(taskSuggestions.sourceTurnId, call.turnId), eq(taskSuggestions.sourceCallId, call.callId)))
            .get();
        return row ? JSON.parse(row.recordJson) : undefined;
    }
    /** The pending cards of a source and the cards of one turn are both capped. */
    assertCapacity(call) {
        this.assertPendingCapacity(call.sessionId);
        const turns = this.db
            .select({ total: count() })
            .from(taskSuggestions)
            .where(and(eq(taskSuggestions.scopeId, this.scopeId), eq(taskSuggestions.sourceSessionId, call.sessionId), eq(taskSuggestions.sourceTurnId, call.turnId)))
            .get()?.total ?? 0;
        if (turns >= SUGGESTIONS_PER_TURN)
            throw new SuggestionError('LIMIT', QUOTA_REASONS.turn);
    }
    /** Cards of a conversation changed since the model was last told; the oldest change first. */
    unannounced(sourceSessionId) {
        return this.db
            .select()
            .from(taskSuggestions)
            .where(and(eq(taskSuggestions.scopeId, this.scopeId), eq(taskSuggestions.sourceSessionId, sourceSessionId), sql `${taskSuggestions.revision} > COALESCE(json_extract(${taskSuggestions.recordJson}, '$.announcedRevision'), 1)`))
            .orderBy(asc(taskSuggestions.updatedAtMs), asc(taskSuggestions.id))
            .limit(SUGGESTIONS_PER_READ)
            .all()
            .map((row) => JSON.parse(row.recordJson));
    }
    /**
     * Notes that the model was told about these revisions. A card changed again in the meantime
     * keeps its newer change unannounced; nothing else of the record is rewritten.
     */
    markAnnounced(records) {
        this.db.transaction(() => {
            for (const record of records)
                this.db
                    .update(taskSuggestions)
                    .set({
                    recordJson: sql `json_set(${taskSuggestions.recordJson}, '$.announcedRevision', ${record.revision})`,
                })
                    .where(and(this.key(record.id), eq(taskSuggestions.revision, record.revision)))
                    .run();
        }, { behavior: 'immediate' });
    }
    /** The user's dismissal; only a pending card at the expected revision can be dismissed. */
    dismiss(id, revision) {
        return this.mutate(id, revision, (record) => ({ ...record, status: 'dismissed' }));
    }
    /**
     * Records work the queue or side chat owner already admitted. That fact outranks a dismissal
     * that raced with the launch; a different target for a started card is a conflict.
     */
    markStarted(id, targetSessionId) {
        if (!targetSessionId.trim() || targetSessionId.length > 256)
            throw new SuggestionError('INVALID');
        return this.db.transaction(() => {
            const record = this.require(id);
            if (record.status === 'started') {
                if (record.targetSessionId !== targetSessionId)
                    throw new SuggestionError('RECEIPT_CONFLICT');
                return record;
            }
            this.write({
                ...record,
                status: 'started',
                targetSessionId,
                revision: record.revision + 1,
                updatedAtMs: this.nowMs(),
            });
            return this.require(id);
        }, { behavior: 'immediate' });
    }
    mutate(id, revision, update) {
        return this.db.transaction(() => {
            const record = this.require(id);
            assertActionable(record, revision);
            const next = { ...update(record), revision: revision + 1, updatedAtMs: this.nowMs() };
            this.write(next);
            return this.require(id);
        }, { behavior: 'immediate' });
    }
    /** Cards never expire: a slot frees only when the user dismisses or starts a card. */
    assertPendingCapacity(sessionId) {
        const total = this.db
            .select({ total: count() })
            .from(taskSuggestions)
            .where(and(eq(taskSuggestions.scopeId, this.scopeId), eq(taskSuggestions.sourceSessionId, sessionId), eq(taskSuggestions.status, 'pending')))
            .get()?.total ?? 0;
        if (total >= PENDING_SUGGESTIONS_PER_SESSION)
            throw new SuggestionError('LIMIT', QUOTA_REASONS.pending);
    }
    key(id) {
        return and(eq(taskSuggestions.id, id), eq(taskSuggestions.scopeId, this.scopeId));
    }
    require(id) {
        const record = this.get(id);
        if (!record)
            throw new SuggestionError('NOT_FOUND');
        return record;
    }
    write(record) {
        this.db
            .update(taskSuggestions)
            .set({
            recordJson: JSON.stringify(record),
            revision: record.revision,
            status: record.status,
            updatedAtMs: record.updatedAtMs,
        })
            .where(this.key(record.id))
            .run();
    }
}
/** The one encoding of a card's identities: the SHA-256 of their JSON, in lowercase hex. */
export function suggestionDigest(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
const DIGEST = /^[a-f0-9]{64}$/;
export function createTaskSuggestionCapability(db, nowMs) {
    return { forScope: (scopeId) => new TaskSuggestionStore(db, scopeId, nowMs) };
}
//# sourceMappingURL=store.js.map