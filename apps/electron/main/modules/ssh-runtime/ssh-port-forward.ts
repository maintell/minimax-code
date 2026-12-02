/**
 * Network channel (N1): forwards a port on the SSH host's loopback interface to this machine,
 * so the in-app Browser and the system browser can open a dev server that runs on the host.
 *
 * - One `ssh -L 127.0.0.1:<internal>:localhost:<remote>` per host and remote port, reusing the
 *   connection's own authentication through SshExecutionService. Only loopback is bound.
 * - A caller may ask for a fixed local port (an OAuth redirect names its callback port). That is a
 *   separate forward; a port another program holds fails with `local_port_in_use`, never another
 *   port.
 * - Browsers connect to a second loopback port owned by Main, which relays to the ssh port. That
 *   relay is how Main knows a forward is still in use (an HMR socket can stay open for hours),
 *   so idle reclaim never cuts a page that is open.
 * - At most `maxPerHost` forwards per host, counting those still being set up; a new one first
 *   reclaims an idle one.
 * - Closing a host (or everything) also cancels forwards still being set up; a forward is only
 *   published after re-checking that its project, connection and identity are still current.
 * - Reclaimed when idle for `idleMs`, when the connection is disabled or its identity changes,
 *   when the host is released, and on shutdown.
 * - `ExitOnForwardFailure` only covers the local bind. A host that refuses forwarding (sshd
 *   `AllowTcpForwarding no`) still accepts on the local port and then closes each channel, so
 *   before publishing, one probe connection goes through the tunnel and the bounded stderr is
 *   read: `administratively prohibited` / `open failed` is `forward_denied`, `Connection refused`
 *   is `remote_port_not_listening`. Silence within the window keeps the forward (a slow link
 *   never turns into a false failure).
 */
