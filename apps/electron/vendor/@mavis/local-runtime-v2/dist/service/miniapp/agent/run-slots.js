import { MINIAPP_AGENT_QUEUE_FACTOR } from './contracts.js';
export function createRunSlotPool(maxConcurrent) {
    const pool = {
        maxConcurrent: 0,
        maxQueued: 0,
        slots: new Set(),
        calls: new Set(),
        runningSessions: new Map(),
        joined: 0,
        queue: [],
    };
    resizePool(pool, maxConcurrent);
    return pool;
}
/** A new generation's policy; slots already taken stay until their calls settle. */
export function resizePool(pool, maxConcurrent) {
    pool.maxConcurrent = maxConcurrent;
    pool.maxQueued = maxConcurrent * MINIAPP_AGENT_QUEUE_FACTOR;
}
/** A slot is free and nobody waits ahead. */
export function hasFreeSlot(pool) {
    return pool.slots.size < pool.maxConcurrent && pool.queue.length === 0;
}
export function runningSlot(pool, sessionId) {
    return sessionId === undefined ? undefined : pool.runningSessions.get(sessionId);
}
export function occupy(pool, permission, sessionId, queuedAt) {
    const session = { calls: 0 };
    pool.slots.add(session);
    if (sessionId !== undefined)
        bindSlot(pool, session, sessionId);
    return enter(pool, { permission, session, joined: false, queuedAt });
}
/** Shares a session's slot; undefined when the joined calls in flight reached `maxQueued`. */
export function joinSlot(pool, permission, session, queuedAt) {
    if (pool.joined >= pool.maxQueued)
        return undefined;
    pool.joined += 1;
    return enter(pool, { permission, session, joined: true, queuedAt });
}
function enter(pool, entry) {
    const { queuedAt, ...rest } = entry;
    const slot = {
        ...rest,
        controller: new AbortController(),
        detachController: new AbortController(),
        ...(queuedAt === undefined ? {} : { queuedAt }),
    };
    pool.calls.add(slot);
    entry.session.calls += 1;
    return slot;
}
export function bindSlot(pool, session, sessionId) {
    session.sessionId = sessionId;
    pool.runningSessions.set(sessionId, session);
}
/** The session's slot frees only when the last call on it settles. */
export function releaseSlot(pool, slot) {
    const { session } = slot;
    pool.calls.delete(slot);
    if (slot.joined)
        pool.joined -= 1;
    session.calls -= 1;
    if (session.calls > 0)
        return;
    pool.slots.delete(session);
    if (session.sessionId !== undefined && pool.runningSessions.get(session.sessionId) === session) {
        pool.runningSessions.delete(session.sessionId);
    }
}
/** Hands each free slot to the oldest waiting call; a refused or joining call leaves it to the next. */
export function drain(pool) {
    while (pool.slots.size < pool.maxConcurrent) {
        const next = pool.queue.shift();
        if (!next)
            return;
        next.dequeue();
    }
}
/** Removes and returns the waiting calls of one permission; the others keep their order. */
export function takeQueued(pool, permission) {
    const taken = pool.queue.filter((entry) => entry.permission === permission);
    const kept = pool.queue.filter((entry) => entry.permission !== permission);
    pool.queue.splice(0, pool.queue.length, ...kept);
    return taken;
}
export function slotsOf(pool, permission) {
    return [...pool.calls].filter((slot) => slot.permission === permission);
}
//# sourceMappingURL=run-slots.js.map