/**
 * One long-lived `ssh` process per host that runs a POSIX `sh` request loop on the development
 * host. It replaces "one ssh process per file operation" (about 560 ms each) with one round trip
 * on an authenticated connection (about 70 ms), without ControlMaster, so Windows works the same.
 *
 * Wire format:
 *   host -> Desktop: `\x1eMCDC/hello\n` (the loop now reads stdin)
 *   Desktop -> host: `<nonce half> <nonce half>\n`
 *   host -> Desktop: `\x1eMCDC/<nonce>/ready\n`
 * then one request at a time:
 *   Desktop -> host: `<id> <single-line script>\n`
 *   host -> Desktop: `\x1eMCDC/<nonce>/<id>/start\n` <raw bytes> `\x1eMCDC/<nonce>/<id>/end:<status>\n`
 *
 * The nonce is random per channel and only travels over stdin, never in the remote command line
 * (visible to other users of the host in `ps`). It is printed from two variables, so neither a
 * verbatim shell echo nor file content can forge a frame. The nonce line is written only after
 * the hello marker, so a login shell in shell-stdin mode cannot read it ahead of `exec sh -c`.
 * Bytes are never text-decoded or base64-encoded.
 */
import { randomBytes } from "node:crypto";
import { SshRuntimeError, classifySshFailure } from "./errors.js";
const DEFAULT_IDLE_CLOSE_MS = 10 * 60000;
const DEFAULT_READY_TIMEOUT_MS = 30000;
const DEFAULT_REQUEST_IDLE_MS = 30000;
export class SshResidentChannel {
    constructor(options) {
        this.options = options;
        this.nonce = randomBytes(16).toString('hex');
        this.readyMarker = Buffer.from(`\x1eMCDC/${this.nonce}/ready\n`);
        this.helloMarker = Buffer.from('\x1eMCDC/hello\n');
        /** The nonce line was written for the current start (after the hello marker). */
        this.nonceSent = false;
        /** Bumped by every start and close, so a late callback of an older start changes nothing. */
        this.generation = 0;
        this.stateValue = 'idle';
        this.preamble = Buffer.alloc(0);
        this.preambleBytes = 0;
        this.stderrTail = '';
        this.queue = [];
        this.nextId = 1;
        /** Wall time of the last successful start, for diagnostics. */
        this.lastStartMs = null;
    }
    get state() {
        return this.stateValue;
    }
    /**
     * The `sh -c` program that runs on the host. It holds no secret: the nonce arrives as the first
     * stdin line after the hello marker. Exposed for tests that run it locally.
     */
    loopScript() {
        const frame = (suffix) => `printf '\\036MCDC/%s%s/${suffix}' "$mcode_a" "$mcode_b"`;
        return [
            `printf '\\036MCDC/hello\\n'`,
            'read -r mcode_a mcode_b || exit 1',
            frame('ready\\n'),
            `while IFS= read -r mcode_line; do mcode_id="\${mcode_line%% *}"; mcode_body="\${mcode_line#* }"; ${frame('%s/start\\n')} "$mcode_id"; ( eval "$mcode_body" ) </dev/null; mcode_status=$?; ${frame('%s/end:%s\\n')} "$mcode_id" "$mcode_status"; done`,
        ].join('; ');
    }
    request(script, options) {
        if (script.includes('\n') || script.includes('\r'))
            return Promise.reject(new Error('data_channel_script_multiline'));
        if (options.signal?.aborted)
            return Promise.reject(new SshRuntimeError('ssh_cancelled', 'SSH operation cancelled.'));
        if (this.stateValue === 'closed')
            this.stateValue = 'idle';
        return new Promise((resolve, reject) => {
            const request = {
                id: this.nextId++,
                script,
                options,
                resolve,
                reject,
                startedAt: 0,
                sent: false,
                draining: false,
                phase: 'start',
                held: Buffer.alloc(0),
                chunks: [],
                byteLength: 0,
                status: Buffer.alloc(0),
            };
            if (options.signal) {
                request.onAbort = () => this.abortRequest(request);
                options.signal.addEventListener('abort', request.onAbort, { once: true });
            }
            const priority = options.priority ?? 0;
            const index = this.queue.findIndex((queued) => (queued.options.priority ?? 0) < priority);
            if (index < 0)
                this.queue.push(request);
            else
                this.queue.splice(index, 0, request);
            this.clearIdleTimer();
            void this.pump();
        });
    }
    /** Stop the process and fail every pending request. A later request starts a new process. */
    close(reason = new SshRuntimeError('ssh_cancelled', 'SSH data channel closed.')) {
        this.clearIdleTimer();
        this.generation += 1;
        this.startAbort?.abort();
        this.onStartFailed?.(reason);
        const child = this.child;
        this.child = undefined;
        this.starting = undefined;
        this.stateValue = 'closed';
        const pending = [...(this.current ? [this.current] : []), ...this.queue.splice(0)];
        this.current = undefined;
        for (const request of pending) {
            if (request.draining) {
                if (request.timer)
                    clearTimeout(request.timer);
            }
            else
                this.settle(request, reason);
        }
        if (child) {
            child.stdout.removeAllListeners('data');
            child.stderr.removeAllListeners('data');
            void this.options.stop(child).catch(() => undefined);
        }
    }
    async pump() {
        if (this.current || this.queue.length === 0)
            return;
        const started = this.ensureStarted();
        const generation = this.generation;
        try {
            await started;
        }
        catch (error) {
            // A newer start (after a close and retry) must not be closed by this older failure.
            if (generation !== this.generation)
                return;
            const failure = error instanceof Error ? error : new Error(String(error));
            this.close(failure);
            return;
        }
        if (generation !== this.generation || !this.child || this.current)
            return;
        if (this.queue.length === 0) {
            // Every request was cancelled while starting; a soon-following one reuses the process,
            // otherwise the idle timer stops it.
            this.armIdleTimer();
            return;
        }
        const request = this.queue.shift();
        this.current = request;
        request.sent = true;
        request.startedAt = this.now();
        this.armRequestTimer(request);
        this.child.stdin.write(`${request.id} ${request.script}\n`);
    }
    ensureStarted() {
        if (this.stateValue === 'ready' && this.child)
            return Promise.resolve();
        if (this.starting)
            return this.starting;
        this.stateValue = 'starting';
        this.generation += 1;
        this.nonceSent = false;
        this.preamble = Buffer.alloc(0);
        this.preambleBytes = 0;
        this.stderrTail = '';
        const startedAt = this.now();
        const abort = new AbortController();
        this.startAbort = abort;
        const starting = new Promise((resolve, reject) => {
            const timer = setTimeout(() => fail(new SshRuntimeError('ssh_command_timeout', 'SSH data channel did not become ready.')), this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
            const done = () => {
                clearTimeout(timer);
                // A failure of an older start arrives late: the callbacks may belong to a newer one.
                if (this.onStartFailed !== fail)
                    return;
                this.onReady = undefined;
                this.onStartFailed = undefined;
            };
            const fail = (error) => {
                done();
                reject(error);
            };
            this.onReady = () => {
                done();
                this.lastStartMs = this.now() - startedAt;
                this.stateValue = 'ready';
                this.startAbort = undefined;
                resolve();
            };
            this.onStartFailed = fail;
            this.options
                .spawn(this.loopScript(), abort.signal)
                .then(({ child, input }) => {
                if (abort.signal.aborted) {
                    void this.options.stop(child).catch(() => undefined);
                    return;
                }
                this.child = child;
                child.stdout.on('data', (chunk) => this.onStdout(chunk));
                child.stderr.on('data', (chunk) => {
                    this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-8 * 1024);
                });
                child.stdin.on('error', () => undefined);
                // A late exit of a previous process must never close its replacement.
                child.once('error', (error) => {
                    if (this.child === child)
                        this.onExit(error);
                });
                child.once('close', () => {
                    if (this.child === child)
                        this.onExit();
                });
                if (input)
                    child.stdin.write(input);
            })
                .catch((error) => fail(error instanceof Error ? error : new Error(String(error))));
        }).finally(() => {
            if (this.starting === starting)
                this.starting = undefined;
        });
        this.starting = starting;
        return starting;
    }
    onExit(error) {
        const ready = this.stateValue === 'ready';
        const failure = error ??
            (ready
                ? new SshRuntimeError('runtime_connection_lost', 'SSH data channel ended.')
                : classifySshFailure(this.stderrTail, false));
        this.child = undefined;
        this.close(failure);
    }
    onStdout(chunk) {
        if (this.stateValue !== 'ready') {
            this.preamble = Buffer.concat([this.preamble, chunk]);
            const marker = this.nonceSent ? this.readyMarker : this.helloMarker;
            const index = this.preamble.indexOf(marker);
            if (index < 0) {
                const keep = marker.length - 1;
                this.preambleBytes += Math.max(0, this.preamble.length - keep);
                this.preamble = this.preamble.subarray(-keep);
                if (this.preambleBytes > (this.options.maxPreambleBytes ?? 64 * 1024))
                    this.close(new SshRuntimeError('ssh_channel_invalid', 'SSH preamble too large.'));
                return;
            }
            const rest = this.preamble.subarray(index + marker.length);
            this.preamble = Buffer.alloc(0);
            if (!this.nonceSent) {
                this.nonceSent = true;
                this.child?.stdin.write(`${this.nonce.slice(0, 16)} ${this.nonce.slice(16)}\n`);
                if (rest.length > 0)
                    this.onStdout(rest);
                return;
            }
            this.onReady?.();
            if (rest.length > 0)
                this.onStdout(rest);
            return;
        }
        const request = this.current;
        if (!request)
            return;
        try {
            this.accept(request, chunk);
        }
        catch (error) {
            this.close(error instanceof Error ? error : new Error(String(error)));
        }
    }
    accept(request, chunk) {
        this.armRequestTimer(request);
        let data = chunk;
        if (request.phase === 'start') {
            const marker = Buffer.from(`\x1eMCDC/${this.nonce}/${request.id}/start\n`);
            request.held = Buffer.concat([request.held, data]);
            const index = request.held.indexOf(marker);
            if (index < 0) {
                if (request.held.length > 64 * 1024)
                    throw new SshRuntimeError('ssh_channel_invalid', 'SSH data channel lost framing.');
                return;
            }
            data = request.held.subarray(index + marker.length);
            request.held = Buffer.alloc(0);
            request.phase = 'body';
        }
        if (request.phase === 'body') {
            const marker = Buffer.from(`\x1eMCDC/${this.nonce}/${request.id}/end:`);
            request.held = Buffer.concat([request.held, data]);
            const index = request.held.indexOf(marker);
            if (index < 0) {
                // Keep enough bytes back that a marker split across chunks is still found.
                const safe = request.held.length - (marker.length - 1);
                if (safe > 0) {
                    this.pushBody(request, request.held.subarray(0, safe));
                    request.held = request.held.subarray(safe);
                }
                return;
            }
            this.pushBody(request, request.held.subarray(0, index));
            data = request.held.subarray(index + marker.length);
            request.held = Buffer.alloc(0);
            request.phase = 'status';
        }
        request.status = Buffer.concat([request.status, data]);
        const newline = request.status.indexOf(10);
        if (newline < 0) {
            if (request.status.length > 4)
                throw new SshRuntimeError('ssh_channel_invalid', 'SSH data channel lost framing.');
            return;
        }
        const status = request.status.subarray(0, newline).toString('ascii');
        if (!/^\d{1,3}$/u.test(status))
            throw new SshRuntimeError('ssh_channel_invalid', 'SSH data channel lost framing.');
        const rest = request.status.subarray(newline + 1);
        this.current = undefined;
        if (request.draining) {
            if (request.timer)
                clearTimeout(request.timer);
        }
        else
            this.settle(request, undefined, {
                bytes: request.options.onChunk ? Buffer.alloc(0) : Buffer.concat(request.chunks),
                exitCode: Number(status),
                byteLength: request.byteLength,
                elapsedMs: this.now() - request.startedAt,
            });
        if (rest.length > 0)
            throw new SshRuntimeError('ssh_channel_invalid', 'SSH data channel sent stray output.');
        if (this.queue.length > 0)
            void this.pump();
        else
            this.armIdleTimer();
    }
    pushBody(request, bytes) {
        if (bytes.length === 0)
            return;
        request.byteLength += bytes.length;
        if (request.draining) {
            if (request.byteLength > request.options.maxBytes)
                throw new SshRuntimeError('ssh_channel_invalid', 'SSH data channel output too large.');
            return;
        }
        if (request.byteLength > request.options.maxBytes)
            throw new SshRuntimeError('ssh_channel_invalid', 'SSH data channel output too large.');
        if (request.options.onChunk)
            request.options.onChunk(Buffer.from(bytes));
        else
            request.chunks.push(Buffer.from(bytes));
    }
    abortRequest(request) {
        const queued = this.queue.indexOf(request);
        if (queued >= 0) {
            this.queue.splice(queued, 1);
            this.settle(request, new SshRuntimeError('ssh_cancelled', 'SSH operation cancelled.'));
            return;
        }
        if (this.current !== request || request.draining)
            return;
        const cancelled = new SshRuntimeError('ssh_cancelled', 'SSH operation cancelled.');
        const remaining = request.options.expectedBytes === undefined
            ? Number.POSITIVE_INFINITY
            : request.options.expectedBytes - request.byteLength;
        if (remaining > (this.options.maxDrainBytes ?? 2 * 1024 * 1024)) {
            // The remote subshell cannot be interrupted in-band; restart the channel for queued work.
            this.restartAfterAbortedCurrent(request, cancelled);
            return;
        }
        // Reject now so the caller is free; keep reading this request's frame to its end marker,
        // which keeps the next request aligned without a new ssh handshake.
        request.draining = true;
        request.chunks = [];
        if (request.onAbort)
            request.options.signal?.removeEventListener('abort', request.onAbort);
        request.reject(cancelled);
    }
    restartAfterAbortedCurrent(request, reason) {
        this.clearIdleTimer();
        this.generation += 1;
        this.startAbort?.abort();
        const child = this.child;
        this.child = undefined;
        this.starting = undefined;
        this.current = undefined;
        this.stateValue = 'idle';
        this.settle(request, reason);
        if (child) {
            child.stdout.removeAllListeners('data');
            child.stderr.removeAllListeners('data');
            void this.options.stop(child).catch(() => undefined);
        }
        if (this.queue.length > 0)
            void this.pump();
    }
    armRequestTimer(request) {
        if (request.timer)
            clearTimeout(request.timer);
        request.timer = setTimeout(() => {
            if (this.current === request)
                this.close(new SshRuntimeError('ssh_command_timeout', 'SSH data request timed out.'));
        }, request.options.idleTimeoutMs ?? DEFAULT_REQUEST_IDLE_MS);
    }
    settle(request, error, result) {
        if (request.timer)
            clearTimeout(request.timer);
        if (request.onAbort)
            request.options.signal?.removeEventListener('abort', request.onAbort);
        if (error)
            request.reject(error);
        else
            request.resolve(result);
    }
    armIdleTimer() {
        this.clearIdleTimer();
        this.idleTimer = setTimeout(() => {
            if (!this.current && this.queue.length === 0)
                this.close(new SshRuntimeError('ssh_cancelled', 'SSH data channel idle.'));
        }, this.options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS);
        this.idleTimer.unref?.();
    }
    clearIdleTimer() {
        if (this.idleTimer)
            clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
    }
    now() {
        return this.options.now?.() ?? performance.now();
    }
}

