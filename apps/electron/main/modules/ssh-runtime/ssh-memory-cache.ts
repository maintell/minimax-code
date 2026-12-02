/** Per-host budget of the in-memory read cache. */
export let SSH_MEMORY_CACHE_HOST_BUDGET_BYTES = 256 * 1024 * 1024;
/**
 * Bytes read over an SSH data channel, kept in Main's memory so reopening the same file does not
 * cross the link again. Nothing here is written to disk, which is why keys and credentials may
 * use it.
 *
 * Only content-addressed (`sha256:`) revisions are cached: the key then names the bytes, so a
 * hit can never be stale. A stat revision (size, mtime, inode) can stay the same across an
 * edit, so those reads always go to the host.
 *
 * Least recently used entries are evicted per host; one entry may use at most a quarter of the
 * host budget so a single large file cannot flush everything else.
 *
 * Bytes that a read keeps while it is still transferring count too: a read reserves its range
 * length up front (`reserveInFlight`) and keeps nothing when the range could never be stored or
 * all reads in flight together would exceed one host budget. The revision comes from the
 * Renderer, so this decision must not wait until the transfer has finished.
 */
export class SshMemoryReadCache {
    constructor(hostBudgetBytes = SSH_MEMORY_CACHE_HOST_BUDGET_BYTES) {
        this.hostBudgetBytes = hostBudgetBytes;
        this.hosts = new Map();
        this.inFlightBytes = 0;
    }
    static cacheable(revision) {
        return typeof revision === 'string' && /^sha256:[0-9a-f]{64}$/u.test(revision);
    }
    /** Largest entry `set` accepts. */
    get maxEntryBytes() {
        return this.hostBudgetBytes / 4;
    }
    /**
     * Reserve room to keep `bytes` while they transfer. false: the read must not keep its bytes.
     * Every successful reservation must be released with `releaseInFlight`.
     */
    reserveInFlight(bytes) {
        if (bytes <= 0 || bytes > this.maxEntryBytes)
            return false;
        if (this.inFlightBytes + bytes > this.hostBudgetBytes)
            return false;
        this.inFlightBytes += bytes;
        return true;
    }
    releaseInFlight(bytes) {
        this.inFlightBytes = Math.max(0, this.inFlightBytes - bytes);
    }
    get(host, key) {
        const hostCache = this.hosts.get(host);
        const parts = hostCache?.entries.get(key);
        if (!hostCache || !parts)
            return undefined;
        // Map order is recency order.
        hostCache.entries.delete(key);
        hostCache.entries.set(key, parts);
        return parts;
    }
    set(host, key, parts) {
        const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
        if (size === 0 || size > this.maxEntryBytes)
            return;
        let hostCache = this.hosts.get(host);
        if (!hostCache) {
            hostCache = { bytes: 0, entries: new Map() };
            this.hosts.set(host, hostCache);
        }
        const previous = hostCache.entries.get(key);
        if (previous) {
            hostCache.entries.delete(key);
            hostCache.bytes -= previous.reduce((sum, part) => sum + part.byteLength, 0);
        }
        hostCache.entries.set(key, [...parts]);
        hostCache.bytes += size;
        for (const [oldKey, oldParts] of hostCache.entries) {
            if (hostCache.bytes <= this.hostBudgetBytes)
                break;
            hostCache.entries.delete(oldKey);
            hostCache.bytes -= oldParts.reduce((sum, part) => sum + part.byteLength, 0);
        }
    }
    bytesFor(host) {
        return this.hosts.get(host)?.bytes ?? 0;
    }
    clearHost(host) {
        this.hosts.delete(host);
    }
    clear() {
        this.hosts.clear();
    }
}

