/**
 * Per-host scheduling on top of resident channels.
 *
 * - Interactive lane: stat, small reads and the first chunk of a preview, so the user never
 *   waits behind a bulk transfer chunk.
 * - Bulk lane (optional): the rest of large reads and background prefetch.
 * - Large reads are split into chunks sized from measured bandwidth (target ~0.4 s each), so
 *   priority changes and cancellation take effect between chunks, at most one chunk late.
 * - Optional pacing keeps bulk transfers below the measured bandwidth to leave headroom for the
 *   control channel (saves and Runtime requests), which shares the same network path. The budget
 *   belongs to the host's bulk lane, not to one read: concurrent reads take turns on the lane and
 *   every turn waits out the pause left by the previous one.
 * - `close()` is final: every request carries the plane's lifetime, so running reads stop at
 *   their next chunk or pause and no lane reopens, even for a request that was already on its way.
 *
 * Writes never go through these lanes: write-back is a Runtime operation (see v3.2 design).
 */
import { RemoteHostAdapter, RemoteFileError } from "./remote-host-adapter.js";
import { buildRealFileDigestScript, REMOTE_EXIT_CHANGED, parseRealFileDigestOutput } from "./remote-host-scripts.js";
import { SshRuntimeError } from "./errors.js";
const PRIORITY = { foreground: 20, edit: 10, background: 0 };
/**
 * OpenSSH `-C` runs zlib level 6, about 39 MB/s on one core of a typical host (measured, both
 * text and random data). Below this link speed compression never limits throughput: text moved
 * 1.4–1.55× faster at ~2–3 MiB/s and incompressible data took the same time. Above it, zlib
 * becomes the bottleneck, so a fast link stays uncompressed.
 */
