import { siteOwnerKindOf } from './site-hooks.js';
const DEFAULT_MAX_EVICTED_HOST_SITES = 4_096;
export function emitPublicationInvalidation(resident, evicted, emit) {
    const target = resident ?? evicted;
    if (target) {
        emit({
            type: 'invalidate',
            sessionId: target.sessionId,
            slot: target.slot,
            key: target.key,
        });
    }
}
export function emitBatchedInvalidations(targets, maxDirectPerSession, emit) {
    const bySession = new Map();
    for (const target of targets) {
        const list = bySession.get(target.sessionId) ?? [];
        list.push({ slot: target.slot, key: target.key });
        bySession.set(target.sessionId, list);
    }
    for (const [sessionId, items] of bySession) {
        const [first] = items;
        if (first && items.length > maxDirectPerSession) {
            emit({ type: 'invalidate', sessionId, slot: first.slot });
            continue;
        }
        for (const item of items)
            emit({ type: 'invalidate', sessionId, ...item });
    }
}
/**
 * Tracks per-session MRU order of settled `ownerKind: 'host'` site instances
 * (`maxInstancesPerSession`, default 512) and bounded tombstones (`maxTombstonesPerSession`,
 * default 4,096) for evicted instances.
 *
 * Enrolling at settlement guarantees every concurrent first render delivers its frame before
 * evicting previously settled evaluations. Evicting past 512 frees heavy `Evaluation` JSON trees
 * and releases Worker handle closures immediately (capping live Worker handles at 512), while
 * keeping lightweight dependency metadata (`depsSeq`) and `LiveIsland` routing records until the
 * 4,096-entry tombstone ring overflows.
 */
