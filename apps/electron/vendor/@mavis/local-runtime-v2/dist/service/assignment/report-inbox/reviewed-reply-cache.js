/**
 * Bounded LRU cache of off-chain reviewed report replies.
 * Entries whose review is currently running (`reviewingKeys`) or whose batch is actively entering
 * `deliverReports` (`pinnedCounts`) are protected from eviction so `deliveredReport` never falls
 * back to an on-chain write-review gateway call while `serialized` holds the lane.
 */
export class ReviewedReplyCache {
    maxEntries;
    replies = new Map();
    reviewingKeys = new Map();
    pinnedCounts = new Map();
    failures = new Map();
    constructor(maxEntries) {
        this.maxEntries = maxEntries;
    }
    has(key) {
        return this.replies.has(key);
    }
    get(key) {
        const value = this.replies.get(key);
        if (value !== undefined) {
            this.replies.delete(key);
            this.replies.set(key, value);
        }
        return value;
    }
    remember(key, reviewed) {
        this.replies.delete(key);
        this.replies.set(key, reviewed);
        if (this.replies.size <= this.maxEntries)
            return;
        for (const candidate of this.replies.keys()) {
            if (candidate === key ||
                this.reviewingKeys.has(candidate) ||
                (this.pinnedCounts.get(candidate) ?? 0) > 0) {
                continue;
            }
            this.replies.delete(candidate);
            return;
        }
    }
    pinOne(key) {
        if (!this.replies.has(key))
            return () => undefined;
        // Touch LRU order and protect from concurrent off-chain eviction until delivery finishes.
        this.get(key);
        this.pinnedCounts.set(key, (this.pinnedCounts.get(key) ?? 0) + 1);
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            const next = (this.pinnedCounts.get(key) ?? 1) - 1;
            if (next <= 0)
                this.pinnedCounts.delete(key);
            else
                this.pinnedCounts.set(key, next);
        };
    }
    beginReview(key, dedupeKey) {
        const waiting = this.reviewingKeys.get(key);
        if (waiting) {
            waiting.add(dedupeKey);
            return undefined;
        }
        const dedupeKeys = new Set([dedupeKey]);
        this.reviewingKeys.set(key, dedupeKeys);
        return dedupeKeys;
    }
    finishReview(key) {
        this.reviewingKeys.delete(key);
    }
    recordFailure(key, error) {
        this.failures.set(key, error);
    }
    takeFailure(key) {
        if (!this.failures.has(key))
            return { found: false };
        const error = this.failures.get(key);
        this.failures.delete(key);
        return { found: true, error };
    }
}
//# sourceMappingURL=reviewed-reply-cache.js.map