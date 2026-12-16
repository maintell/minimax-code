class SemanticReplayResultUnavailableError extends Error {
    identity;
    name = 'SemanticReplayResultUnavailableError';
    constructor(identity) {
        super(`Semantic replay result is no longer retained: ${identity}.`);
        this.identity = identity;
    }
}
/**
 * Process-local delivery replay registry. Settled identities are count
 * bounded and their resolved results can additionally be byte bounded.
 * In-flight entries are never evicted and may temporarily exceed either
 * limit. When a heavy result is released, its fingerprint tombstone remains
 * so an exact retry fails closed instead of repeating a durable mutation.
 */
export class SemanticReplayRegistry {
    maximum;
    options;
    entries = new Map();
    settlements = new WeakSet();
    retainedSettledBytes = 0;
    constructor(maximum, options) {
        this.maximum = maximum;
        this.options = options;
        if (!Number.isSafeInteger(maximum) || maximum <= 0) {
            throw new RangeError('Semantic replay capacity must be a finite positive integer.');
        }
        if (options &&
            (!Number.isSafeInteger(options.maximumSettledBytes) || options.maximumSettledBytes <= 0)) {
            throw new RangeError('Semantic replay byte capacity must be a finite positive integer.');
        }
    }
    run(request) {
        const existing = this.entries.get(request.identity);
        if (existing) {
            if (existing.fingerprint === request.fingerprint) {
                return (existing.execution ??
                    Promise.reject(new SemanticReplayResultUnavailableError(request.identity)));
            }
            const conflict = request.conflict();
            return request.handleConflict ? request.handleConflict(conflict) : Promise.reject(conflict);
        }
        const execution = request.execute();
        const replay = {
            fingerprint: request.fingerprint,
            execution,
            settled: false,
            retainedBytes: 0,
        };
        this.entries.set(request.identity, replay);
        this.settlements.add(this.trackSettlement(request.identity, replay, execution));
        this.trim();
        return execution;
    }
    async trackSettlement(identity, replay, execution) {
        try {
            const value = await execution;
            replay.settled = true;
            replay.retainedBytes = this.measureSettledBytes(value);
            this.retainedSettledBytes += replay.retainedBytes;
        }
        catch {
            // The original execution preserves and reports its rejection to the caller.
            if (this.entries.get(identity) === replay)
                this.delete(identity, replay);
        }
        finally {
            this.trim();
        }
    }
    measureSettledBytes(value) {
        if (!this.options)
            return 0;
        try {
            const measured = this.options.measureSettledBytes(value);
            return Number.isSafeInteger(measured) && measured >= 0
                ? measured
                : this.options.maximumSettledBytes + 1;
        }
        catch {
            return this.options.maximumSettledBytes + 1;
        }
    }
    trim() {
        this.evictSettledIdentities();
        this.releaseSettledResults();
    }
    /**
     * Evicts the oldest settled identities in insertion order, skipping in-flight ones. The
     * walk stops as soon as the count is back within capacity: copying every retained
     * identity first made each event at capacity cost O(maximum).
     */
    evictSettledIdentities() {
        if (this.entries.size <= this.maximum)
            return;
        for (const [identity, replay] of this.entries) {
            if (replay.settled)
                this.delete(identity, replay);
            if (this.entries.size <= this.maximum)
                return;
        }
    }
    /** Releases the oldest retained results, in insertion order, until they fit their budget. */
    releaseSettledResults() {
        const maximumSettledBytes = this.options?.maximumSettledBytes;
        if (maximumSettledBytes === undefined || this.retainedSettledBytes <= maximumSettledBytes) {
            return;
        }
        for (const replay of this.entries.values()) {
            if (!replay.settled || !replay.execution || replay.retainedBytes <= 0)
                continue;
            this.retainedSettledBytes -= replay.retainedBytes;
            replay.retainedBytes = 0;
            replay.execution = undefined;
            if (this.retainedSettledBytes <= maximumSettledBytes)
                return;
        }
    }
    delete(identity, replay) {
        if (this.entries.get(identity) !== replay)
            return;
        this.entries.delete(identity);
        this.retainedSettledBytes -= replay.retainedBytes;
    }
}
//# sourceMappingURL=semantic-replay-registry.js.map