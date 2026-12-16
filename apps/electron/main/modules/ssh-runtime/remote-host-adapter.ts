/**
 * The only place that turns data-plane operations into commands on a development host.
 *
 * Callers ask for an operation (stat these paths, read this range); the adapter probes the host
 * once per channel and picks the implementation that the host supports (GNU, BSD or BusyBox
 * tools today; a Runtime data API on newer MCode versions later). Compatibility logic lives here
 * and nowhere else.
 */
import { SshRuntimeError } from "./errors.js";
import { recordSshPerf } from "./perf.js";
import { buildProbeScript, parseProbeOutput, describeProfileTiers, MAX_STAT_PATHS, buildStatManyScript, parseStatManyOutput, buildReadRangeScript, parseReadRangeOutput, buildRealPathScript, parseRealPathOutput, buildPingScript, buildBandwidthScript, REMOTE_EXIT_NOT_FOUND, REMOTE_EXIT_DENIED, REMOTE_EXIT_NOT_FILE, REMOTE_EXIT_WORKSPACE_MISSING, REMOTE_EXIT_BROKEN_LINK } from "./remote-host-scripts.js";
export class RemoteFileError extends Error {
    constructor(code) {
        super(`Remote file operation failed: ${code}`);
        this.code = code;
        this.name = 'RemoteFileError';
    }
}

export let MAX_RANGE_BYTES = 16 * 1024 * 1024;
export class RemoteHostAdapter {
    constructor(channel, label) {
        this.channel = channel;
        this.label = label;
    }
    /** Probe once; a failed probe is retried on the next call. */
    profile(signal) {
        if (signal?.aborted) {
            return Promise.reject(new SshRuntimeError('ssh_cancelled', 'SSH operation cancelled.'));
        }
        if (!this.profilePromise) {
            this.profilePromise = this.run('probe', 'probe', buildProbeScript(), 64 * 1024).then((result) => {
                if (result.exitCode !== 0)
                    throw new RemoteFileError('failed');
                const profile = parseProbeOutput(result.bytes.toString('utf8'));
                recordSshPerf('data-channel.profile', {
                    host: this.label.host,
                    os: profile.os,
                    arch: profile.arch,
                    ...describeProfileTiers(profile),
                });
                return profile;
            });
            this.profilePromise.catch(() => {
                this.profilePromise = undefined;
            });
        }
        if (!signal)
            return this.profilePromise;
        const shared = this.profilePromise;
        return new Promise((resolve, reject) => {
            const onAbort = () => reject(new SshRuntimeError('ssh_cancelled', 'SSH operation cancelled.'));
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            shared.then((value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            }, (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
    }
    /** Forget the profile, e.g. after the channel restarted against a different host. */
    resetProfile() {
        this.profilePromise = undefined;
    }
    async statMany(workspaceDir, paths, signal, request = {}) {
        const profile = await this.profile(signal);
        const entries = [];
        for (let start = 0; start < paths.length; start += MAX_STAT_PATHS) {
            const batch = paths.slice(start, start + MAX_STAT_PATHS);
            const result = await this.run('statMany', profile.stat, buildStatManyScript(profile, workspaceDir, batch), 256 * 1024, signal, request);
            if (result.exitCode !== 0)
                throw this.exitError(result.exitCode);
            entries.push(...parseStatManyOutput(result.bytes.toString('utf8'), batch.length));
        }
        return entries;
    }
    async readRange(workspaceDir, path, offset, length, signal, request = {}) {
        if (length > MAX_RANGE_BYTES)
            throw new RemoteFileError('failed');
        const profile = await this.profile(signal);
        const result = await this.run('readRange', profile.range, buildReadRangeScript(profile, workspaceDir, path, offset, length),
        // The dd dialect reads up to one extra block on each side.
        length + 2 * 4096 + 256, signal, { ...request, expectedBytes: length + 64 });
        if (result.exitCode !== 0)
            throw this.exitError(result.exitCode);
        return parseReadRangeOutput(result.bytes, length);
    }
    /**
     * The real path of one regular file inside `workspaceDir`, after resolving every symbolic
     * link, so a caller can apply path rules (sensitive files) to what is actually read. Runs on
     * the host's own tools, so it does not depend on the MCode version installed there.
     */
    async resolveRealPath(workspaceDir, path, signal, request = {}) {
        const profile = await this.profile(signal);
        const result = await this.run('realPath', profile.resolve, buildRealPathScript(profile, workspaceDir, path),
        // Header plus the longest path the host may return.
        64 * 1024, signal, request);
        if (result.exitCode !== 0)
            throw this.exitError(result.exitCode);
        try {
            return parseRealPathOutput(result.bytes);
        }
        catch {
            throw new RemoteFileError('failed');
        }
    }
    /** Round-trip time (median of `samples`) and throughput of host-generated bytes. */
    async measure(options = {}) {
        const samples = options.samples ?? 5;
        const probeBytes = options.probeBytes ?? 1024 * 1024;
        const rtts = [];
        for (let index = 0; index < samples; index += 1) {
            const result = await this.run('ping', 'ping', buildPingScript(), 1024, options.signal);
            rtts.push(result.elapsedMs);
        }
        rtts.sort((a, b) => a - b);
        const rttMs = rtts[Math.floor(rtts.length / 2)] ?? 0;
        const result = await this.run('bandwidth', 'dd-zero', buildBandwidthScript(probeBytes), probeBytes + 1024, options.signal);
        if (result.exitCode !== 0 || result.byteLength !== probeBytes)
            throw new RemoteFileError('host_tool_missing');
        // Subtract one round trip so latency does not count as transfer time.
        const transferMs = Math.max(1, result.elapsedMs - rttMs);
        return {
            rttMs,
            bandwidthBytesPerSecond: Math.round((probeBytes * 1000) / transferMs),
            probeBytes,
        };
    }
    async run(op, tier, script, maxBytes, signal, request = {}) {
        try {
            const result = await this.channel.request(script, { ...request, maxBytes, signal });
            recordSshPerf('data-channel.request', {
                host: this.label.host,
                op,
                tier,
                bytes: result.byteLength,
                ms: Math.round(result.elapsedMs),
                exit: result.exitCode,
            });
            return result;
        }
        catch (error) {
            recordSshPerf('data-channel.request', {
                host: this.label.host,
                op,
                tier,
                outcome: error instanceof SshRuntimeError ? error.code : 'error',
            });
            throw error;
        }
    }
    exitError(exitCode) {
        switch (exitCode) {
            case REMOTE_EXIT_NOT_FOUND:
                return new RemoteFileError('not_found');
            case REMOTE_EXIT_DENIED:
                return new RemoteFileError('denied');
            case REMOTE_EXIT_NOT_FILE:
                return new RemoteFileError('not_file');
            case REMOTE_EXIT_WORKSPACE_MISSING:
                return new RemoteFileError('workspace_missing');
            case REMOTE_EXIT_BROKEN_LINK:
                return new RemoteFileError('broken_link');
            case 127:
                return new RemoteFileError('host_tool_missing');
            default:
                return new RemoteFileError('failed');
        }
    }
}