import { createServer, connect } from "node:net";
import { sshProjectIdFromRuntimeId } from "@mavis/shared/desktop-runtime";
import { sshExecution } from "./ssh-execution.js";
import { stopOwnedSsh } from "./ssh-process.js";
export let SSH_PORT_FORWARD_IDLE_MS = 30 * 60 * 1000;
export let SSH_PORT_FORWARD_MAX_PER_HOST = 8;
const STDERR_LIMIT = 4096;
export class SshPortForwardRegistry {
    constructor(connections, projects, execution = sshExecution, options = {}) {
        this.connections = connections;
        this.projects = projects;
        this.execution = execution;
        this.forwards = new Map();
        this.opening = new Map();
        this.inflight = new Map();
        this.now = options.now ?? Date.now;
        this.idleMs = options.idleMs ?? SSH_PORT_FORWARD_IDLE_MS;
        this.maxPerHost = options.maxPerHost ?? SSH_PORT_FORWARD_MAX_PER_HOST;
        this.readyTimeoutMs = options.readyTimeoutMs ?? 15000;
        this.probeWindowMs = options.probeWindowMs ?? 1000;
        this.stop = options.stop ?? stopOwnedSsh;
    }
    async open(input) {
        const parsed = parseInput(input);
        if (!parsed)
            return failure('invalid_input');
        const project = this.projects.list().find((candidate) => candidate.id === parsed.projectId);
        if (!project)
            return failure('project_not_found');
        const key = forwardKey(project.host, parsed.remotePort, parsed.localPort);
        if (parsed.close) {
            const inflight = this.inflight.get(key);
            if (inflight)
                this.cancel(inflight);
            this.closeForward(key);
            return {
                success: true,
                localPort: parsed.localPort ?? parsed.remotePort,
                host: project.host,
            };
        }
        const connection = this.connections.get(project.host);
        if (!connection?.enabled) {
            this.closeHost(project.host);
            return failure('connection_disabled');
        }
        const revision = this.connections.getIdentityRevision(project.host);
        const existing = this.forwards.get(key);
        if (existing && !existing.closed && existing.revision === revision)
            return { success: true, localPort: existing.localPort, host: project.host };
        if (existing)
            this.closeForward(key);
        const pending = this.opening.get(key);
        if (pending)
            return pending;
        const opening = this.start(key, project.host, revision, connection.endpoint, parsed.remotePort, parsed.localPort);
        this.opening.set(key, opening);
        try {
            return await opening;
        }
        finally {
            this.opening.delete(key);
        }
    }
    /** Reclaim idle forwards and those whose connection went away or changed identity. */
    sweep() {
        const projectHosts = new Set(this.projects.list().map((project) => project.host));
        for (const [key, forward] of this.forwards) {
            const connection = this.connections.get(forward.host);
            const stale = !connection?.enabled ||
                !projectHosts.has(forward.host) ||
                this.connections.getIdentityRevision(forward.host) !== forward.revision;
            const idle = forward.idleSince !== null && this.now() - forward.idleSince >= this.idleMs;
            if (stale || idle)
                this.closeForward(key);
        }
    }
    closeHost(alias) {
        for (const [key, forward] of this.forwards)
            if (forward.host === alias)
                this.closeForward(key);
        for (const pending of this.inflight.values())
            if (pending.host === alias)
                this.cancel(pending);
    }
    closeAll() {
        for (const key of [...this.forwards.keys()])
            this.closeForward(key);
        for (const pending of this.inflight.values())
            this.cancel(pending);
    }
    /** Active forwards, for diagnostics and tests. */
    list() {
        return [...this.forwards.values()].map((forward) => ({
            host: forward.host,
            remotePort: forward.remotePort,
            localPort: forward.localPort,
            connections: forward.sockets.size,
        }));
    }
    async start(key, host, revision, endpoint, remotePort, fixedLocalPort) {
        if (!this.makeRoom(host))
            return failure('limit_reached');
        const pending = { host, cancelled: false };
        this.inflight.set(key, pending);
        let child;
        let server;
        try {
            // A fixed port that another program holds is reported before any ssh starts.
            if (fixedLocalPort !== undefined && !(await isLoopbackPortFree(fixedLocalPort))) {
                return failure(this.staleReason(host, revision, pending) ?? 'local_port_in_use');
            }
            if (pending.cancelled)
                throw new Error('cancelled');
            const internalPort = await freeLoopbackPort();
            const mode = await this.execution.selectMode(endpoint);
            const spawned = await this.execution.spawn(endpoint, mode, 'exec cat >/dev/null', {
                localForward: { localPort: internalPort, remotePort },
            });
            child = spawned.child;
            pending.child = child;
            // Track the child from spawn on: it can exit (or its stdin break) at any point before the
            // forward is published, and an `EPIPE` on stdin must never reach Main as an uncaught error.
            const exit = watchExit(child);
            if (pending.cancelled)
                throw new Error('cancelled');
            // Stdin stays open: the remote `cat` holds the session until Main closes it.
            if (spawned.input)
                child.stdin.write(spawned.input);
            child.stdout.resume();
            const stderr = collectStderr(child);
            await waitForListener(internalPort, this.readyTimeoutMs, exit);
            const refused = await probeTunnel(internalPort, stderr, this.probeWindowMs);
            if (refused) {
                void this.stop(child);
                return failure(this.staleReason(host, revision, pending) ?? refused);
            }
            const sockets = new Set();
            const forward = {
                host,
                remotePort,
                revision,
                localPort: 0,
                child,
                server: createServer(),
                sockets,
                idleSince: this.now(),
                closed: false,
            };
            server = forward.server;
            server.on('connection', (socket) => this.relay(forward, socket, internalPort));
            let localPort;
            try {
                localPort = await listenLoopback(server, fixedLocalPort ?? 0);
            }
            catch (error) {
                if (fixedLocalPort !== undefined && isAddressInUse(error)) {
                    server.close();
                    void this.stop(child);
                    return failure(this.staleReason(host, revision, pending) ?? 'local_port_in_use');
                }
                throw error;
            }
            const stale = this.staleReason(host, revision, pending);
            if (stale) {
                server.close();
                void this.stop(child);
                return failure(stale);
            }
            // ssh may have exited between the listener check and here; never publish a dead forward.
            if (exit.hasExited())
                throw new Error('ssh_exited');
            const ready = Object.assign(forward, { localPort });
            this.forwards.set(key, ready);
            void exit.exited.catch(() => {
                if (this.forwards.get(key) === ready)
                    this.closeForward(key);
            });
            return { success: true, localPort, host };
        }
        catch {
            server?.close();
            if (child)
                void this.stop(child);
            return failure(this.staleReason(host, revision, pending) ?? 'forward_failed');
        }
        finally {
            if (this.inflight.get(key) === pending)
                this.inflight.delete(key);
        }
    }
    /** Why a forward set up for `host` at `revision` may no longer be published, if it may not. */
    staleReason(host, revision, pending) {
        if (!this.projects.list().some((project) => project.host === host))
            return 'project_not_found';
        const connection = this.connections.get(host);
        if (!connection?.enabled)
            return 'connection_disabled';
        if (this.connections.getIdentityRevision(host) !== revision)
            return 'connection_disabled';
        if (pending.cancelled)
            return 'forward_failed';
        return null;
    }
    cancel(pending) {
        pending.cancelled = true;
        if (pending.child)
            void this.stop(pending.child);
    }
    relay(forward, socket, internalPort) {
        forward.sockets.add(socket);
        forward.idleSince = null;
        const upstream = connect({ host: '127.0.0.1', port: internalPort });
        socket.pipe(upstream);
        upstream.pipe(socket);
        const done = () => {
            socket.destroy();
            upstream.destroy();
            if (!forward.sockets.delete(socket))
                return;
            if (forward.sockets.size === 0)
                forward.idleSince = this.now();
        };
        socket.once('close', done);
        socket.once('error', done);
        upstream.once('close', done);
        upstream.once('error', done);
    }
    /** True when a new forward fits, reclaiming the longest-idle one if needed. */
    makeRoom(host) {
        const own = [...this.forwards.entries()].filter(([, forward]) => forward.host === host);
        const settingUp = [...this.inflight.values()].filter((pending) => pending.host === host).length;
        if (own.length + settingUp < this.maxPerHost)
            return true;
        const idle = own
            .filter(([, forward]) => forward.idleSince !== null)
            .sort(([, a], [, b]) => (a.idleSince ?? 0) - (b.idleSince ?? 0));
        const victim = idle[0];
        if (!victim)
            return false;
        this.closeForward(victim[0]);
        return true;
    }
    closeForward(key) {
        const forward = this.forwards.get(key);
        if (!forward)
            return;
        this.forwards.delete(key);
        forward.closed = true;
        for (const socket of forward.sockets)
            socket.destroy();
        forward.sockets.clear();
        forward.server.close();
        void this.stop(forward.child);
    }
}

