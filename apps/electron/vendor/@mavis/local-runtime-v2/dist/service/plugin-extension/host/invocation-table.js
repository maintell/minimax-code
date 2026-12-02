/**
 * The host stamps a numeric call id and full identity on each `ctx` call; the `ctx` services
 * resolve string call ids through this table. Entries live until the Invocation's signal aborts,
 * and store listeners registered here receive the `store-change` launches.
 */
export class HostInvocationTable {
    active = new Map();
    storeListeners = new Map();
    listenerSeq = 0;
    track(identity) {
        const callId = String(identity.callId);
        if (this.active.has(callId) || identity.signal.aborted)
            return callId;
        this.active.set(callId, {
            callId,
            kind: identity.kind,
            origin: originOf(identity, identity),
            signal: identity.signal,
        });
        identity.signal.addEventListener('abort', () => this.active.delete(callId), { once: true });
        return callId;
    }
    addStoreListener(listener) {
        this.listenerSeq += 1;
        this.storeListeners.set(this.listenerSeq, listener);
        return this.listenerSeq;
    }
    removeStoreListener(handle) {
        this.storeListeners.delete(handle);
    }
    lookup(callId) {
        const invocation = this.active.get(callId);
        return invocation ? { status: 'active', invocation } : { status: 'unknown' };
    }
    launch(request) {
        this.storeListeners.get(request.handle)?.({
            key: request.change.key,
            value: request.change.value,
        });
    }
}
function originOf(activation, site) {
    return {
        pluginId: activation.pluginId,
        source: activation.source,
        tier: activation.tier,
        artifactDigest: site.artifactDigest,
        activationId: activationIdOf(activation.sessionId, {
            pluginId: activation.pluginId,
            tier: activation.tier,
            source: activation.source,
            artifactDigest: site.artifactDigest,
        }),
        sessionId: activation.sessionId,
        slot: site.slot ?? '',
        key: site.key ?? '',
    };
}
/** One activation of a session: the same content under another tier or source is another. */
export function activationIdOf(sessionId, identity) {
    const { pluginId, tier, source, artifactDigest } = identity;
    return JSON.stringify([sessionId, pluginId, tier, source, artifactDigest]);
}
//# sourceMappingURL=invocation-table.js.map