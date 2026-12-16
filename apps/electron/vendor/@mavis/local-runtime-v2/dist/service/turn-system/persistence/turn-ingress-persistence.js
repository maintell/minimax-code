import { and, desc, eq, gte, inArray, lt, or } from 'drizzle-orm';
import { turnIngress, turnIngressClientRequests } from '../../../infra/db/schema/turn.js';
export function publishQueueFacts(options, facts) {
    try {
        options.priorityFence.publishCommitted(facts);
    }
    catch {
        // Queue facts project committed state best-effort; authoritative reads converge later.
    }
}
export function persistedTurnConsumesQueuePause(db, sessionId) {
    const row = db
        .select({ inputMetadataJson: turnIngress.inputMetadataJson })
        .from(turnIngress)
        .where(and(eq(turnIngress.sessionId, sessionId), eq(turnIngress.status, 'accepted')))
        .orderBy(desc(turnIngress.acceptedSequence))
        .limit(1)
        .get();
    if (!row)
        return false;
    try {
        const metadata = JSON.parse(row.inputMetadataJson);
        return Boolean(metadata &&
            typeof metadata === 'object' &&
            !Array.isArray(metadata) &&
            metadata.consumeQueuePause === true);
    }
    catch {
        return false;
    }
}
/**
 * Binds per-item aliases to the Turn that took the primary receipt. An alias already bound
 * to an earlier Turn keeps that first binding, so a retried item never moves.
 */
export function insertReceiptAliases(tx, input) {
    const aliases = [...new Set(input.receiptAliases ?? [])].filter((alias) => alias.length > 0 && alias !== input.clientRequestId);
    aliases.forEach((clientRequestId, index) => {
        tx.insert(turnIngressClientRequests)
            .values({
            sessionId: input.sessionId,
            clientRequestId,
            turnId: input.turnId,
            ordinal: index + 1,
        })
            .onConflictDoNothing()
            .run();
    });
}
export function findClientRequestBindings(db, input) {
    const prefix = input.clientRequestIdPrefix;
    if (input.clientRequestIds.length === 0 && !prefix)
        return [];
    const requestId = turnIngressClientRequests.clientRequestId;
    const exact = input.clientRequestIds.length > 0
        ? inArray(requestId, [...new Set(input.clientRequestIds)])
        : undefined;
    // Request IDs have ASCII suffixes. Restrict the range to the prefix inside this Session.
    const prefixed = prefix ? and(gte(requestId, prefix), lt(requestId, `${prefix}\uffff`)) : undefined;
    return db
        .select({
        clientRequestId: turnIngressClientRequests.clientRequestId,
        turnId: turnIngressClientRequests.turnId,
    })
        .from(turnIngressClientRequests)
        .where(and(eq(turnIngressClientRequests.sessionId, input.sessionId), or(exact, prefixed)))
        .all();
}
export function findLatestTurnActivity(db, sessionId) {
    const latest = db
        .select({
        turnId: turnIngress.turnId,
        acceptedAtMs: turnIngress.acceptedAtMs,
        completedAtMs: turnIngress.completedAtMs,
    })
        .from(turnIngress)
        .where(eq(turnIngress.sessionId, sessionId))
        .orderBy(desc(turnIngress.acceptedSequence))
        .limit(1)
        .get();
    if (!latest)
        return undefined;
    const completedAtMs = latest.completedAtMs ?? undefined;
    return {
        turnId: latest.turnId,
        acceptedAtMs: latest.acceptedAtMs,
        ...(completedAtMs !== undefined ? { completedAtMs } : {}),
        activityAtMs: Math.max(latest.acceptedAtMs, completedAtMs ?? latest.acceptedAtMs),
    };
}
const EXECUTION_TURN_BUSY_REASONS = ['turn', 'send', 'dispatcher'];
export function findLatestExecutionTurn(db, sessionId) {
    const latest = db
        .select({
        turnId: turnIngress.turnId,
        acceptedAtMs: turnIngress.acceptedAtMs,
        completedAtMs: turnIngress.completedAtMs,
    })
        .from(turnIngress)
        .where(and(eq(turnIngress.sessionId, sessionId), inArray(turnIngress.busyReason, EXECUTION_TURN_BUSY_REASONS)))
        .orderBy(desc(turnIngress.acceptedSequence))
        .limit(1)
        .get();
    if (!latest)
        return undefined;
    const completedAtMs = latest.completedAtMs ?? undefined;
    return {
        turnId: latest.turnId,
        acceptedAtMs: latest.acceptedAtMs,
        ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    };
}
const CONTINUATION_CHAIN_SOURCES = new Set([
    'turn-continuation',
    'background-task',
    'questionnaire',
    'api',
]);
export function findTurnContinuedFrom(db, sessionId, turnId) {
    const row = db
        .select({ inputMetadataJson: turnIngress.inputMetadataJson })
        .from(turnIngress)
        .where(and(eq(turnIngress.sessionId, sessionId), eq(turnIngress.turnId, turnId)))
        .limit(1)
        .get();
    if (!row)
        return undefined;
    try {
        const metadata = JSON.parse(row.inputMetadataJson);
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
            return undefined;
        const record = metadata;
        if (typeof record['source'] !== 'string' || !CONTINUATION_CHAIN_SOURCES.has(record['source'])) {
            return undefined;
        }
        const origin = record['continuedFromTurnId'];
        return typeof origin === 'string' && origin.length > 0 ? origin : undefined;
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=turn-ingress-persistence.js.map