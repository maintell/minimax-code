import { and, eq, inArray, ne } from 'drizzle-orm';
import { messageRows } from '../../infra/db/schema/messages.js';
import { bunnyWorkingStateEntries as workingStateEntries, bunnyWorkingStateEvents as workingStateEvents, } from '../../infra/db/schema/bunny-store.js';
import { WORKING_STATE_REVIEW_DROP, WorkingStateError, } from './contracts.js';
import { closeNoteText, resolveKnownSpaceOrGlobal, toWorkingStateEntry, workingStateCloseReason, workingStateKind, workingStateScope, workingStateText, } from './entries.js';
class Drop extends Error {
    reason;
    constructor(reason) {
        super(reason);
        this.reason = reason;
    }
}
function validated(read) {
    try {
        return read();
    }
    catch (error) {
        if (error instanceof WorkingStateError)
            throw new Drop('invalid');
        throw error;
    }
}
/** An add's kind and the texts it stores, normalized exactly as they are written. */
function storedAddFields(operation) {
    const kind = workingStateKind(operation.kind);
    return {
        kind,
        text: workingStateText(operation.text),
        // Only a correction keeps its rejected wording; any other kind stores none.
        replaces: operation.replaces && kind === 'correction'
            ? workingStateText(operation.replaces, 'replaces')
            : null,
    };
}
/**
 * The texts an operation would store, from the same normalization the write uses, so the
 * pre-write review sees exactly what lands. An operation that would be invalid stores nothing
 * and is left for the write to drop as `invalid`.
 */
export function compactorStoredTexts(operation) {
    try {
        if (operation.op === 'close') {
            const note = closeNoteText(operation.note);
            return note === null ? [] : [note];
        }
        const { text, replaces } = storedAddFields(operation);
        return replaces === null ? [text] : [text, replaces];
    }
    catch (error) {
        if (error instanceof WorkingStateError)
            return [];
        throw error;
    }
}
/** One compactor operation's replay identity: its batch ID and its position in the batch. */
function compactorOperationId(batchId, index) {
    return `${batchId}:${index}`;
}
/** The entry one written operation added or closed; undefined when it wrote nothing. */
export function compactorOperationEntry(db, batchId, index) {
    return db
        .select({ entryId: workingStateEvents.entryId })
        .from(workingStateEvents)
        .where(eq(workingStateEvents.operationId, compactorOperationId(batchId, index)))
        .get()?.entryId;
}
/**
 * Positions of the batch that already have an event: an earlier call applied them, so a replay
 * leaves them as written. The one definition of "already written", shared by the service (which
 * skips their review) and the applier (which counts them as replayed inside the transaction).
 */
