import { randomUUID } from "node:crypto";
import { isSafeBrokerRequestId, isNetworkProbeRequestMessage, isNetworkProbeOrigin, isNetworkProbeResultMessage } from "./control";
const DEFAULT_CLIENT_TIMEOUT_MS = 6000;
export class MainOwnedNetworkProbeBroker {
    constructor(options) {
        this.options = options;
        this.inFlightByOrigin = new Map();
    }
    handleMessage(target, value) {
        if (typeof value !== 'object' || value === null)
            return false;
        if (value.type !== 'network-probe-request')
            return false;
        const requestId = value.requestId;
        if (!isSafeBrokerRequestId(requestId))
            return true;
        if (!isNetworkProbeRequestMessage(value)) {
            this.postResult(target, requestId, undefined);
            return true;
        }
        void this.probeOrigin(value.origin).then((reachable) => {
            this.postResult(target, requestId, reachable);
        });
        return true;
    }
    probeOrigin(origin) {
        const probe = this.options.probeNetworkReachable;
        if (!probe)
            return Promise.resolve(undefined);
        const existing = this.inFlightByOrigin.get(origin);
        if (existing)
            return existing;
        const pending = Promise.resolve()
            .then(() => probe(origin))
            .then((reachable) => Boolean(reachable), () => false)
            .finally(() => {
            this.inFlightByOrigin.delete(origin);
        });
        this.inFlightByOrigin.set(origin, pending);
        return pending;
    }
    postResult(target, requestId, reachable) {
        const message = {
            type: 'network-probe-result',
            requestId,
            ...(reachable === undefined ? {} : { reachable }),
        };
        try {
            target.postMessage(message);
        }
        catch {
            // Utility exit raced probe result delivery.
        }
    }
}

export class UtilityNetworkProbeBrokerClient {
    constructor(options) {
        this.options = options;
        this.pending = new Map();
        this.inFlightByOrigin = new Map();
        this.closed = false;
    }
    probe(origin, signal) {
        if (this.closed || signal?.aborted || !isNetworkProbeOrigin(origin)) {
            return Promise.resolve(undefined);
        }
        let shared = this.inFlightByOrigin.get(origin);
        if (!shared) {
            shared = this.sendProbe(origin).finally(() => {
                this.inFlightByOrigin.delete(origin);
            });
            this.inFlightByOrigin.set(origin, shared);
        }
        if (!signal)
            return shared;
        return raceAbort(shared, signal);
    }
    handleMessage(value) {
        if (typeof value !== 'object' || value === null)
            return false;
        if (value.type !== 'network-probe-result')
            return false;
        const requestId = value.requestId;
        if (!isSafeBrokerRequestId(requestId))
            return true;
        const entry = this.pending.get(requestId);
        if (!entry)
            return true;
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.resolve(isNetworkProbeResultMessage(value) ? value.reachable : undefined);
        return true;
    }
    close() {
        this.closed = true;
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.resolve(undefined);
        }
        this.pending.clear();
        this.inFlightByOrigin.clear();
    }
    sendProbe(origin) {
        const requestId = (this.options.createRequestId ?? randomUUID)();
        const message = {
            type: 'network-probe-request',
            requestId,
            origin,
        };
        if (!isNetworkProbeRequestMessage(message) || this.pending.has(requestId)) {
            return Promise.resolve(undefined);
        }
        const timeoutMs = this.options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                resolve(undefined);
            }, timeoutMs);
            timer.unref?.();
            this.pending.set(requestId, { resolve, timer });
            try {
                this.options.postMessage(message);
            }
            catch {
                clearTimeout(timer);
                this.pending.delete(requestId);
                resolve(undefined);
            }
        });
    }
}

function raceAbort(pending, signal) {
    if (signal.aborted)
        return Promise.resolve(undefined);
    return new Promise((resolve) => {
        const onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        void pending.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        });
    });
}
