import { randomUUID } from "node:crypto";
import { isSafeBrokerRequestId } from "./control";
const REQUEST_TYPE = 'plugin-appearance-request';
const RESULT_TYPE = 'plugin-appearance-result';
const CANCEL_TYPE = 'plugin-appearance-cancel';
const LIST_METHOD = 'appearance.list';
const REQUEST_TIMEOUT_MS = 30000;
export class PluginAppearanceBrokerError extends Error {
    constructor(code) {
        super(`plugin appearance ${code}`);
        this.code = code;
        this.name = 'PluginAppearanceBrokerError';
    }
}

/** Main side: every `appearance.list` is bound to the Utility generation that accepted it. */
export class MainPluginAppearanceClient {
    constructor() {
        this.pending = new Map();
    }
    list(target, signal) {
        if (signal?.aborted)
            return Promise.reject(new PluginAppearanceBrokerError('cancelled'));
        return new Promise((resolve, reject) => {
            const requestId = randomUUID();
            const abort = () => {
                if (!this.settle(requestId, new PluginAppearanceBrokerError('cancelled')))
                    return;
                try {
                    target.postMessage({ type: CANCEL_TYPE, requestId });
                }
                catch {
                    /* Runtime closed. */
                }
            };
            const timer = setTimeout(() => this.settle(requestId, new PluginAppearanceBrokerError('timeout')), REQUEST_TIMEOUT_MS);
            this.pending.set(requestId, {
                target,
                timer,
                resolve,
                reject,
                cleanup: () => signal?.removeEventListener('abort', abort),
            });
            signal?.addEventListener('abort', abort, { once: true });
            try {
                target.postMessage({ type: REQUEST_TYPE, requestId, method: LIST_METHOD });
            }
            catch {
                this.settle(requestId, new PluginAppearanceBrokerError('unavailable'));
            }
        });
    }
    handleMessage(target, raw) {
        if (!isRecord(raw) || raw.type !== RESULT_TYPE)
            return false;
        if (!isSafeBrokerRequestId(raw.requestId))
            return true;
        const pending = this.pending.get(raw.requestId);
        if (!pending || pending.target !== target)
            return true;
        if (raw.error !== undefined) {
            this.settle(raw.requestId, new PluginAppearanceBrokerError('failed'));
        }
        else if (!isPluginAppearanceList(raw.list)) {
            this.settle(raw.requestId, new PluginAppearanceBrokerError('invalid_result'));
        }
        else {
            this.settle(raw.requestId, undefined, raw.list);
        }
        return true;
    }
    releaseTarget(target) {
        for (const [requestId, pending] of this.pending) {
            if (pending.target === target) {
                this.settle(requestId, new PluginAppearanceBrokerError('unavailable'));
            }
        }
    }
    settle(requestId, error, list) {
        const pending = this.pending.get(requestId);
        if (!pending)
            return false;
        this.pending.delete(requestId);
        clearTimeout(pending.timer);
        pending.cleanup();
        if (error)
            pending.reject(error);
        else
            pending.resolve(list);
        return true;
    }
}

/** Utility side: answers `appearance.list` from the bound runtime application. */
export class UtilityPluginAppearanceServer {
    constructor(send) {
        this.send = send;
        this.cancelled = new Set();
    }
    bind(reader) {
        this.reader = reader;
    }
    close() {
        this.reader = undefined;
        this.cancelled.clear();
    }
    handleMessage(raw) {
        if (!isRecord(raw))
            return false;
        if (raw.type === CANCEL_TYPE) {
            if (isSafeBrokerRequestId(raw.requestId))
                this.cancelled.add(raw.requestId);
            return true;
        }
        if (raw.type !== REQUEST_TYPE)
            return false;
        if (!isSafeBrokerRequestId(raw.requestId))
            return true;
        const requestId = raw.requestId;
        const reader = this.reader;
        if (!reader || raw.method !== LIST_METHOD) {
            this.reply({ type: RESULT_TYPE, requestId, error: 'unavailable' });
            return true;
        }
        void reader.listPluginAppearance().then((list) => {
            if (this.cancelled.delete(requestId) || this.reader !== reader)
                return;
            this.reply({ type: RESULT_TYPE, requestId, list });
        }, () => {
            if (this.cancelled.delete(requestId) || this.reader !== reader)
                return;
            this.reply({ type: RESULT_TYPE, requestId, error: 'failed' });
        });
        return true;
    }
    reply(message) {
        try {
            this.send(message);
        }
        catch {
            /* Parent channel already closed. */
        }
    }
}

function isPluginAppearanceList(value) {
    return (isRecord(value) &&
        typeof value.revision === 'number' &&
        Number.isFinite(value.revision) &&
        Array.isArray(value.entries) &&
        value.entries.every(isPluginAppearanceEntry) &&
        (value.installedPluginKeys === undefined ||
            (Array.isArray(value.installedPluginKeys) &&
                value.installedPluginKeys.every((key) => typeof key === 'string'))));
}
function isPluginAppearanceEntry(value) {
    if (!isRecord(value))
        return false;
    const contribution = value.contribution;
    return (typeof value.pluginKey === 'string' &&
        typeof value.pluginName === 'string' &&
        (value.displayName === undefined || typeof value.displayName === 'string') &&
        typeof value.source === 'string' &&
        typeof value.enabled === 'boolean' &&
        typeof value.rootPath === 'string' &&
        typeof value.contentDigest === 'string' &&
        isRecord(contribution) &&
        Array.isArray(contribution.themes) &&
        Array.isArray(contribution.fonts) &&
        Array.isArray(contribution.pages) &&
        Array.isArray(contribution.settings));
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
