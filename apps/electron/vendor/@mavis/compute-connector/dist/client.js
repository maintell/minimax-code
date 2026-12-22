import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { ConnectorCommandDispatcher } from './dispatcher.js';
import { ConcurrencyLimiter, RequestDeduplicator } from './idempotency.js';
import { ConnectorMetricsCollector } from './metrics.js';
import { detectPathStyle } from './path-guard.js';
import { DEFAULT_CONNECTOR_CAPABILITIES, } from './types.js';
export const WS_FRAME_TYPES = {
    HELLO: 'ctrl.hello',
    PING: 'ctrl.ping',
    PONG: 'ctrl.pong',
    DISCONNECT_REASON: 'ctrl.disconnect_reason',
    CMD_INVOKE: 'cmd.invoke',
    CMD_RESULT: 'cmd.result',
};
class BizStatusError extends Error {
    statusCode;
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
        this.name = 'BizStatusError';
    }
}
function isLoopbackHost(hostname) {
    const h = hostname
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/gu, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}
/** Enforce TLS (wss://) for every non-loopback host to prevent MITM plaintext ws:// downgrade. */
export function assertSecureConnectorWsUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        throw new Error('invalid compute connector ws_url');
    }
    if (parsed.protocol === 'wss:') {
        return parsed;
    }
    if (parsed.protocol === 'ws:' && isLoopbackHost(parsed.hostname)) {
        return parsed;
    }
    throw new Error(`insecure compute connector ws_url rejected: expected wss:// for non-loopback host "${parsed.hostname}"`);
}
class WsHandshakeHttpError extends Error {
    statusCode;
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
        this.name = 'WsHandshakeHttpError';
    }
}
const MAX_DRAINING_TICKET_REUSE_ATTEMPTS = 4;
const GRACEFUL_CLOSE_FLUSH_TIMEOUT_MS = 450;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_PAUSED_POLL_INTERVAL_MS = 15_000;
const DEFAULT_WS_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_BACKOFF_MS = 15_000;
const CLOSE_CODE_NORMAL = 1000;
const CLOSE_CODE_GOING_AWAY = 1001;
const CLOSE_CODE_SUPERSEDED = 4000;
const STATUS_CONNECTOR_DISABLED = 1_406_010_441;
const STATUS_ENV_NOT_FOUND = 1_406_010_451;
export class ComputeConnectorClient {
    options;
    settings;
    envId;
    phase;
    lastSeenAtMs;
    lastError;
    running = false;
    loopGeneration = 0;
    activeSocket = null;
    heartbeatTimer = null;
    fetchAbortController = null;
    executionAbortController = new AbortController();
    pendingLocalDisable = null;
    dispatcher;
    deduplicator = new RequestDeduplicator();
    limiter;
    metrics = new ConnectorMetricsCollector();
    listeners = new Set();
    fetchImpl;
    logger;
    wsMaxPayloadBytes;
    constructor(options) {
        this.options = options;
        this.settings = { ...options.initialSettings };
        this.envId = options.initialSettings.envId?.trim() || undefined;
        this.phase = this.settings.enabled ? 'disconnected' : 'disabled';
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
        this.logger = options.logger ?? {
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
        };
        this.wsMaxPayloadBytes = options.wsMaxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES;
        this.limiter = new ConcurrencyLimiter(options.maxConcurrentCommands ?? 32);
        this.dispatcher = new ConnectorCommandDispatcher({
            getWorkspaceRoot: () => this.settings.workspaceRoot,
            fetchImpl: this.fetchImpl,
            ...(options.killEscalationMs !== undefined
                ? { killEscalationMs: options.killEscalationMs }
                : {}),
            ...(options.extraPathDirs ? { extraPathDirs: options.extraPathDirs } : {}),
            ...(options.macosSandboxProfile ? { macosSandboxProfile: options.macosSandboxProfile } : {}),
            ...(options.trashDir ? { trashDir: options.trashDir } : {}),
            ...(options.computeDataDir ? { computeDataDir: options.computeDataDir } : {}),
            ...(options.initialSettings.capabilities
                ? { capabilities: options.initialSettings.capabilities }
                : {}),
            onJobSettled: () => this.emit(),
        });
    }
    getCapabilities() {
        return { ...DEFAULT_CONNECTOR_CAPABILITIES, ...(this.settings.capabilities ?? {}) };
    }
    async resolveRecentWorkspaces() {
        const raw = [];
        if (this.options.collectRecentWorkspaces) {
            try {
                const collected = await this.options.collectRecentWorkspaces();
                if (Array.isArray(collected))
                    raw.push(...collected);
            }
            catch {
                // ignore collection error
            }
        }
        if (this.settings.recentWorkspaces?.length) {
            raw.push(...this.settings.recentWorkspaces);
        }
        const seen = new Set();
        const deduped = [];
        for (const item of raw) {
            const p = item?.path?.trim();
            if (!p)
                continue;
            const key = process.platform === 'win32' ? p.toLowerCase() : p;
            if (seen.has(key))
                continue;
            seen.add(key);
            const parts = p.split(/[\\/]+/).filter(Boolean);
            deduped.push({
                path: p,
                name: item.name?.trim() || parts[parts.length - 1] || p,
                ...(item.last_opened_at_ms !== undefined
                    ? { last_opened_at_ms: item.last_opened_at_ms }
                    : {}),
            });
            if (deduped.length >= 20)
                break;
        }
        this.settings.recentWorkspaces = deduped;
        return deduped;
    }
    getStatus() {
        const pathStyle = detectPathStyle();
        const effectiveName = this.settings.customName?.trim() || this.settings.defaultName;
        return {
            ...(this.envId ? { envId: this.envId } : {}),
            deviceId: this.settings.deviceId,
            name: effectiveName,
            defaultName: this.settings.defaultName,
            ...(this.settings.customName?.trim() ? { customName: this.settings.customName.trim() } : {}),
            enabled: this.settings.enabled,
            phase: this.phase,
            online: this.phase === 'online',
            workspaceRoot: this.settings.workspaceRoot,
            osPlatform: process.platform,
            arch: process.arch,
            pathStyle,
            ...(this.lastSeenAtMs !== undefined ? { lastSeenAtMs: this.lastSeenAtMs } : {}),
            ...(this.lastError ? { lastError: this.lastError } : {}),
            ...(this.settings.recentWorkspaces
                ? { recentWorkspaces: this.settings.recentWorkspaces }
                : {}),
            activeWorkCount: this.metrics.snapshot().inFlightCommands + this.dispatcher.getActiveJobCount(),
            capabilities: this.getCapabilities(),
            metrics: this.metrics.snapshot(),
        };
    }
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    async start() {
        if (this.running)
            return;
        this.running = true;
        if (!this.settings.enabled) {
            this.setPhase('disabled');
            this.kickPausedWatch();
            return;
        }
        this.kickLoop();
    }
    cancelActiveExecutions(reason) {
        this.executionAbortController.abort(new Error(reason));
        this.executionAbortController = new AbortController();
        this.limiter.cancelQueued(new Error(reason));
        this.deduplicator.clear();
        this.dispatcher.stopAllJobs(reason);
    }
    async stop() {
        this.running = false;
        this.loopGeneration += 1;
        this.stopHeartbeatTimer();
        this.fetchAbortController?.abort();
        this.fetchAbortController = null;
        this.cancelActiveExecutions('client stopped');
        await this.closeActiveSocketGracefully(CLOSE_CODE_NORMAL, 'client_stop');
        this.setPhase(this.settings.enabled ? 'disconnected' : 'disabled');
    }
    async updateSettings(patch) {
        if (patch.unregister) {
            return this.disconnectAndUnregister({ skipCloudDelete: patch.fromCloudSync === true });
        }
        if (patch.envId?.trim()) {
            this.envId = patch.envId.trim();
        }
        const prevEnabled = this.settings.enabled;
        this.applySettingsPatch(patch);
        if (this.settings.enabled) {
            this.pendingLocalDisable = null;
        }
        if (prevEnabled && !this.settings.enabled) {
            this.loopGeneration += 1;
            this.stopHeartbeatTimer();
            this.fetchAbortController?.abort();
            this.fetchAbortController = null;
            this.cancelActiveExecutions('connector disabled');
            await this.closeActiveSocketGracefully(CLOSE_CODE_NORMAL, 'connector_disabled');
            this.setPhase('disabled');
            if (this.envId && !patch.fromCloudSync) {
                this.pendingLocalDisable = 'disable';
                try {
                    const synced = await this.syncSettingsToCloud({ ...patch, enabled: false }, false);
                    if (synced && !this.settings.enabled && this.pendingLocalDisable === 'disable') {
                        this.pendingLocalDisable = null;
                    }
                }
                catch (err) {
                    this.logger.warn(`[compute-connector] sync disable warning: ${err.message}`);
                }
            }
            this.kickPausedWatch();
            return this.getStatus();
        }
        if (!patch.fromCloudSync && (this.settings.enabled || this.envId)) {
            await this.syncSettingsToCloud(patch, this.settings.enabled).catch((err) => {
                this.logger.warn(`[compute-connector] sync settings warning: ${err.message}`);
            });
        }
        if (!prevEnabled && this.settings.enabled && this.running) {
            this.kickLoop();
        }
        else {
            this.emit();
        }
        return this.getStatus();
    }
    /** Immediately probe/reconnect after OS sleep/wake without clearing envId or cancelling background jobs. */
    notifySystemResumed() {
        if (!this.running)
            return;
        if (this.settings.enabled) {
            this.logger.info('[compute-connector] system resumed from sleep; triggering immediate reconnect');
            this.kickLoop();
            return;
        }
        if (this.envId) {
            this.kickPausedWatch();
        }
    }
    /** Force a fresh registration/reconnect (e.g. on account login or swimlane change). */
    notifyAuthOrLaneChanged() {
        this.pendingLocalDisable = null;
        this.envId = undefined;
        this.loopGeneration += 1;
        this.stopHeartbeatTimer();
        this.fetchAbortController?.abort();
        this.fetchAbortController = null;
        this.closeActiveSocket(CLOSE_CODE_NORMAL, 'auth_or_lane_changed');
        this.cancelActiveExecutions('auth or lane changed');
        if (!this.running || !this.settings.enabled)
            return;
        this.kickLoop();
    }
    async disconnectAndUnregister(opts) {
        const targetEnvId = this.envId;
        this.settings.enabled = false;
        this.loopGeneration += 1;
        this.stopHeartbeatTimer();
        this.fetchAbortController?.abort();
        this.fetchAbortController = null;
        this.cancelActiveExecutions('connector unregistered');
        await this.closeActiveSocketGracefully(CLOSE_CODE_NORMAL, 'connector_unregistered');
        if (targetEnvId && !opts?.skipCloudDelete) {
            try {
                const auth = await this.options.getAuthContext();
                if (!auth.accessToken || !auth.baseUrl) {
                    throw new Error('missing auth context while deleting compute connector');
                }
                await this.fetchJson(auth, `/minimax-cloud/api/v1/compute-envs/${encodeURIComponent(targetEnvId)}`, 'DELETE', {}, 10_000);
            }
            catch (err) {
                const isNotFound = (err instanceof BizStatusError && err.statusCode === STATUS_ENV_NOT_FOUND) ||
                    /HTTP 404\b/u.test(err?.message ?? '');
                if (!isNotFound) {
                    this.envId = targetEnvId;
                    this.pendingLocalDisable = 'unregister';
                    this.setPhase('disabled');
                    this.kickPausedWatch();
                    throw err;
                }
            }
        }
        this.pendingLocalDisable = null;
        this.envId = undefined;
        this.setPhase('disabled');
        return this.getStatus();
    }
    applySettingsPatch(patch) {
        if (patch.defaultName !== undefined && patch.defaultName.trim()) {
            this.settings.defaultName = patch.defaultName.trim();
        }
        if (patch.resetToDefaultName) {
            this.settings.customName = undefined;
        }
        else if (patch.customName !== undefined) {
            const trimmed = patch.customName?.trim();
            this.settings.customName = trimmed || undefined;
        }
        if (patch.workspaceRoot !== undefined && patch.workspaceRoot.trim()) {
            this.settings.workspaceRoot = patch.workspaceRoot.trim();
        }
        if (patch.recentWorkspaces !== undefined) {
            this.settings.recentWorkspaces = [...patch.recentWorkspaces];
        }
        if (patch.enabled !== undefined) {
            this.settings.enabled = patch.enabled;
        }
    }
    kickLoop() {
        const gen = ++this.loopGeneration;
        this.stopHeartbeatTimer();
        this.fetchAbortController?.abort();
        this.fetchAbortController = null;
        this.closeActiveSocket(CLOSE_CODE_NORMAL, 'loop_restart');
        void this.runConnectionLoop(gen);
    }
    kickPausedWatch() {
        const intervalMs = this.options.pausedPollIntervalMs ?? DEFAULT_PAUSED_POLL_INTERVAL_MS;
        if (!this.running || this.settings.enabled || !this.envId || intervalMs <= 0)
            return;
        const gen = ++this.loopGeneration;
        void this.runPausedSyncLoop(gen, intervalMs);
    }
    async runPausedSyncLoop(gen, intervalMs) {
        while (this.running && !this.settings.enabled && this.envId && gen === this.loopGeneration) {
            await this.sleep(intervalMs, gen);
            if (!this.running || this.settings.enabled || !this.envId || gen !== this.loopGeneration) {
                return;
            }
            try {
                const auth = await this.options.getAuthContext();
                if (!this.running ||
                    this.settings.enabled ||
                    !this.envId ||
                    gen !== this.loopGeneration ||
                    !auth.accessToken ||
                    !auth.baseUrl) {
                    continue;
                }
                const res = await this.fetchJson(auth, '/minimax-cloud/api/v1/compute-envs?include_disabled=true', 'GET', {}, 10_000);
                if (!this.running || this.settings.enabled || !this.envId || gen !== this.loopGeneration) {
                    return;
                }
                const envs = Array.isArray(res?.envs) ? res.envs : null;
                if (!envs)
                    continue;
                const matched = envs.find((item) => {
                    const id = String(item?.env_id ?? '').trim();
                    const devId = typeof item?.device_id === 'string' ? item.device_id.trim() : '';
                    return (id && id === this.envId) || (devId && devId === this.settings.deviceId);
                });
                if (!matched) {
                    this.logger.info('[compute-connector] paused connector removed from cloud; clearing envId');
                    this.pendingLocalDisable = null;
                    this.envId = undefined;
                    this.emit();
                    return;
                }
                const matchedId = String(matched.env_id ?? '').trim();
                if (matchedId)
                    this.envId = matchedId;
                if (this.pendingLocalDisable === 'unregister') {
                    continue;
                }
                if (this.pendingLocalDisable === 'disable') {
                    if (matched.enabled === false) {
                        this.pendingLocalDisable = null;
                    }
                    else {
                        try {
                            const synced = await this.syncSettingsToCloud({ enabled: false }, false);
                            if (synced && !this.settings.enabled && this.pendingLocalDisable === 'disable') {
                                this.pendingLocalDisable = null;
                            }
                        }
                        catch {
                            // Retry on next poll tick once network/auth recovers.
                        }
                    }
                    continue;
                }
                const matchedName = typeof matched.name === 'string' ? matched.name.trim() : '';
                this.settings.customName =
                    matchedName && matchedName !== this.settings.defaultName ? matchedName : undefined;
                if (matched.enabled === true) {
                    this.logger.info('[compute-connector] connector re-enabled from cloud; resuming connection');
                    this.settings.enabled = true;
                    this.kickLoop();
                    return;
                }
            }
            catch {
                // Transient network errors while paused are non-fatal; retry on next poll tick.
            }
        }
    }
    async runConnectionLoop(gen) {
        let attempt = 0;
        while (this.running && this.settings.enabled && gen === this.loopGeneration) {
            const auth = await this.options.getAuthContext();
            if (gen !== this.loopGeneration || !this.settings.enabled || !this.running)
                return;
            if (!auth.accessToken || !auth.baseUrl) {
                this.setPhase('disconnected', undefined);
                await this.sleep(2000, gen);
                continue;
            }
            this.setPhase(attempt === 0 ? 'connecting' : 'reconnecting');
            this.metrics.recordConnectAttempt();
            try {
                if (!this.envId) {
                    const registered = await this.registerConnector(auth);
                    if (gen !== this.loopGeneration || !this.settings.enabled || !this.running)
                        return;
                    this.envId = registered.envId;
                    if (registered.customName) {
                        this.settings.customName = registered.customName;
                    }
                    if (!registered.enabled) {
                        this.settings.enabled = false;
                        this.cancelActiveExecutions('connector disabled by server');
                        this.setPhase('disabled');
                        this.kickPausedWatch();
                        return;
                    }
                }
                const ticket = await this.issueConnectTicket(auth, this.envId);
                if (gen !== this.loopGeneration || !this.settings.enabled || !this.running)
                    return;
                const outcome = await this.openWsSessionWithDrainingFailover({
                    auth,
                    envId: this.envId,
                    ticket,
                    gen,
                    onHello: () => {
                        attempt = 0;
                    },
                });
                if (gen !== this.loopGeneration || !this.settings.enabled || !this.running)
                    return;
                const shouldContinue = await this.handleSessionClosed(outcome, attempt, gen);
                if (!shouldContinue.keepRunning)
                    return;
                attempt = shouldContinue.nextAttempt;
            }
            catch (err) {
                if (gen !== this.loopGeneration || !this.settings.enabled || !this.running)
                    return;
                this.stopHeartbeatTimer();
                if (err instanceof BizStatusError && err.statusCode === STATUS_CONNECTOR_DISABLED) {
                    this.settings.enabled = false;
                    this.cancelActiveExecutions('connector disabled by server');
                    this.setPhase('disabled');
                    this.kickPausedWatch();
                    return;
                }
                if (err instanceof BizStatusError && err.statusCode === STATUS_ENV_NOT_FOUND) {
                    // 云端已删除该连接器记录：同步在本地置为未启用并停止自动重连，避免背着用户重新注册复活。
                    this.envId = undefined;
                    this.settings.enabled = false;
                    this.cancelActiveExecutions('connector deleted on cloud');
                    this.setPhase('disabled');
                    return;
                }
                this.metrics.recordConnectFailure();
                const msg = err?.message || 'connection failed';
                this.logger.warn(`[compute-connector] loop error (attempt=${attempt + 1}): ${msg}`);
                this.setPhase('reconnecting', msg);
                attempt = await this.waitBackoff(attempt, gen);
            }
        }
    }
    async handleSessionClosed(outcome, attempt, gen) {
        const reason = outcome.disconnectReason || outcome.closeReason;
        if (outcome.disconnectReason === 'connector_deleted' ||
            outcome.closeReason === 'connector_deleted') {
            this.logger.info('[compute-connector] connector deleted from cloud; disabling local loop');
            this.envId = undefined;
            this.settings.enabled = false;
            this.cancelActiveExecutions('connector deleted from cloud');
            this.setPhase('disabled');
            return { keepRunning: false, nextAttempt: 0 };
        }
        if (outcome.disconnectReason === 'connector_disabled' ||
            outcome.closeReason === 'connector_disabled') {
            this.logger.info('[compute-connector] connector disabled from cloud; pausing local loop');
            this.settings.enabled = false;
            this.cancelActiveExecutions('connector disabled from cloud');
            this.setPhase('disabled');
            this.kickPausedWatch();
            return { keepRunning: false, nextAttempt: 0 };
        }
        if (outcome.closeCode === CLOSE_CODE_SUPERSEDED || outcome.disconnectReason === 'superseded') {
            this.logger.warn('[compute-connector] ws superseded by newer connector session (4000); stopping auto-reconnect');
            this.setPhase('disconnected', 'superseded by newer connector session');
            return { keepRunning: false, nextAttempt: 0 };
        }
        if (outcome.closeCode === CLOSE_CODE_GOING_AWAY ||
            outcome.disconnectReason === 'server_shutdown') {
            this.setPhase('reconnecting', 'gateway draining (1001)');
            await this.sleep(50 + Math.floor(Math.random() * 150), gen);
            return { keepRunning: true, nextAttempt: 0 };
        }
        this.setPhase('reconnecting', reason || `ws closed (${outcome.closeCode})`);
        const nextAttempt = await this.waitBackoff(attempt, gen);
        return { keepRunning: true, nextAttempt };
    }
    async waitBackoff(attempt, gen) {
        const backoff = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(attempt, 5));
        const jitter = Math.floor(Math.random() * 250);
        await this.sleep(backoff + jitter, gen);
        return attempt + 1;
    }
    async openWsSessionWithDrainingFailover(params) {
        for (let drainAttempt = 0;; drainAttempt += 1) {
            try {
                return await this.openWsSession(params);
            }
            catch (err) {
                const isTransientDraining = err instanceof WsHandshakeHttpError &&
                    (err.statusCode === 502 || err.statusCode === 503 || err.statusCode === 504);
                const ticketStillFresh = params.ticket.expireAtMs <= 0 || params.ticket.expireAtMs - Date.now() > 10_000;
                if (!isTransientDraining ||
                    !ticketStillFresh ||
                    drainAttempt + 1 >= MAX_DRAINING_TICKET_REUSE_ATTEMPTS ||
                    params.gen !== this.loopGeneration ||
                    !this.running ||
                    !this.settings.enabled) {
                    throw err;
                }
                // Draining pod rejected WS upgrade with 503 BEFORE consuming the single-use ticket.
                // Fast-retry onto another CLB backend pod without burning a new ticket or backoff tier.
                await this.sleep(100 + Math.floor(Math.random() * 150), params.gen);
                if (params.gen !== this.loopGeneration || !this.running || !this.settings.enabled) {
                    throw err;
                }
            }
        }
    }
    openWsSession(params) {
        const { auth, envId, ticket, gen, onHello } = params;
        const wsUrl = assertSecureConnectorWsUrl(this.options.wsUrlOverride ?? ticket.wsUrl);
        wsUrl.username = '';
        wsUrl.password = '';
        wsUrl.searchParams.delete('ticket');
        wsUrl.searchParams.set('env_id', envId);
        if (this.settings.clientVersion) {
            wsUrl.searchParams.set('client_version', this.settings.clientVersion);
        }
        return new Promise((resolve, reject) => {
            let opened = false;
            let settled = false;
            let disconnectReason;
            let lastInboundMs = Date.now();
            let hbIntervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
            let hbTimeoutMs = this.options.heartbeatTimeoutMs ?? Math.max(DEFAULT_HEARTBEAT_TIMEOUT_MS, hbIntervalMs * 3);
            const ws = new WebSocket(wsUrl.toString(), {
                headers: {
                    ...(auth.extraHeaders ?? {}),
                    Authorization: `Bearer ${ticket.ticket}`,
                },
                handshakeTimeout: 15_000,
                maxPayload: this.wsMaxPayloadBytes,
            });
            this.activeSocket = ws;
            const restartPingTimer = () => {
                this.stopHeartbeatTimer();
                this.heartbeatTimer = setInterval(() => {
                    if (!this.running || !this.settings.enabled || gen !== this.loopGeneration) {
                        this.stopHeartbeatTimer();
                        return;
                    }
                    if (Date.now() - lastInboundMs > hbTimeoutMs) {
                        this.metrics.recordHeartbeat(false);
                        this.logger.warn('[compute-connector] ws heartbeat timeout; terminating socket');
                        ws.terminate();
                        return;
                    }
                    this.sendFrame(ws, {
                        v: 1,
                        id: randomUUID(),
                        ts: Date.now(),
                        type: WS_FRAME_TYPES.PING,
                    });
                }, hbIntervalMs);
                this.heartbeatTimer.unref?.();
            };
            ws.on('open', () => {
                opened = true;
                const rawSocket = ws._socket;
                rawSocket?.setKeepAlive?.(true, 15_000);
                rawSocket?.setNoDelay?.(true);
                lastInboundMs = Date.now();
                this.lastSeenAtMs = lastInboundMs;
                this.metrics.recordConnectSuccess();
                this.setPhase('online');
                restartPingTimer();
            });
            const touchControlLiveness = () => {
                if (this.activeSocket !== ws || gen !== this.loopGeneration)
                    return;
                lastInboundMs = Date.now();
                this.lastSeenAtMs = lastInboundMs;
            };
            ws.on('ping', touchControlLiveness);
            ws.on('pong', touchControlLiveness);
            ws.on('unexpected-response', (_req, res) => {
                res.resume();
                this.cleanupSocket(ws);
                try {
                    ws.terminate();
                }
                catch {
                    // ignore
                }
                if (!settled) {
                    settled = true;
                    const code = res.statusCode ?? 0;
                    reject(new WsHandshakeHttpError(code, `ws handshake rejected with HTTP ${code}`));
                }
            });
            ws.on('message', (raw, isBinary) => {
                if (isBinary || this.activeSocket !== ws || gen !== this.loopGeneration)
                    return;
                lastInboundMs = Date.now();
                this.lastSeenAtMs = lastInboundMs;
                this.onInboundMessage(ws, raw.toString('utf8'), {
                    onHello: (hello) => {
                        onHello();
                        if (this.options.heartbeatIntervalMs === undefined &&
                            hello.heartbeat_interval_ms &&
                            hello.heartbeat_interval_ms >= 1000) {
                            hbIntervalMs = Math.min(hello.heartbeat_interval_ms, 30_000);
                        }
                        if (this.options.heartbeatTimeoutMs === undefined &&
                            hello.heartbeat_timeout_ms &&
                            hello.heartbeat_timeout_ms > hbIntervalMs) {
                            hbTimeoutMs = hello.heartbeat_timeout_ms;
                        }
                        restartPingTimer();
                    },
                    onDisconnectReason: (code) => {
                        disconnectReason = code;
                    },
                });
            });
            ws.on('error', (err) => {
                if (!opened && !settled) {
                    settled = true;
                    this.cleanupSocket(ws);
                    reject(err);
                }
            });
            ws.on('close', (code, reasonBuf) => {
                this.cleanupSocket(ws);
                if (settled)
                    return;
                settled = true;
                const closeReason = reasonBuf?.toString('utf8') || '';
                if (!opened) {
                    reject(new Error(`ws closed before open (${code}: ${closeReason})`));
                    return;
                }
                resolve({
                    closeCode: code,
                    closeReason,
                    ...(disconnectReason ? { disconnectReason } : {}),
                });
            });
        });
    }
    onInboundMessage(ws, text, hooks) {
        let env;
        try {
            env = JSON.parse(text);
        }
        catch {
            return;
        }
        if (!env || typeof env.type !== 'string')
            return;
        switch (env.type) {
            case WS_FRAME_TYPES.HELLO:
                hooks.onHello((env.payload ?? {}));
                break;
            case WS_FRAME_TYPES.PONG:
                this.metrics.recordHeartbeat(true);
                break;
            case WS_FRAME_TYPES.DISCONNECT_REASON:
                hooks.onDisconnectReason(env.payload?.code);
                break;
            case WS_FRAME_TYPES.CMD_INVOKE:
                if (env.id && env.payload) {
                    void this.handleInvokeFrame(ws, env.id, env.payload);
                }
                break;
            default:
                break;
        }
    }
    async handleInvokeFrame(ws, wsMsgId, cmd) {
        if (!cmd?.request_id || !cmd?.method)
            return;
        const execGen = this.loopGeneration;
        const execSignal = this.executionAbortController.signal;
        if (!this.running || !this.settings.enabled || execSignal.aborted)
            return;
        const startedAt = Date.now();
        this.metrics.recordCommandStart();
        this.emit();
        let ok = false;
        try {
            const { result, deduplicated } = await this.deduplicator.execute(cmd.request_id, async () => {
                const out = await this.limiter.run(() => this.dispatcher.dispatch(cmd, execSignal), execSignal);
                if (execSignal.aborted ||
                    !this.running ||
                    !this.settings.enabled ||
                    execGen !== this.loopGeneration) {
                    throw new Error('connector execution cancelled');
                }
                return out;
            });
            if (execSignal.aborted ||
                !this.running ||
                !this.settings.enabled ||
                execGen !== this.loopGeneration ||
                this.activeSocket !== ws) {
                return;
            }
            if (deduplicated) {
                this.metrics.recordCommandDeduplicated();
            }
            ok = result.ok;
            this.sendFrame(ws, {
                v: 1,
                id: randomUUID(),
                ts: Date.now(),
                type: WS_FRAME_TYPES.CMD_RESULT,
                in_reply_to: wsMsgId,
                payload: {
                    request_id: result.request_id,
                    ok: result.ok,
                    ...(result.payload_json !== undefined ? { payload_json: result.payload_json } : {}),
                    ...(result.error_code !== undefined ? { error_code: result.error_code } : {}),
                    ...(result.error_message !== undefined ? { error_message: result.error_message } : {}),
                },
            });
        }
        catch (err) {
            if (!execSignal.aborted &&
                this.running &&
                this.settings.enabled &&
                execGen === this.loopGeneration) {
                this.logger.error(`[compute-connector] failed handling command req=${cmd.request_id} method=${cmd.method}: ${err.message}`);
            }
        }
        finally {
            this.metrics.recordCommandFinish(cmd.method, ok, Date.now() - startedAt);
            this.emit();
        }
    }
    sendFrame(ws, frame) {
        if (ws.readyState !== WebSocket.OPEN)
            return;
        ws.send(JSON.stringify(frame), (err) => {
            if (err) {
                if (frame.type === WS_FRAME_TYPES.PING) {
                    this.metrics.recordHeartbeat(false);
                }
                this.logger.warn(`[compute-connector] ws send ${frame.type} failed: ${err.message}`);
            }
        });
    }
    cleanupSocket(ws) {
        if (this.activeSocket === ws) {
            this.activeSocket = null;
            this.stopHeartbeatTimer();
        }
    }
    async closeActiveSocketGracefully(code, reason) {
        const ws = this.activeSocket;
        this.activeSocket = null;
        if (!ws)
            return;
        if (ws.readyState === WebSocket.CONNECTING) {
            try {
                ws.terminate();
            }
            catch {
                // ignore
            }
            return;
        }
        if (ws.readyState !== WebSocket.OPEN)
            return;
        await new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                if (ws.readyState !== WebSocket.CLOSED) {
                    try {
                        ws.terminate();
                    }
                    catch {
                        // ignore
                    }
                }
                finish();
            }, GRACEFUL_CLOSE_FLUSH_TIMEOUT_MS);
            timer.unref?.();
            ws.once('close', finish);
            try {
                this.sendFrame(ws, {
                    v: 1,
                    id: randomUUID(),
                    ts: Date.now(),
                    type: WS_FRAME_TYPES.DISCONNECT_REASON,
                    payload: { code: reason },
                });
                ws.close(code, reason);
            }
            catch {
                try {
                    ws.terminate();
                }
                catch {
                    // ignore
                }
                finish();
            }
        });
    }
    closeActiveSocket(code, reason) {
        const ws = this.activeSocket;
        this.activeSocket = null;
        if (!ws)
            return;
        try {
            if (ws.readyState === WebSocket.OPEN) {
                ws.close(code, reason);
                const killTimer = setTimeout(() => {
                    if (ws.readyState !== WebSocket.CLOSED) {
                        ws.terminate();
                    }
                }, 1500);
                killTimer.unref?.();
            }
            else if (ws.readyState === WebSocket.CONNECTING) {
                ws.terminate();
            }
        }
        catch {
            ws.terminate();
        }
    }
    stopHeartbeatTimer() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }
    buildUrl(auth, routePath) {
        const base = auth.baseUrl.replace(/\/+$/, '');
        const url = new URL(`${base}${routePath}`);
        if (auth.userId) {
            url.searchParams.set('user_id', auth.userId);
        }
        return url.toString();
    }
    buildHeaders(auth) {
        const headers = {
            'Content-Type': 'application/json',
            ...(auth.extraHeaders ?? {}),
        };
        if (auth.accessToken) {
            headers['Authorization'] = `Bearer ${auth.accessToken}`;
        }
        return headers;
    }
    async registerConnector(auth) {
        const pathStyleNum = detectPathStyle() === 'win32' ? 2 : 1;
        const recentWorkspaces = await this.resolveRecentWorkspaces();
        const capabilities = this.getCapabilities();
        const body = {
            device_id: this.settings.deviceId,
            default_name: this.settings.defaultName,
            enabled: this.settings.enabled,
            os_platform: process.platform,
            arch: process.arch,
            path_style: pathStyleNum,
            workspace_root: this.settings.workspaceRoot,
            capabilities,
            ...(recentWorkspaces.length > 0 ? { recent_workspaces: recentWorkspaces } : {}),
            ...(this.settings.customName?.trim() ? { name: this.settings.customName.trim() } : {}),
            ...(this.settings.clientVersion ? { client_version: this.settings.clientVersion } : {}),
        };
        const res = await this.fetchJson(auth, '/minimax-cloud/api/v1/compute-envs/register', 'POST', body, 15_000);
        const env = res?.env;
        const envId = String(env?.env_id ?? '').trim();
        if (!envId) {
            throw new Error('register compute connector returned empty env_id');
        }
        const serverName = typeof env?.name === 'string' ? env.name.trim() : '';
        const customName = serverName && serverName !== this.settings.defaultName ? serverName : undefined;
        const enabled = env?.enabled !== false;
        return { envId, enabled, ...(customName ? { customName } : {}) };
    }
    async issueConnectTicket(auth, envId) {
        const res = await this.fetchJson(auth, '/minimax-cloud/api/v1/compute-connector/ticket', 'POST', {
            env_id: envId,
            device_id: this.settings.deviceId,
        }, 10_000);
        const ticket = typeof res?.ticket === 'string' ? res.ticket.trim() : '';
        const wsUrl = typeof res?.ws_url === 'string' ? res.ws_url.trim() : '';
        const expireAtMs = typeof res?.expire_at_ms === 'number' ? res.expire_at_ms : 0;
        if (!ticket || !wsUrl) {
            throw new Error('issue connector ticket returned empty ticket or ws_url');
        }
        return { ticket, wsUrl, expireAtMs };
    }
    async syncSettingsToCloud(patch, allowRegister = true) {
        const syncGen = this.loopGeneration;
        const auth = await this.options.getAuthContext();
        if (!auth.accessToken || !auth.baseUrl || syncGen !== this.loopGeneration)
            return false;
        if (!this.envId) {
            if (!allowRegister || !this.settings.enabled)
                return false;
            const reg = await this.registerConnector(auth);
            if (syncGen !== this.loopGeneration || !this.settings.enabled)
                return false;
            this.envId = reg.envId;
        }
        const body = {};
        if (patch.enabled !== undefined)
            body.enabled = patch.enabled;
        if (patch.resetToDefaultName) {
            body.reset_to_default_name = true;
        }
        else if (patch.customName !== undefined && patch.customName !== null) {
            body.name = patch.customName.trim();
        }
        if (patch.workspaceRoot !== undefined) {
            body.workspace_root = patch.workspaceRoot;
        }
        if (patch.workspaceRoot !== undefined || patch.recentWorkspaces !== undefined) {
            const recentWorkspaces = await this.resolveRecentWorkspaces();
            if (syncGen !== this.loopGeneration)
                return false;
            if (recentWorkspaces.length > 0) {
                body.recent_workspaces = recentWorkspaces;
            }
        }
        if (Object.keys(body).length === 0)
            return false;
        body.capabilities = this.getCapabilities();
        await this.fetchJson(auth, `/minimax-cloud/api/v1/compute-envs/${encodeURIComponent(this.envId)}`, 'PATCH', body, 10_000);
        return true;
    }
    async fetchJson(auth, routePath, method, body, timeoutMs) {
        const controller = new AbortController();
        this.fetchAbortController = controller;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const includeBody = method !== 'GET' && method !== 'DELETE';
            const resp = await this.fetchImpl(this.buildUrl(auth, routePath), {
                method,
                headers: this.buildHeaders(auth),
                ...(includeBody ? { body: JSON.stringify(body) } : {}),
                signal: controller.signal,
            });
            if (!resp.ok) {
                throw new Error(`${method} ${routePath} failed with HTTP ${resp.status}`);
            }
            const json = (await resp.json());
            this.assertBaseRespOk(json, routePath);
            return json;
        }
        finally {
            clearTimeout(timer);
            if (this.fetchAbortController === controller) {
                this.fetchAbortController = null;
            }
        }
    }
    assertBaseRespOk(json, label) {
        const baseResp = json?.base_resp;
        const code = (baseResp?.status_code ?? json?.status_code ?? 0);
        if (typeof code === 'number' && code !== 0) {
            const msg = String(baseResp?.status_msg ?? json?.status_msg ?? `status_code=${code}`);
            throw new BizStatusError(code, `${label} rejected: ${msg} (${code})`);
        }
    }
    setPhase(phase, error) {
        this.phase = phase;
        this.lastError = error;
        this.emit();
    }
    emit() {
        const snap = this.getStatus();
        for (const fn of this.listeners) {
            try {
                fn(snap);
            }
            catch {
                // ignore listener errors
            }
        }
    }
    sleep(ms, gen) {
        return new Promise((resolve) => {
            const t = setTimeout(resolve, ms);
            t.unref?.();
            if (gen !== this.loopGeneration) {
                clearTimeout(t);
                resolve();
            }
        });
    }
}
//# sourceMappingURL=client.js.map