export function appliedCompactorOperations(db, input) {
    const { batchId } = input;
    if (typeof batchId !== 'string' || !input.operations.length)
        return new Set();
    const ids = input.operations.map((_operation, index) => compactorOperationId(batchId, index));
    const seen = new Set(db
        .select({ operationId: workingStateEvents.operationId })
        .from(workingStateEvents)
        .where(inArray(workingStateEvents.operationId, ids))
        .all()
        .map((row) => row.operationId));
    return new Set(ids.flatMap((id, index) => (seen.has(id) ? [index] : [])));
}
/** Checks and writes the operations of one delta inside one transaction. */
class DeltaApplier {
    tx;
    input;
    writers;
    covered;
    sourceTimes;
    constructor(tx, input, writers) {
        this.tx = tx;
        this.input = input;
        this.writers = writers;
        this.covered = new Set(input.coveredMessageIds);
        // Messages live in the shared database; the ledger transaction is on the Bunny store.
        this.sourceTimes = new Map(this.covered.size
            ? writers.messages
                .select({ messageId: messageRows.messageId, atMs: messageRows.createdAtMs })
                .from(messageRows)
                .where(and(eq(messageRows.sessionId, input.sessionId), inArray(messageRows.messageId, [...this.covered])))
                .all()
                .map((row) => [row.messageId, row.atMs])
            : []);
    }
    apply(operation, operationId) {
        if (operation.op === 'close')
            return this.close(operation, operationId);
        return this.add(operation, operationId);
    }
    source(messageId) {
        const atMs = this.sourceTimes.get(messageId);
        if (typeof messageId !== 'string' || !this.covered.has(messageId) || atMs === undefined)
            throw new Drop('source-out-of-range');
        return { sessionId: this.input.sessionId, messageId, atMs };
    }
    active(id) {
        const row = id
            ? this.tx.select().from(workingStateEntries).where(eq(workingStateEntries.id, id)).get()
            : undefined;
        // A hidden entry is no target: the compactor cannot close or replace what it cannot see.
        if (!row ||
            row.reviewHiddenAtMs !== null ||
            toWorkingStateEntry(row, this.writers.nowMs).status !== 'active')
            throw new Drop('target-not-active');
        return row;
    }
    close(operation, operationId) {
        const reason = validated(() => workingStateCloseReason(operation.reason, ['done', 'answered']));
        const note = validated(() => closeNoteText(operation.note));
        this.source(operation.sourceMessageId);
        this.writers.close(this.active(operation.entryId), { reason, note }, this.writers.nowMs, operationId);
        return { entryId: operation.entryId };
    }
    fields(operation) {
        const { nowMs } = this.writers;
        return validated(() => {
            const stored = storedAddFields(operation);
            const expiresAtMs = operation.expiresAtMs;
            return {
                ...stored,
                scope: workingStateScope(stored.kind, operation.scope),
                // A past or malformed expiry is dropped; the entry itself still stands.
                expiresAtMs: expiresAtMs !== undefined && Number.isSafeInteger(expiresAtMs) && expiresAtMs > nowMs
                    ? expiresAtMs
                    : null,
            };
        });
    }
    add(operation, operationId) {
        const rawFields = this.fields(operation);
        const fields = {
            ...rawFields,
            scope: resolveKnownSpaceOrGlobal(this.tx, rawFields.scope),
        };
        const origin = this.source(operation.sourceMessageId);
        const replaced = operation.supersedes ? this.active(operation.supersedes) : undefined;
        const duplicate = this.tx
            .select({ id: workingStateEntries.id })
            .from(workingStateEntries)
            .where(and(eq(workingStateEntries.kind, fields.kind), eq(workingStateEntries.sourceMessageId, origin.messageId), ...(replaced ? [ne(workingStateEntries.id, replaced.id)] : [])))
            .get();
        if (duplicate)
            throw new Drop('duplicate');
        const entry = this.writers.insert({
            ...fields,
            supersedes: replaced?.id ?? null,
            source: origin,
            author: 'compactor',
            inferred: true,
            nowMs: this.writers.nowMs,
            operationId,
        });
        if (replaced)
            this.writers.supersede(replaced, this.writers.nowMs, `${operationId}:supersede`);
        return { entryId: entry.id };
    }
}
/**
 * Applies a compactor's ledger delta inside the caller's transaction (12.3, 11.7). Every
 * operation is checked against the ledger as it is now, so a revision that changed since
 * the compaction started only shows up in the counts:
 * - its source message exists and lies in the covered range;
 * - an add with the same (kind, source message) as any entry, closed ones included, is
 *   skipped and never reopens it;
 * - a close or a replacement must target an active entry.
 * An operation whose ID (batch ID + index) already has an event was applied by an earlier
 * call: it is counted as replayed and not written again, before any review verdict is read.
 */
export function applyWorkingStateDelta(tx, input, writers, 
/**
 * Positions a pre-write content review refused. They are dropped in place rather than
 * removed from `operations`, because each operation ID is formed from its position:
 * filtering the array would renumber the rest and break replay identity.
 */
blocked = new Set()) {
    const { batchId } = input;
    if (typeof batchId !== 'string' || !batchId.trim())
        throw new WorkingStateError(400, 'INVALID_ARGUMENTS', 'batchId is required');
    const revisionChanged = writers.revision() !== input.baseRevision;
    const applier = new DeltaApplier(tx, input, writers);
    const applied = appliedCompactorOperations(tx, input);
    let replayed = 0;
    const drops = [];
    const entryIds = [];
    input.operations.forEach((operation, index) => {
        const operationId = compactorOperationId(batchId, index);
        // Replay first: an operation an earlier call wrote stays written, whatever a review says now.
        if (applied.has(index)) {
            replayed += 1;
            return;
        }
        // Refused text keeps its position, so every other operation keeps the ID a replay expects.
        if (blocked.has(index)) {
            drops.push({ index, reason: WORKING_STATE_REVIEW_DROP });
            return;
        }
        try {
            entryIds.push(applier.apply(operation, operationId).entryId);
        }
        catch (error) {
            if (!(error instanceof Drop))
                throw error;
            drops.push({ index, reason: error.reason });
        }
    });
    return {
        revision: writers.revision(),
        revisionChanged,
        written: entryIds.length,
        replayed,
        dropped: drops.length,
        drops,
        entryIds,
    };
}
//# sourceMappingURL=compactor-delta.js.map