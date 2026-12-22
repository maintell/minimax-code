import { ASSIGNMENT_EXECUTOR_FEATURE, } from './contracts.js';
import { mapPeerTransportError, PEER_RUNTIME_ERROR_CODES, PeerRuntimeError } from './errors.js';
import { createPeerDesktopServiceClient } from './transport.js';
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
function evictCachedPeer(cache, runtimeId, closeLease) {
    const entry = cache.get(runtimeId);
    if (!entry)
        return;
    cache.delete(runtimeId);
    try {
        entry.unsubscribeLost();
    }
    catch {
        // Best-effort cleanup.
    }
    if (closeLease) {
        try {
            entry.lease.close();
        }
        catch {
            // Best-effort cleanup.
        }
    }
}
function verifiedConnection(entry, expectedClient, runtimeId) {
    if (entry?.client !== expectedClient) {
        throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, 'SSH connection changed', {
            runtimeId,
        });
    }
    return entry.lease.connectionId;
}
export function createPeerRuntimeRegistry(host, options = {}) {
    const nowMs = options.nowMs ?? (() => Date.now());
    const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    const makeClient = options.createClient ??
        ((lease, runtimeId) => createPeerDesktopServiceClient(lease.link, runtimeId));
    const cache = new Map();
    const inflight = new Map();
    const backoffs = new Map();
    const changeListeners = new Set();
    let closed = false;
    const evict = (runtimeId, closeLease) => evictCachedPeer(cache, runtimeId, closeLease);
    const unsubscribeHostChanged = host
        ? host.onChanged((runtimeIds) => {
            if (closed)
                return;
            for (const runtimeId of runtimeIds) {
                backoffs.delete(runtimeId);
            }
            for (const listener of [...changeListeners]) {
                try {
                    listener(runtimeIds);
                }
                catch {
                    // Isolate observer errors.
                }
            }
        })
        : undefined;
    const assertHost = (runtimeId) => {
        if (!host) {
            throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNSUPPORTED_HOST, 'Peer SSH runtimes are only available inside the Electron Desktop host.', { ...(runtimeId !== undefined ? { runtimeId } : {}) });
        }
        return host;
    };
    const recordOpenFailure = (runtimeId) => {
        const previous = backoffs.get(runtimeId);
        const failures = (previous?.failures ?? 0) + 1;
        const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (failures - 1));
        backoffs.set(runtimeId, { failures, retryAfterMs: nowMs() + delay });
    };
    return {
        async list() {
            if (!host)
                return [];
            return host.list();
        },
        async client(runtimeId, openOptions) {
            const peerHost = assertHost(runtimeId);
            if (closed) {
                throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, 'Peer runtime registry is closed.', { runtimeId });
            }
            const cached = cache.get(runtimeId);
            if (cached)
                return cached.client;
            const existing = inflight.get(runtimeId);
            if (existing)
                return existing;
            const backoff = backoffs.get(runtimeId);
            if (!openOptions?.connectIfEnabled && backoff && nowMs() < backoff.retryAfterMs) {
                throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, `SSH peer runtime ${runtimeId} is backing off before retry.`, { runtimeId });
            }
            const opening = (async () => {
                let lease;
                try {
                    lease = await peerHost.open(runtimeId, undefined, openOptions);
                }
                catch (error) {
                    recordOpenFailure(runtimeId);
                    throw mapPeerTransportError(error, runtimeId);
                }
                if (closed) {
                    try {
                        lease.close();
                    }
                    catch {
                        // Ignore close errors after registry shutdown.
                    }
                    throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, 'Peer runtime registry is closed.', { runtimeId });
                }
                backoffs.delete(runtimeId);
                const client = makeClient(lease, runtimeId);
                let entry;
                let alreadyLost = false;
                const unsubscribeLost = lease.link.subscribeLost(() => {
                    alreadyLost = true;
                    if (entry && cache.get(runtimeId) === entry) {
                        evict(runtimeId, false);
                    }
                });
                if (alreadyLost) {
                    unsubscribeLost();
                    recordOpenFailure(runtimeId);
                    throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, `SSH peer runtime ${runtimeId} port closed immediately.`, { runtimeId });
                }
                entry = { lease, client, unsubscribeLost };
                cache.set(runtimeId, entry);
                return client;
            })();
            inflight.set(runtimeId, opening);
            try {
                return await opening;
            }
            finally {
                if (inflight.get(runtimeId) === opening) {
                    inflight.delete(runtimeId);
                }
            }
        },
        async require(runtimeId, feature, openOptions) {
            const peerHost = assertHost(runtimeId);
            let runtimes = await peerHost.list();
            let target = runtimes.find((item) => item.runtimeId === runtimeId);
            if (target &&
                !target.connected &&
                target.state !== 'disabled' &&
                openOptions?.connectIfEnabled === true) {
                await this.client(runtimeId, { connectIfEnabled: true });
                runtimes = await peerHost.list();
                target = runtimes.find((item) => item.runtimeId === runtimeId);
            }
            if (!target || !target.connected) {
                throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.UNAVAILABLE, `SSH peer runtime ${runtimeId} is not connected.`, { runtimeId });
            }
            if (!target.features.includes(feature)) {
                throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.OUTDATED, `SSH peer runtime ${runtimeId} does not declare ${feature}; upgrade MCode on the SSH host.`, { runtimeId });
            }
            return target;
        },
        async upload(runtimeId, localPath, signal, expectedClient) {
            const peerHost = assertHost(runtimeId);
            try {
                if (!expectedClient)
                    return await peerHost.upload(runtimeId, localPath, signal);
                const connectionId = verifiedConnection(cache.get(runtimeId), expectedClient, runtimeId);
                return await peerHost.upload(runtimeId, localPath, signal, connectionId);
            }
            catch (error) {
                if (error instanceof PeerRuntimeError)
                    throw error;
                throw new PeerRuntimeError(PEER_RUNTIME_ERROR_CODES.ATTACHMENT_UPLOAD_FAILED, error instanceof Error ? error.message : String(error), { runtimeId, cause: error });
            }
        },
        onChanged(listener) {
            changeListeners.add(listener);
            return () => {
                changeListeners.delete(listener);
            };
        },
        close() {
            if (closed)
                return;
            closed = true;
            unsubscribeHostChanged?.();
            for (const runtimeId of [...cache.keys()]) {
                evict(runtimeId, true);
            }
            inflight.clear();
            backoffs.clear();
            changeListeners.clear();
        },
    };
}
//# sourceMappingURL=initialize.js.map