/** A fixed-port forward (an OAuth callback) is its own forward, apart from the free-port one. */
function forwardKey(host, remotePort, localPort) {
    return localPort === undefined
        ? `${host}\0${remotePort}`
        : `${host}\0${remotePort}\0${localPort}`;
}
function isAddressInUse(error) {
    return error?.code === 'EADDRINUSE';
}
async function isLoopbackPortFree(port) {
    const probe = createServer();
    try {
        await listenLoopback(probe, port);
    }
    catch {
        return false;
    }
    await new Promise((resolve) => probe.close(() => resolve()));
    return true;
}
function failure(error) {
    return { success: false, error };
}
function isPort(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}
function parseInput(value) {
    if (!value || typeof value !== 'object')
        return null;
    const { runtimeId, remotePort, localPort, close } = value;
    if (typeof runtimeId !== 'string')
        return null;
    const projectId = sshProjectIdFromRuntimeId(runtimeId);
    if (!projectId)
        return null;
    if (!isPort(remotePort))
        return null;
    if (close !== undefined && typeof close !== 'boolean')
        return null;
    if (localPort === undefined) {
        return { projectId, remotePort, ...(close ? { close: true } : {}) };
    }
    if (!isPort(localPort))
        return null;
    return { projectId, remotePort, localPort, ...(close ? { close: true } : {}) };
}
function listenLoopback(server, port = 0) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            server.off('error', reject);
            const address = server.address();
            if (address && typeof address === 'object')
                resolve(address.port);
            else
                reject(new Error('no_address'));
        });
    });
}
/** A free loopback port for ssh to bind; ExitOnForwardFailure covers the rare race. */
async function freeLoopbackPort() {
    const probe = createServer();
    const port = await listenLoopback(probe);
    await new Promise((resolve) => probe.close(() => resolve()));
    return port;
}
/**
 * Watches an ssh child for the rest of its life. `exit` can precede `close` by a long time (stdio
 * still draining), so both count, as does an already-set exit code; a stdin `error` (EPIPE when
 * ssh died while Main wrote to it) counts as an exit too and is consumed here.
 */
