function toAbortError(reason) {
    if (reason instanceof Error)
        return reason;
    return new Error(typeof reason === 'string' && reason ? reason : 'connector execution cancelled');
}
/**
 * Deduplicates retried request_id executions within a sliding TTL window so
 * transient network drops never cause duplicate WriteFile / ExecShell side effects.
 */
export class RequestDeduplicator {
    ttlMs;
    maxEntries;
    inFlight = new Map();
    settled = new Map();
    constructor(ttlMs = 5 * 60 * 1000, maxEntries = 2048) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
    }
    clear() {
        this.inFlight.clear();
        this.settled.clear();
    }
    async execute(requestId, work) {
        const now = Date.now();
        const cached = this.settled.get(requestId);
        if (cached && cached.expiresAt > now) {
            return { result: cached.value, deduplicated: true };
        }
        if (cached) {
            this.settled.delete(requestId);
        }
        const active = this.inFlight.get(requestId);
        if (active) {
            const value = await active;
            return { result: value, deduplicated: true };
        }
        const promise = (async () => {
            try {
                const value = await work();
                this.prune(Date.now());
                this.settled.set(requestId, { value, expiresAt: Date.now() + this.ttlMs });
                return value;
            }
            finally {
                this.inFlight.delete(requestId);
            }
        })();
        this.inFlight.set(requestId, promise);
        const value = await promise;
        return { result: value, deduplicated: false };
    }
    prune(now) {
        if (this.settled.size < this.maxEntries)
            return;
        for (const [k, v] of this.settled) {
            if (v.expiresAt <= now || this.settled.size >= this.maxEntries) {
                this.settled.delete(k);
            }
        }
    }
}
export class ConcurrencyLimiter {
    limit;
    active = 0;
    queue = [];
    constructor(limit) {
        this.limit = limit;
    }
    get inFlight() {
        return this.active;
    }
    get queued() {
        return this.queue.length;
    }
    cancelQueued(reason = new Error('connector command queue cancelled')) {
        const pending = this.queue.splice(0, this.queue.length);
        for (const waiter of pending) {
            waiter.reject(reason);
        }
    }
    async run(fn, signal) {
        await this.acquire(signal);
        try {
            if (signal?.aborted) {
                throw toAbortError(signal.reason);
            }
            return await fn();
        }
        finally {
            this.release();
        }
    }
    acquire(signal) {
        if (signal?.aborted) {
            return Promise.reject(toAbortError(signal.reason));
        }
        if (this.active < this.limit) {
            this.active += 1;
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                const idx = this.queue.indexOf(waiter);
                if (idx >= 0) {
                    this.queue.splice(idx, 1);
                    reject(toAbortError(signal?.reason));
                }
            };
            const cleanup = () => {
                signal?.removeEventListener('abort', onAbort);
            };
            const waiter = {
                grant: () => {
                    cleanup();
                    this.active += 1;
                    resolve();
                },
                reject: (err) => {
                    cleanup();
                    reject(err);
                },
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            this.queue.push(waiter);
        });
    }
    release() {
        this.active -= 1;
        const next = this.queue.shift();
        next?.grant();
    }
}
//# sourceMappingURL=idempotency.js.map