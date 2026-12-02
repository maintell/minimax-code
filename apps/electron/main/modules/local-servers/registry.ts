import { extractLocalServerOrigins } from "./url-extractor";
import { LOCAL_DESKTOP_RUNTIME_ID } from "@mavis/shared/desktop-runtime";
const MAX_SERVERS_PER_SESSION = 20;
const PARTIAL_LINE_CAP = 2048;
const PROBE_CACHE_TTL_MS = 3000;
const PROBE_TIMEOUT_MS = 800;
/** A failed forward is not retried on every poll; each attempt may start an ssh process. */
const FORWARD_FAILURE_TTL_MS = 30000;
/**
 * Only the most recent SSH servers of a session are reached through a forward, so listing never
 * holds more forwards than a host allows (SSH_PORT_FORWARD_MAX_PER_HOST) for suggestions alone.
 */
const MAX_FORWARDED_PROBES_PER_SESSION = 4;
async function defaultProbe(origin) {
    try {
        // Any HTTP response (any status, including redirects) means something is
        // listening; only network-level failures count as offline.
        await fetch(origin, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'manual' });
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Per-session registry of dev server origins seen in terminal output.
 * Ingests raw PTY chunks (line-buffered per terminal so URLs split across
 * chunks still match) and probes liveness on demand with caching.
 *
 * A terminal on an SSH host prints that host's loopback. Its servers are recorded with their
 * Runtime and probed only through an SSH port forward; this machine's port with the same number
 * is a different server and is never probed or suggested for them. Without a forwarder (no SSH
 * support in this process) they are listed offline with the reason.
 */
export class LocalServerRegistry {
    constructor(options) {
        this.bySession = new Map();
        this.partialLines = new Map();
        this.probeCache = new Map();
        this.inFlightProbes = new Map();
        this.probe = options?.probe ?? defaultProbe;
        this.now = options?.now ?? Date.now;
        this.forward = options?.forward;
    }
    /** Installed by the SSH projects IPC once its port forwards exist; cleared on shutdown. */
    setForwarder(forward) {
        this.forward = forward;
        // A cached failure may only have meant "no forwarder yet".
        for (const [key, entry] of this.probeCache)
            if (entry.forwardError)
                this.probeCache.delete(key);
    }
    ingest(event) {
        // Missing provenance fails closed: an address cannot be placed on a machine.
        if (typeof event.runtimeId !== 'string' || !event.runtimeId)
            return;
        const sessionId = event.sessionId;
        if (!sessionId)
            return;
        const buffered = (this.partialLines.get(event.terminalId) ?? '') + event.data;
        const lines = buffered.split(/\r?\n/);
        // Only scan completed lines: a URL truncated at a chunk boundary
        // (e.g. "http://localhost:51" + "73") must not register a phantom port.
        const remainder = lines.pop() ?? '';
        this.partialLines.set(event.terminalId, remainder.slice(-PARTIAL_LINE_CAP));
        for (const origin of extractLocalServerOrigins(lines.join('\n'))) {
            this.record(sessionId, origin, event.runtimeId, event.terminalId);
        }
    }
    removeTerminal(terminalId) {
        this.partialLines.delete(terminalId);
    }
    async list(sessionId) {
        if (!sessionId)
            return [];
        const servers = this.bySession.get(sessionId);
        if (!servers || servers.size === 0)
            return [];
        const forwardedProbes = new Set(Array.from(servers.entries())
            .filter(([, seen]) => seen.runtimeId !== LOCAL_DESKTOP_RUNTIME_ID)
            .sort(([, a], [, b]) => b.lastSeenMs - a.lastSeenMs)
            .slice(0, MAX_FORWARDED_PROBES_PER_SESSION)
            .map(([key]) => key));
        const results = await Promise.all(Array.from(servers.entries()).map(async ([key, seen]) => {
            const local = seen.runtimeId === LOCAL_DESKTOP_RUNTIME_ID;
            const probed = local || forwardedProbes.has(key) ? await this.probeCached(key, seen) : { online: false };
            return {
                url: seen.origin,
                online: probed.online,
                lastSeenMs: seen.lastSeenMs,
                terminalId: seen.terminalId,
                ...(local ? {} : { runtimeId: seen.runtimeId }),
                ...(probed.forwardError ? { forwardError: probed.forwardError } : {}),
            };
        }));
        return results.sort((a, b) => a.online === b.online ? b.lastSeenMs - a.lastSeenMs : a.online ? -1 : 1);
    }
    record(sessionId, origin, runtimeId, terminalId) {
        let servers = this.bySession.get(sessionId);
        if (!servers) {
            servers = new Map();
            this.bySession.set(sessionId, servers);
        }
        servers.set(serverKey(runtimeId, origin), {
            origin,
            runtimeId,
            lastSeenMs: this.now(),
            terminalId,
        });
        if (servers.size > MAX_SERVERS_PER_SESSION) {
            let oldestKey = null;
            let oldestSeen = Infinity;
            for (const [key, value] of servers) {
                if (value.lastSeenMs < oldestSeen) {
                    oldestSeen = value.lastSeenMs;
                    oldestKey = key;
                }
            }
            if (oldestKey)
                servers.delete(oldestKey);
        }
    }
    probeCached(key, seen) {
        const cached = this.probeCache.get(key);
        const ttl = cached?.forwardError ? FORWARD_FAILURE_TTL_MS : PROBE_CACHE_TTL_MS;
        if (cached && this.now() - cached.checkedAtMs < ttl) {
            return Promise.resolve({
                online: cached.online,
                ...(cached.forwardError ? { forwardError: cached.forwardError } : {}),
            });
        }
        const inFlight = this.inFlightProbes.get(key);
        if (inFlight)
            return inFlight;
        const promise = this.probeServer(seen)
            .then((result) => {
            this.probeCache.set(key, { ...result, checkedAtMs: this.now() });
            return result;
        })
            .finally(() => {
            this.inFlightProbes.delete(key);
        });
        this.inFlightProbes.set(key, promise);
        return promise;
    }
    async probeServer(seen) {
        if (seen.runtimeId === LOCAL_DESKTOP_RUNTIME_ID)
            return { online: await this.probe(seen.origin) };
        if (!this.forward)
            return { online: false, forwardError: 'unavailable' };
        const url = new URL(seen.origin);
        const remotePort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
        let result;
        try {
            result = await this.forward(seen.runtimeId, remotePort);
        }
        catch {
            return { online: false, forwardError: 'forward_failed' };
        }
        if (!result.success)
            return { online: false, forwardError: result.error };
        url.hostname = '127.0.0.1';
        url.port = String(result.localPort);
        return { online: await this.probe(url.origin) };
    }
}

function serverKey(runtimeId, origin) {
    return `${runtimeId}\n${origin}`;
}
let registry = null;
export function getLocalServerRegistry() {
    if (!registry)
        registry = new LocalServerRegistry();
    return registry;
}
