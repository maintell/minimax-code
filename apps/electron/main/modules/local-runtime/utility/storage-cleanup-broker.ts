import { STORAGE_RETENTION_POLICY_NAMES, STORAGE_RETENTION_OUTCOMES } from "@mavis/shared/storage-cleanup";
import { randomUUID } from "node:crypto";
import { isSafeBrokerRequestId } from "./control";
const POLICIES = new Set(STORAGE_RETENTION_POLICY_NAMES);
function isReport(value) {
    if (!value || typeof value !== 'object')
        return false;
    const report = value;
    return (POLICIES.has(report.policy) &&
        STORAGE_RETENTION_OUTCOMES.includes(report.outcome) &&
        [report.deletedEntries, report.deletedBytes, report.durationMs].every((number) => typeof number === 'number' && Number.isFinite(number) && number >= 0));
}
function record(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
/** Only the current owner utility can use this channel; renderers have no access. */
export class MainOwnedStorageCleanupBroker {
    constructor(provider) {
        this.provider = provider;
        this.passes = new Map();
    }
    handleMessage(target, value) {
        if (!record(value) || value.type !== 'storage-cleanup-request')
            return false;
        const { requestId, method } = value;
        if (!isSafeBrokerRequestId(requestId))
            return true;
        const respond = (result, error) => {
            try {
                target.postMessage({ type: 'storage-cleanup-result', requestId, result, error });
            }
            catch {
                /* Owner exited. */
            }
        };
        if (!this.provider) {
            respond(undefined, 'storage_cleanup_unavailable');
            return true;
        }
        let passes = this.passes.get(target);
        if (!passes) {
            passes = new Set();
            this.passes.set(target, passes);
        }
        const ownerPasses = passes;
        let operation;
        if (method === 'begin' && (value.mode === 'manual' || value.mode === 'automatic')) {
            if (passes.size >= 4) {
                respond(undefined, 'storage_cleanup_busy');
                return true;
            }
            operation = this.provider.host.begin(value.mode).then((id) => {
                if (this.passes.get(target) !== ownerPasses) {
                    this.provider?.abandon(id);
                    throw new Error('storage_cleanup_owner_lost');
                }
                ownerPasses.add(id);
                return id;
            });
        }
        else if (method === 'complete' &&
            typeof value.id === 'string' &&
            passes.has(value.id) &&
            typeof value.cancelled === 'boolean') {
            const id = value.id;
            operation = this.provider.host
                .complete(id, value.cancelled)
                .finally(() => ownerPasses.delete(id));
        }
        else {
            respond(undefined, 'storage_cleanup_invalid_request');
            return true;
        }
        void operation.then((result) => respond(result), () => respond(undefined, 'storage_cleanup_failed'));
        return true;
    }
    releaseTarget(target) {
        for (const id of this.passes.get(target) ?? [])
            this.provider?.abandon(id);
        this.passes.delete(target);
    }
}

/** A bounded host call; no HTTP routing or remote foreground selection is involved. */
export class UtilityStorageCleanupClient {
    constructor(post) {
        this.post = post;
        this.closed = false;
        this.pending = new Map();
    }
    async begin(mode) {
        const result = await this.request({ method: 'begin', mode });
        if (typeof result !== 'string' || !isSafeBrokerRequestId(result))
            throw new Error('storage_cleanup_invalid_result');
        return result;
    }
    async complete(id, cancelled = false) {
        const result = await this.request({ method: 'complete', id, cancelled });
        if (Array.isArray(result) && result.length <= 32 && result.every(isReport))
            return result;
        throw new Error('storage_cleanup_invalid_result');
    }
    handleMessage(value) {
        if (!record(value) || value.type !== 'storage-cleanup-result')
            return false;
        if (typeof value.requestId !== 'string')
            return true;
        const pending = this.pending.get(value.requestId);
        if (!pending)
            return true;
        this.pending.delete(value.requestId);
        clearTimeout(pending.timer);
        if (typeof value.error === 'string')
            pending.reject(new Error(value.error));
        else
            pending.resolve(value.result);
        return true;
    }
    close() {
        this.closed = true;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('storage_cleanup_owner_lost'));
        }
        this.pending.clear();
    }
    request(input) {
        if (this.closed)
            return Promise.reject(new Error('storage_cleanup_owner_lost'));
        return new Promise((resolve, reject) => {
            const requestId = randomUUID();
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error('storage_cleanup_timeout'));
            }, 60000);
            timer.unref?.();
            this.pending.set(requestId, { resolve, reject, timer });
            try {
                this.post({ type: 'storage-cleanup-request', requestId, ...input });
            }
            catch (error) {
                this.pending.delete(requestId);
                clearTimeout(timer);
                reject(error);
            }
        });
    }
}