export let BULK_COMPRESSION_BELOW_BYTES_PER_SECOND = 16 * 1024 * 1024;
const DEFAULT_BANDWIDTH = 2 * 1024 * 1024;
/** A digest prints nothing until the whole file (up to 2 GiB) was read on a possibly slow disk. */
const DIGEST_IDLE_TIMEOUT_MS = 5 * 60000;
function cancelled(message = 'SSH operation cancelled.') {
    return new SshRuntimeError('ssh_cancelled', message);
}
export class SshHostDataPlane {
    constructor(options) {
        this.options = options;
        this.bulkCompressed = null;
        /** Bytes per second, exponentially smoothed from real transfers. */
        this.bandwidth = DEFAULT_BANDWIDTH;
        this.closed = false;
        this.lifetime = new AbortController();
        /** Reads between start and finish; the bulk lane is only reopened while this is 0. */
        this.activeReads = 0;
        /** One bulk chunk at a time per host, so the pacing budget is shared by every read. */
        this.bulkBusy = false;
        this.bulkWaiters = [];
        /** `now()` before which the next bulk chunk must not start (pacing). */
        this.bulkFreeAt = 0;
    }
    get estimatedBandwidth() {
        return this.bandwidth;
    }
    /** Whether the open bulk lane uses ssh compression; null before it exists. */
    get bulkCompression() {
        return this.bulkCompressed;
    }
    chunkBytes() {
        const target = ((this.options.chunkTargetMs ?? 400) / 1000) * this.bandwidth;
        const min = this.options.minChunkBytes ?? 256 * 1024;
        const max = this.options.maxChunkBytes ?? 4 * 1024 * 1024;
        return Math.max(min, Math.min(max, Math.round(target / 65536) * 65536 || min));
    }
    interactive() {
        this.assertOpen();
        if (!this.interactiveAdapter) {
            // Interactive requests are small; compression would only add latency.
            this.interactiveChannel = this.options.createChannel('interactive', { compression: false });
            this.interactiveAdapter = new RemoteHostAdapter(this.withinLifetime(this.interactiveChannel), {
                host: this.options.host,
            });
        }
        return this.interactiveAdapter;
    }
    bulk() {
        if (this.options.bulkLane === false)
            return this.interactive();
        this.assertOpen();
        if (!this.bulkAdapter) {
            // From the bandwidth seen so far; `rebalanceBulkLane` revisits it between reads.
            const compression = this.options.bulkCompression !== false &&
                this.bandwidth < BULK_COMPRESSION_BELOW_BYTES_PER_SECOND;
            this.bulkCompressed = compression;
            this.bulkChannel = this.options.createChannel('bulk', { compression });
            this.bulkAdapter = new RemoteHostAdapter(this.withinLifetime(this.bulkChannel), {
                host: this.options.host,
            });
        }
        return this.bulkAdapter;
    }
    statMany(workspaceDir, paths, options = {}) {
        return this.interactive().statMany(workspaceDir, paths, options.signal, {
            priority: PRIORITY[options.priority ?? 'foreground'],
        });
    }
    /** Run a small read-only POSIX script on this host's resident interactive channel. */
    async requestInteractive(script, options = {}) {
        this.interactive();
        const channel = this.interactiveChannel;
        if (!channel)
            throw cancelled('SSH data plane closed.');
        const result = await this.withinLifetime(channel).request(script, {
            maxBytes: options.maxBytes ?? 64 * 1024,
            idleTimeoutMs: options.idleTimeoutMs ?? 10000,
            ...(options.signal ? { signal: options.signal } : {}),
        });
        if (result.exitCode !== 0)
            throw new RemoteFileError('failed');
        return { stdout: result.bytes.toString('utf8') };
    }
    /** Measure on the interactive lane and seed the bandwidth estimate. */
    async measure(signal) {
        const result = await this.interactive().measure({ signal });
        this.bandwidth = result.bandwidthBytesPerSecond;
        return result;
    }
    async readFile(workspaceDir, path, options = {}) {
        const startedAt = this.now();
        const priority = PRIORITY[options.priority ?? 'foreground'];
        const startOffset = options.startOffset ?? 0;
        if (!Number.isSafeInteger(startOffset) || startOffset < 0)
            throw new RemoteFileError('failed');
        this.assertOpen(options.signal);
        if (this.activeReads === 0)
            this.rebalanceBulkLane();
        this.activeReads += 1;
        try {
            let offset = startOffset;
            let fileSize = Number.POSITIVE_INFINITY;
            let chunks = 0;
            const limit = options.limitBytes ?? Number.POSITIVE_INFINITY;
            while (offset < Math.min(fileSize, limit)) {
                this.assertOpen(options.signal);
                const length = Math.min(this.chunkBytes(), limit - offset);
                // The first chunk answers on the interactive lane; the rest moves to the bulk lane.
                const bulkChunk = chunks > 0;
                const chunkPriority = bulkChunk ? Math.min(priority, PRIORITY.edit) : priority;
                if (bulkChunk)
                    await this.acquireBulk(chunkPriority, options.signal);
                let elapsed = 0;
                let result;
                try {
                    const lane = bulkChunk ? this.bulk() : this.interactive();
                    const chunkStart = this.now();
                    result = await lane.readRange(workspaceDir, path, offset, length, options.signal, {
                        priority: chunkPriority,
                    });
                    elapsed = this.now() - chunkStart;
                }
                finally {
                    if (bulkChunk)
                        this.releaseBulk(elapsed);
                }
                this.assertOpen();
                if (chunks === 0)
                    fileSize = result.fileSize;
                else if (options.allowGrowth ? result.fileSize < fileSize : result.fileSize !== fileSize)
                    throw new RemoteFileError('changed');
                this.observe(result.bytes.length, elapsed);
                await options.onChunk?.(result.bytes, offset, fileSize);
                offset += result.bytes.length;
                chunks += 1;
                if (result.bytes.length === 0)
                    break;
            }
            return {
                fileSize: Number.isFinite(fileSize) ? fileSize : 0,
                bytesRead: offset - startOffset,
                chunks,
                elapsedMs: this.now() - startedAt,
            };
        }
        finally {
            this.activeReads -= 1;
        }
    }
    /**
     * SHA-256 of the file behind `path`, read from the descriptor the host opened and bound to its
     * real path. On the bulk lane: this reads the whole file and would stall interactive requests.
     * With `prefixBytes`, only that many leading bytes are hashed (see `buildRealFileDigestScript`).
     */
    async digestRealFile(workspaceDir, path, signal, prefixBytes) {
        this.assertOpen(signal);
        this.activeReads += 1;
        try {
            await this.acquireBulk(PRIORITY.edit, signal);
            try {
                const adapter = this.bulk();
                const channel = this.options.bulkLane === false ? this.interactiveChannel : this.bulkChannel;
                if (!channel)
                    throw cancelled('SSH data plane closed.');
                const profile = await adapter.profile(signal);
                if (profile.hash === 'none')
                    throw new RemoteFileError('host_tool_missing');
                const result = await this.withinLifetime(channel).request(buildRealFileDigestScript(profile, workspaceDir, path, prefixBytes === undefined ? {} : { prefixBytes }), { maxBytes: 64 * 1024, idleTimeoutMs: DIGEST_IDLE_TIMEOUT_MS, signal });
                if (result.exitCode === REMOTE_EXIT_CHANGED)
                    throw new RemoteFileError('changed');
                if (result.exitCode !== 0)
                    throw new RemoteFileError('failed');
                return parseRealFileDigestOutput(result.bytes);
            }
            finally {
                this.releaseBulk(0);
            }
        }
        finally {
            this.activeReads -= 1;
        }
    }
    /** Final: pending and later operations fail with `ssh_cancelled` and no lane reopens. */
    close() {
        this.closed = true;
        this.lifetime.abort();
        for (const waiter of this.bulkWaiters.splice(0))
            waiter.reject(cancelled('SSH data plane closed.'));
        this.interactiveChannel?.close();
        this.bulkChannel?.close();
        this.interactiveChannel = this.bulkChannel = undefined;
        this.interactiveAdapter = this.bulkAdapter = undefined;
        this.bulkCompressed = null;
    }
    /**
     * The first estimate includes channel start-up and is often too low, so a fast link may start
     * compressed. Only while no read is running (closing the shared lane would cancel it), reopen
     * the bulk lane when the estimate has clearly crossed the threshold; half the threshold on the
     * way back avoids flapping.
     */
    rebalanceBulkLane() {
        if (!this.bulkChannel || this.bulkCompressed === null || this.options.bulkCompression === false)
            return;
        const wantOff = this.bulkCompressed && this.bandwidth >= BULK_COMPRESSION_BELOW_BYTES_PER_SECOND;
        const wantOn = !this.bulkCompressed && this.bandwidth < BULK_COMPRESSION_BELOW_BYTES_PER_SECOND / 2;
        if (!wantOff && !wantOn)
            return;
        this.bulkChannel.close();
        this.bulkChannel = undefined;
        this.bulkAdapter = undefined;
        this.bulkCompressed = null;
    }
    /**
     * Wait for this host's bulk lane, highest priority first, then for the pause the previous bulk
     * chunk left behind. The caller must `releaseBulk()` after its chunk.
     */
    async acquireBulk(priority, signal) {
        if (this.bulkBusy) {
            await new Promise((resolve, reject) => {
                const onAbort = () => {
                    const index = this.bulkWaiters.indexOf(waiter);
                    if (index >= 0)
                        this.bulkWaiters.splice(index, 1);
                    reject(cancelled());
                };
                const waiter = {
                    priority,
                    resolve: () => {
                        signal?.removeEventListener('abort', onAbort);
                        resolve();
                    },
                    reject: (error) => {
                        signal?.removeEventListener('abort', onAbort);
                        reject(error);
                    },
                };
                signal?.addEventListener('abort', onAbort, { once: true });
                const index = this.bulkWaiters.findIndex((queued) => queued.priority < priority);
                if (index < 0)
                    this.bulkWaiters.push(waiter);
                else
                    this.bulkWaiters.splice(index, 0, waiter);
            });
            // Ownership was handed over with `bulkBusy` still set.
        }
        this.bulkBusy = true;
        try {
            if (this.options.bulkPacing) {
                const pause = this.bulkFreeAt - this.now();
                if (pause > 1)
                    await this.pause(pause, signal);
            }
            this.assertOpen(signal);
        }
        catch (error) {
            this.releaseBulk(0);
            throw error;
        }
    }
    releaseBulk(elapsedMs) {
        const pacing = this.options.bulkPacing;
        // Spend at most `pacing` of the link: chunk time / (chunk time + pause) ≤ pacing.
        if (pacing && elapsedMs > 0)
            this.bulkFreeAt = this.now() + elapsedMs / pacing - elapsedMs;
        const next = this.bulkWaiters.shift();
        if (next)
            next.resolve();
        else
            this.bulkBusy = false;
    }
    /** A pacing pause that ends early, with `ssh_cancelled`, on cancellation or close. */
    pause(ms, signal) {
        return new Promise((resolve, reject) => {
            const signals = [this.lifetime.signal, ...(signal ? [signal] : [])];
            const cleanup = () => {
                for (const item of signals)
                    item.removeEventListener('abort', onAbort);
            };
            const onAbort = () => {
                cleanup();
                reject(cancelled());
            };
            if (signals.some((item) => item.aborted))
                return onAbort();
            for (const item of signals)
                item.addEventListener('abort', onAbort, { once: true });
            (this.options.sleep ?? defaultSleep)(ms).then(() => {
                cleanup();
                resolve();
            }, (error) => {
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            });
        });
    }
    /**
     * A channel restarts on its next request, so a request that got past `assertOpen` before the
     * plane closed (an adapter awaiting its cached profile) would leave a process nobody stops.
     */
    withinLifetime(channel) {
        const lifetime = this.lifetime.signal;
        return {
            request: (script, options) => channel.request(script, {
                ...options,
                signal: options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime,
            }),
        };
    }
    assertOpen(signal) {
        if (this.closed)
            throw cancelled('SSH data plane closed.');
        if (signal?.aborted)
            throw cancelled();
    }
    observe(bytes, elapsedMs) {
        // Small transfers are dominated by latency and say little about bandwidth.
        if (bytes < 128 * 1024 || elapsedMs <= 0)
            return;
        const sample = (bytes * 1000) / elapsedMs;
        this.bandwidth = Math.round(this.bandwidth * 0.7 + sample * 0.3);
    }
    now() {
        return this.options.now?.() ?? performance.now();
    }
}

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