export class HostSiteLru {
    maxInstancesPerSession;
    callbacks;
    maxTombstonesPerSession;
    pausedSites = new Map();
    hostLru = new Map();
    evictedSites = new Map();
    constructor(maxInstancesPerSession, callbacks, maxTombstonesPerSession = DEFAULT_MAX_EVICTED_HOST_SITES) {
        this.maxInstancesPerSession = maxInstancesPerSession;
        this.callbacks = callbacks;
        this.maxTombstonesPerSession = maxTombstonesPerSession;
    }
    touch(sessionId, site, siteKey, key) {
        if (siteOwnerKindOf(site) !== 'host')
            return;
        // Single-record invariant: a freshly settled siteKey supersedes any evicted tombstone;
        // any still-live Islands on `siteKey` reconcile in `IslandRegistry.publish` / `retireSite`.
        this.evictedSites.get(sessionId)?.delete(siteKey);
        let sessionLru = this.hostLru.get(sessionId);
        if (!sessionLru) {
            sessionLru = new Map();
            this.hostLru.set(sessionId, sessionLru);
        }
        sessionLru.delete(siteKey);
        sessionLru.set(siteKey, { slot: site.slot, key });
        while (sessionLru.size > this.maxInstancesPerSession) {
            const oldest = sessionLru.entries().next().value;
            if (!oldest)
                break;
            const [evictedSiteKey, meta] = oldest;
            sessionLru.delete(evictedSiteKey);
            this.evictSite(sessionId, evictedSiteKey, meta.slot, meta.key);
        }
    }
    setPaused(sessionId, siteKey, layers) {
        this.evictedSites.get(sessionId)?.delete(siteKey);
        this.pausedSites.set(siteKey, layers);
    }
    clearPaused(sessionId, siteKey) {
        this.pausedSites.delete(siteKey);
        const tombstone = this.evictedSites.get(sessionId)?.get(siteKey);
        if (tombstone) {
            tombstone.paused = undefined;
            this.pruneTombstone(sessionId, siteKey, tombstone);
        }
    }
    takePausedForRetry(sessionId, siteKey) {
        const rendered = this.pausedSites.get(siteKey);
        const tombstone = this.evictedSites.get(sessionId)?.get(siteKey);
        const targets = rendered && rendered.length > 0 ? rendered : (tombstone?.paused ?? []);
        this.pausedSites.delete(siteKey);
        if (tombstone) {
            tombstone.paused = undefined;
            this.pruneTombstone(sessionId, siteKey, tombstone);
        }
        return targets;
    }
    /** Publication `renderSeq` of an evicted site whose evaluation has not yet been invalidated. */
    evictedPublicationSeq(sessionId, siteKey) {
        return this.evictedSites.get(sessionId)?.get(siteKey)?.depsSeq;
    }
    /** Consumes an evicted site's uninvalidated publication token (`renderSeq`) for one-shot redraw. */
    takeEvictedPublication(sessionId, siteKey, renderSeq) {
        const entry = this.evictedSites.get(sessionId)?.get(siteKey);
        if (!entry || entry.depsSeq !== renderSeq)
            return undefined;
        entry.depsSeq = undefined;
        entry.deps = undefined;
        entry.realmKeys = undefined;
        this.pruneTombstone(sessionId, siteKey, entry);
        return { sessionId, slot: entry.slot, key: entry.key };
    }
    /** Consumes matching dependency tombstones so genuine `ctx.state` / `ctx.ui.invalidate` reach evicted sites. */
    takeEvictedInvalidations(match) {
        const matched = [];
        for (const [sessionId, tombstones] of this.evictedSites) {
            for (const [siteKey, entry] of [...tombstones]) {
                if (entry.depsSeq === undefined)
                    continue;
                const view = {
                    sessionId,
                    siteKey,
                    slot: entry.slot,
                    key: entry.key,
                    deps: entry.deps ?? [],
                    realmKeys: entry.realmKeys ?? new Set(),
                };
                if (!match(view))
                    continue;
                entry.depsSeq = undefined;
                entry.deps = undefined;
                entry.realmKeys = undefined;
                this.pruneTombstone(sessionId, siteKey, entry);
                matched.push({ sessionId, slot: entry.slot, key: entry.key });
            }
        }
        return matched;
    }
    deleteSite(sessionId, siteKey) {
        this.hostLru.get(sessionId)?.delete(siteKey);
        this.evictedSites.get(sessionId)?.delete(siteKey);
        this.pausedSites.delete(siteKey);
    }
    deleteSession(sessionId) {
        this.hostLru.delete(sessionId);
        this.evictedSites.delete(sessionId);
        for (const siteKey of [...this.pausedSites.keys()]) {
            if (siteKey.startsWith(`${sessionId}\u0000`))
                this.pausedSites.delete(siteKey);
        }
    }
    clear() {
        this.pausedSites.clear();
        this.hostLru.clear();
        this.evictedSites.clear();
    }
    evictSite(sessionId, siteKey, slot, key) {
        const evaluation = this.callbacks.evictEvaluation(siteKey);
        const paused = this.pausedSites.get(siteKey);
        const hadPaused = paused !== undefined && paused.length > 0;
        this.pausedSites.delete(siteKey);
        const hasIslands = Boolean(this.callbacks.hasIslands?.({ sessionId, slot, key }));
        if (!hadPaused && !evaluation && !hasIslands)
            return;
        this.putTombstone(sessionId, siteKey, {
            slot,
            key,
            ...(hadPaused ? { paused } : {}),
            ...(evaluation
                ? {
                    depsSeq: evaluation.renderSeq,
                    deps: evaluation.deps,
                    realmKeys: evaluation.realmKeys,
                }
                : {}),
            hasIslands,
        });
    }
    putTombstone(sessionId, siteKey, entry) {
        let tombstones = this.evictedSites.get(sessionId);
        if (!tombstones) {
            tombstones = new Map();
            this.evictedSites.set(sessionId, tombstones);
        }
        tombstones.delete(siteKey);
        tombstones.set(siteKey, entry);
        while (tombstones.size > this.maxTombstonesPerSession) {
            const oldest = tombstones.entries().next().value;
            if (!oldest)
                break;
            const [oldestSiteKey, oldestEntry] = oldest;
            tombstones.delete(oldestSiteKey);
            if (oldestEntry.hasIslands) {
                this.callbacks.retireSite?.({
                    sessionId,
                    slot: oldestEntry.slot,
                    key: oldestEntry.key,
                });
            }
        }
    }
    pruneTombstone(sessionId, siteKey, entry) {
        if (!entry.paused && entry.depsSeq === undefined && !entry.hasIslands) {
            this.evictedSites.get(sessionId)?.delete(siteKey);
        }
    }
}
//# sourceMappingURL=host-site-lru.js.map