function watchExit(child) {
    let done = false;
    let fail = () => undefined;
    const exited = new Promise((_resolve, reject) => {
        fail = reject;
    });
    // Callers race on it; an exit nobody waits for is not an unhandled rejection.
    exited.catch(() => undefined);
    const finish = (reason) => {
        if (done)
            return;
        done = true;
        fail(new Error(reason));
    };
    child.once('exit', () => finish('ssh_exited'));
    child.once('close', () => finish('ssh_exited'));
    child.once('error', () => finish('ssh_error'));
    child.stdin.on('error', () => finish('ssh_stdin_error'));
    const alreadyExited = () => (child.exitCode !== null && child.exitCode !== undefined) ||
        (child.signalCode !== null && child.signalCode !== undefined);
    if (alreadyExited())
        finish('ssh_exited');
    return {
        exited,
        hasExited: () => {
            if (!done && alreadyExited())
                finish('ssh_exited');
            return done;
        },
    };
}
/** Keeps the last {@link STDERR_LIMIT} characters ssh wrote to stderr. */
function collectStderr(child) {
    let text = '';
    child.stderr.on('data', (chunk) => {
        text = (text + chunk.toString()).slice(-STDERR_LIMIT);
    });
    return () => text;
}
/** What ssh said about a channel it could not open, if it said anything we know. */
export function classifyForwardStderr(text) {
    if (/administratively prohibited/iu.test(text))
        return 'forward_denied';
    if (/connection refused/iu.test(text))
        return 'remote_port_not_listening';
    if (/open failed/iu.test(text))
        return 'forward_denied';
    return null;
}
/**
 * Opens one connection through the tunnel and waits up to `windowMs` for ssh to report that the
 * channel was refused. A channel ssh opens stays quiet, so silence (or ssh exiting, which the
 * caller checks next) is not a failure. Nothing is written, so the remote server sees only a
 * connect and close.
 */
function probeTunnel(port, stderr, windowMs) {
    // The listener check already opened a channel; its refusal may be on stderr by now.
    const early = classifyForwardStderr(stderr());
    if (early)
        return Promise.resolve(early);
    return new Promise((resolve) => {
        let settled = false;
        const timers = [];
        const socket = connect({ host: '127.0.0.1', port });
        const finish = () => {
            if (settled)
                return;
            settled = true;
            for (const timer of timers)
                clearTimeout(timer);
            socket.destroy();
            resolve(classifyForwardStderr(stderr()));
        };
        const poll = () => {
            if (settled)
                return;
            if (classifyForwardStderr(stderr()))
                finish();
            else
                timers.push(setTimeout(poll, 25));
        };
        timers.push(setTimeout(finish, windowMs));
        // ssh closes the local socket right after a refused channel; its stderr line can trail it.
        const closedEarly = () => {
            timers.push(setTimeout(finish, Math.min(200, windowMs)));
        };
        socket.once('close', closedEarly);
        socket.once('error', () => undefined);
        poll();
    });
}
/** Resolves once the ssh-bound port accepts; rejects when ssh exits first or it times out. */
function waitForListener(port, timeoutMs, exit) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer;
        const finish = (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(deadline);
            if (error)
                reject(error);
            else
                resolve();
        };
        const deadline = setTimeout(() => finish(new Error('forward_timeout')), timeoutMs);
        exit.exited.catch((error) => finish(error));
        const attempt = () => {
            if (settled)
                return;
            const socket = connect({ host: '127.0.0.1', port });
            socket.once('connect', () => {
                socket.destroy();
                finish();
            });
            socket.once('error', () => {
                socket.destroy();
                timer = setTimeout(attempt, 150);
            });
        };
        attempt();
    });
}
