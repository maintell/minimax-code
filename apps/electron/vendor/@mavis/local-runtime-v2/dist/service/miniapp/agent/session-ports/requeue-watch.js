import { settleInBackground } from '../../../../infra/async/settle.js';
import { modelSelectionFromQueue } from '../model-selection.js';
import { errorFields } from './turn-follow.js';
export const QUEUE_REMOVED = Symbol('queue-removed');
/** Removals before activation; `accepted` (claimed for its turn) and `injected` (steered) are not. */
const REMOVED_BEFORE_RUNNING = new Set([
    'cancelled',
    'expired',
    'composer-transferred',
    'admission-rejected',
]);
const CLAIMED_FROM_QUEUE = new Set(['accepted', 'injected']);
/**
 * Tracks a steered text across one or more unread requeues using a single authoritative
 * `(itemId, generation)` incarnation model. Unrelated or settled queue items are dropped as soon
 * as their read finishes, while a failed `queue.get` on a still-queued incarnation is reconciled
 * once through `queue.list` under its own generation.
 */
export function watchRequeue(options, sessionId, userMessageId, detachSignal) {
    let sequence = 0;
    let detachCutoff = detachSignal?.aborted ? 0 : undefined;
    const onDetach = () => {
        detachCutoff ??= sequence;
    };
    detachSignal?.addEventListener('abort', onDetach, { once: true });
    let current;
    const liveItems = new Map();
    const pendingReads = new Set();
    const itemLocks = new Map();
    let resolveRemoved;
    const removedPromise = new Promise((resolve) => {
        resolveRemoved = () => resolve(QUEUE_REMOVED);
    });
    const dropCurrent = (itemId) => {
        if (current?.item.itemId !== itemId)
            return false;
        current = undefined;
        return true;
    };
    const applyMatched = (incarnation, loaded) => {
        if (incarnation.status === 'removed') {
            if (!current || incarnation.generation >= current.generation) {
                current = undefined;
                resolveRemoved();
            }
            return;
        }
        if (current && incarnation.generation < current.generation)
            return;
        current = {
            generation: incarnation.generation,
            item: toRequeuedItem(incarnation.itemId, loaded),
            claimed: incarnation.status === 'claimed',
        };
    };
    const settleFailedRead = (incarnation, isLatest) => {
        if (!isLatest)
            return;
        if (incarnation.status === 'queued') {
            incarnation.failed = true;
            return;
        }
        liveItems.delete(incarnation.itemId);
        if (incarnation.status === 'removed' && dropCurrent(incarnation.itemId))
            resolveRemoved();
    };
    const settleLoadedRead = (incarnation, isLatest, loaded) => {
        if (isLatest)
            liveItems.delete(incarnation.itemId);
        if (!loaded) {
            if (isLatest && incarnation.status === 'removed' && dropCurrent(incarnation.itemId)) {
                resolveRemoved();
            }
            return;
        }
        if (!carries(loaded, userMessageId)) {
            const ownsCurrent = isLatest &&
                current?.item.itemId === incarnation.itemId &&
                incarnation.generation >= current.generation;
            if (ownsCurrent)
                current = undefined;
            return;
        }
        applyMatched(incarnation, loaded);
    };
    const settleRead = (incarnation, outcome) => {
        const isLatest = liveItems.get(incarnation.itemId) === incarnation;
        if (!outcome.ok)
            settleFailedRead(incarnation, isLatest);
        else
            settleLoadedRead(incarnation, isLatest, outcome.item);
    };
    const startRead = (incarnation) => {
        const loading = readItem(options, sessionId, incarnation.itemId);
        const prior = itemLocks.get(incarnation.itemId)?.promise;
        const pending = { generation: incarnation.generation, promise: Promise.resolve() };
        const promise = (async () => {
            try {
                if (prior)
                    await prior;
                settleRead(incarnation, await loading);
            }
            finally {
                pendingReads.delete(pending);
                if (itemLocks.get(incarnation.itemId) === pending) {
                    itemLocks.delete(incarnation.itemId);
                }
            }
        })();
        pending.promise = promise;
        pendingReads.add(pending);
        itemLocks.set(incarnation.itemId, pending);
        return promise;
    };
    const onQueueStatus = (itemId, status) => {
        if (status === 'queued') {
            const incarnation = {
                itemId,
                generation: ++sequence,
                status: 'queued',
                failed: false,
            };
            liveItems.set(itemId, incarnation);
            settleInBackground(startRead(incarnation));
            return;
        }
        if (REMOVED_BEFORE_RUNNING.has(status)) {
            markIncarnationLeft(liveItems, itemId, 'removed');
            if (dropCurrent(itemId))
                resolveRemoved();
            return;
        }
        if (CLAIMED_FROM_QUEUE.has(status)) {
            markIncarnationLeft(liveItems, itemId, 'claimed');
            if (current?.item.itemId === itemId)
                current.claimed = true;
        }
    };
    const unsubscribe = options.eventBus.subscribe({
        next(event) {
            if (event.type !== 'session.queue.updated')
                return;
            const { sessionId: eventSessionId, itemId, status } = event.payload;
            if (eventSessionId !== sessionId || !itemId || !status)
                return;
            onQueueStatus(itemId, status);
        },
    });
    const maybeRecoverWaiting = async (maxGeneration) => {
        const candidates = selectFailedIncarnations(liveItems, maxGeneration);
        if (candidates.size === 0)
            return;
        try {
            if (current && !current.claimed)
                return;
            const listed = await readList(options, sessionId);
            const found = listed.find((item) => carries(item, userMessageId));
            const cand = found ? candidates.get(found.itemId) : undefined;
            if (!found || !cand || liveItems.get(found.itemId) !== cand)
                return;
            applyMatched(cand, found);
        }
        finally {
            for (const [id, cand] of candidates) {
                if (liveItems.get(id) === cand)
                    liveItems.delete(id);
            }
        }
    };
    let resolved;
    const refreshCandidates = async () => {
        await drainPending(pendingReads);
        if (current && !current.claimed) {
            const refresh = {
                itemId: current.item.itemId,
                generation: current.generation,
                status: 'queued',
                failed: false,
            };
            liveItems.set(refresh.itemId, refresh);
            await startRead(refresh);
        }
        await maybeRecoverWaiting();
    };
    const findItem = async (findOptions) => {
        const cutoff = findOptions?.onlyAlreadyQueued ? (detachCutoff ?? sequence) : undefined;
        if (cutoff === undefined)
            await resolved;
        await drainPending(pendingReads, cutoff);
        await maybeRecoverWaiting(cutoff);
        if (!current || (cutoff !== undefined && current.generation > cutoff))
            return undefined;
        return { ...current.item, waiting: !current.claimed };
    };
    return {
        resolve() {
            resolved ??= refreshCandidates();
            return resolved;
        },
        item: findItem,
        removed: () => removedPromise,
        dispose() {
            detachSignal?.removeEventListener('abort', onDetach);
            unsubscribe();
        },
    };
}
function markIncarnationLeft(liveItems, itemId, nextStatus) {
    const active = liveItems.get(itemId);
    if (!active)
        return;
    if (nextStatus === 'removed' || active.status === 'queued') {
        active.status = nextStatus;
        if (active.failed)
            liveItems.delete(itemId);
    }
}
function selectFailedIncarnations(liveItems, maxGeneration) {
    const selected = new Map();
    for (const [itemId, incarnation] of liveItems) {
        if (incarnation.failed &&
            incarnation.status === 'queued' &&
            (maxGeneration === undefined || incarnation.generation <= maxGeneration)) {
            selected.set(itemId, incarnation);
        }
    }
    return selected;
}
async function drainPending(pendingReads, maxGeneration) {
    for (;;) {
        const matching = Array.from(pendingReads).filter((entry) => maxGeneration === undefined || entry.generation <= maxGeneration);
        if (matching.length === 0)
            return;
        await Promise.all(matching.map((entry) => entry.promise));
    }
}
function toRequeuedItem(itemId, loaded) {
    const model = modelSelectionFromQueue(loaded.model);
    return {
        itemId,
        ...(model ? { model } : {}),
        singleMessage: (loaded.immediateSendBatch?.members.length ?? 1) <= 1,
    };
}
async function readItem(options, sessionId, itemId) {
    try {
        return { ok: true, item: await options.queue.get(sessionId, itemId) };
    }
    catch (error) {
        options.logger.warn({ stage: 'requeued-model', sessionId, itemId, ...errorFields(error) }, 'Mini App Agent could not read the queue item its steered text went back to');
        return { ok: false };
    }
}
async function readList(options, sessionId) {
    try {
        return await options.queue.list(sessionId);
    }
    catch (error) {
        options.logger.warn({ stage: 'requeued-list', sessionId, ...errorFields(error) }, 'Mini App Agent could not list the session queue to recover its requeued text');
        return [];
    }
}
function carries(item, userMessageId) {
    if (item.userMessageId === userMessageId)
        return true;
    return (item.immediateSendBatch?.members ?? []).some((member) => member.userMessageId === userMessageId);
}
//# sourceMappingURL=requeue-watch.js.map