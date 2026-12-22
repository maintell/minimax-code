import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { redactProxyLogMessage, resolveWithTimeout, toSanitizedHttpProbeUrl, proxyOriginForLog, createOutboundProxyAgent, isNodeTlsCertificateTrustError, loadIsolatedSystemCaCertificates, resolveEffectiveTlsOptions, readExtraCaCertsPem, resolveRemoteControlWebSocketProxyUrl, shouldBypassRemoteControlProxy, resolveExplicitEnvProxyUrl } from "./ws-proxy";
const DEFAULT_SYSTEM_PROXY_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_SINGLE_PROXY_TIMEOUT_MS = 6000;
const DEFAULT_PAC_CHAIN_PROXY_TIMEOUT_MS = 9500;
const DEFAULT_MULTI_STAGE_PROXY_TIMEOUT_MS = 4500;
function isPromiseLike(value) {
    return (typeof value === 'object' &&
        value !== null &&
        typeof value.then === 'function');
}
function sanitizeWhatwgCloseCode(code) {
    if (code === undefined || code === 1000)
        return 1000;
    return Number.isInteger(code) && code >= 3000 && code <= 4999 ? code : 1000;
}
function sanitizeWhatwgCloseReason(reason) {
    if (reason === undefined || Buffer.byteLength(reason, 'utf8') <= 123)
        return reason;
    let end = Math.min(reason.length, 123);
    while (end > 0 && Buffer.byteLength(reason.slice(0, end), 'utf8') > 123)
        end -= 1;
    return reason.slice(0, end);
}
function extractEventErrorMessage(ev) {
    if (ev instanceof Error)
        return ev.message;
    if (typeof ev === 'object' && ev !== null) {
        const msg = ev.message;
        if (typeof msg === 'string' && msg.length > 0)
            return msg;
        const inner = ev.error;
        if (inner instanceof Error)
            return inner.message;
    }
    return '';
}
function measureInboundPayloadBytes(payload) {
    if (typeof payload === 'string')
        return Buffer.byteLength(payload, 'utf8');
    if (Buffer.isBuffer(payload))
        return payload.byteLength;
    return 0;
}
export function adaptElectronWebSocket(inner, maxPayload) {
    if ('binaryType' in inner)
        inner.binaryType = 'nodebuffer';
    let forceTerminated = false;
    const closeCallbacks = [];
    const errorCallbacks = [];
    let closeNotified = false;
    const notifyCloseOnce = (code, reason) => {
        if (closeNotified)
            return;
        closeNotified = true;
        for (const cb of closeCallbacks)
            cb(code, reason);
    };
    const safeClose = (code, reason) => {
        const normalizedCode = sanitizeWhatwgCloseCode(code);
        const normalizedReason = sanitizeWhatwgCloseReason(reason);
        if (normalizedReason !== undefined)
            inner.close(normalizedCode, normalizedReason);
        else
            inner.close(normalizedCode);
    };
    inner.addEventListener('close', (ev) => {
        const closeEv = ev;
        const code = typeof closeEv?.code === 'number' ? closeEv.code : 1006;
        const reason = typeof closeEv?.reason === 'string' ? closeEv.reason : '';
        notifyCloseOnce(code, reason);
    });
    inner.addEventListener('error', (ev) => {
        if (forceTerminated)
            return;
        const err = ev instanceof Error ? ev : new Error(extractEventErrorMessage(ev));
        for (const cb of errorCallbacks)
            cb(err);
    });
    return {
        on(event, cb) {
            if (event === 'open') {
                inner.addEventListener('open', () => {
                    if (!forceTerminated)
                        cb();
                });
            }
            else if (event === 'message') {
                inner.addEventListener('message', (ev) => {
                    if (forceTerminated)
                        return;
                    const payload = ev?.data;
                    const normalized = payload instanceof ArrayBuffer
                        ? Buffer.from(payload)
                        : ArrayBuffer.isView(payload) && !Buffer.isBuffer(payload)
                            ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
                            : payload;
                    if (typeof maxPayload === 'number' && maxPayload > 0) {
                        const bytes = measureInboundPayloadBytes(normalized);
                        if (bytes > maxPayload) {
                            forceTerminated = true;
                            const err = new Error(`Max payload size exceeded (${bytes} > ${maxPayload})`);
                            for (const errCb of errorCallbacks)
                                errCb(err);
                            notifyCloseOnce(1009, 'Max payload size exceeded');
                            safeClose(1000, 'Max payload size exceeded');
                            return;
                        }
                    }
                    cb(normalized);
                });
            }
            else if (event === 'close') {
                closeCallbacks.push(cb);
            }
            else {
                errorCallbacks.push(cb);
            }
        },
        send(data) {
            if (forceTerminated)
                throw new Error('WebSocket has been terminated');
            inner.send(data);
        },
        close(code, reason) {
            safeClose(code, reason);
        },
        terminate() {
            if (forceTerminated)
                return;
            forceTerminated = true;
            safeClose(1000);
            notifyCloseOnce(1006, '');
        },
        get readyState() {
            return forceTerminated ? 3 : inner.readyState;
        },
    };
}
export function didAttemptReachGatewayHandshake(closeReason, errorMessage) {
    const combined = `${closeReason}\n${errorMessage ?? ''}`;
    return (/Error during WebSocket handshake:/i.test(combined) ||
        /Unexpected (?:response code|server response):\s*\d+/i.test(combined));
}
export function isChromiumPreUpgradeProxyOrTlsFailure(closeReason) {
    if (!closeReason || didAttemptReachGatewayHandshake(closeReason))
        return false;
    // Standard HTTP 407 responses with supported `Proxy-Authenticate` challenges abort
    // before any tunnel or WebSocket Upgrade reaches the gateway, surfacing
    // `"Proxy authentication failed (net::OK)"` instead of a `net::ERR_*` token when
    // no proxy credentials are available.
    return (/^Proxy authentication failed\b/i.test(closeReason) ||
        /net::ERR_(?:(?:PROXY|TUNNEL|SOCKS|PAC|MANDATORY_PROXY|CERT|SSL)_[A-Z0-9_]+|INSECURE_RESPONSE|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|CONNECTION_TIMED_OUT|TIMED_OUT|CONNECTION_REFUSED)\b/i.test(closeReason));
}
function isChromiumCertificateFailure(closeReason) {
    // Chromium 148 maps SSL certificate verification errors on WebSocket streams to
    // `net::ERR_INSECURE_RESPONSE` in addition to `net::ERR_CERT_*` / `net::ERR_SSL_*`.
    return /net::ERR_(?:(?:CERT|SSL)_[A-Z0-9_]+|INSECURE_RESPONSE)\b/i.test(closeReason);
}
function safeTeardownSocket(ws) {
    try {
        if (typeof ws.terminate === 'function')
            ws.terminate();
        else
            ws.close(1000);
    }
    catch {
        // Already closed.
    }
}
class ManagedFallbackWebSocket {
    constructor(planFactory, logger) {
        this.logger = logger;
        this.emitter = new EventEmitter();
        this.earlyMessages = [];
        this.earlyErrors = [];
        this.attempts = [];
        this.activeWs = null;
        this.committed = false;
        this.closedByCaller = false;
        this.closeEmitted = false;
        this.hadPriorProxyAttempt = false;
        this.attemptTimer = null;
        this.attemptToken = 0;
        this.emitter.setMaxListeners(0);
        void this.initialize(planFactory);
    }
    on(event, cb) {
        this.emitter.on(event, cb);
        if (event === 'open' && this.committed && !this.closeEmitted) {
            queueMicrotask(() => {
                if (!this.closeEmitted)
                    cb();
            });
        }
        else if (event === 'message' && this.earlyMessages.length > 0) {
            const pending = this.earlyMessages.splice(0);
            queueMicrotask(() => {
                for (const item of pending)
                    cb(item);
            });
        }
        else if (event === 'error' && this.earlyErrors.length > 0) {
            const pending = this.earlyErrors.splice(0);
            queueMicrotask(() => {
                for (const err of pending)
                    cb(err);
            });
        }
        else if (event === 'close' && this.earlyClose !== undefined) {
            const snapshot = this.earlyClose;
            this.earlyClose = undefined;
            queueMicrotask(() => cb(snapshot.code, snapshot.reason));
        }
    }
    send(data) {
        if (!this.activeWs || !this.committed)
            throw new Error('WebSocket is not open');
        this.activeWs.send(data);
    }
    close(code, reason) {
        if (this.closeEmitted)
            return;
        this.closedByCaller = true;
        this.clearAttemptTimer();
        if (this.activeWs) {
            this.activeWs.close(code, reason);
            return;
        }
        this.attemptToken += 1;
        queueMicrotask(() => this.emitCloseOnce(code ?? 1000, reason ?? ''));
    }
    terminate() {
        if (this.closeEmitted)
            return;
        this.closedByCaller = true;
        this.clearAttemptTimer();
        const current = this.activeWs;
        this.activeWs = null;
        this.attemptToken += 1;
        if (current) {
            safeTeardownSocket(current);
        }
        this.emitCloseOnce(1006, '');
    }
    get readyState() {
        if (this.closeEmitted)
            return 3;
        if (this.committed && this.activeWs)
            return this.activeWs.readyState;
        return this.closedByCaller ? (this.activeWs?.readyState ?? 2) : 0;
    }
    async initialize(planFactory) {
        try {
            const built = planFactory();
            this.attempts = [...(isPromiseLike(built) ? await built : built)];
        }
        catch (err) {
            if (this.closedByCaller)
                return;
            const detail = redactProxyLogMessage(err instanceof Error ? err.message : String(err));
            this.emitError(new Error(detail));
            this.emitCloseOnce(1006, detail);
            return;
        }
        if (!this.closedByCaller)
            await this.startAttempt(0);
    }
    clearAttemptTimer() {
        if (this.attemptTimer) {
            clearTimeout(this.attemptTimer);
            this.attemptTimer = null;
        }
    }
    emitCloseOnce(code, reason) {
        if (this.closeEmitted)
            return;
        this.closeEmitted = true;
        this.activeWs = null;
        if (this.emitter.listenerCount('close') === 0) {
            this.earlyClose = { code, ...(reason !== undefined ? { reason } : {}) };
            return;
        }
        this.emitter.emit('close', code, reason);
    }
    emitError(err) {
        if (this.emitter.listenerCount('error') === 0) {
            this.earlyErrors.push(err);
            return;
        }
        this.emitter.emit('error', err);
    }
    async startAttempt(index) {
        const spec = this.attempts[index];
        if (!spec || this.closedByCaller)
            return;
        const token = ++this.attemptToken;
        let preparedSession;
        if (spec.prepareSession) {
            try {
                const maybeSession = spec.prepareSession();
                preparedSession = isPromiseLike(maybeSession) ? await maybeSession : maybeSession;
            }
            catch (err) {
                if (this.closedByCaller || token !== this.attemptToken)
                    return;
                const detail = redactProxyLogMessage(err instanceof Error ? err.message : String(err));
                this.handlePreOpenFailure(index, spec, 1006, detail, true);
                return;
            }
            if (this.closedByCaller || token !== this.attemptToken)
                return;
        }
        let created;
        try {
            created = spec.create(preparedSession);
        }
        catch (err) {
            if (this.closedByCaller || token !== this.attemptToken)
                return;
            const detail = redactProxyLogMessage(err instanceof Error ? err.message : String(err));
            this.handlePreOpenFailure(index, spec, 1006, detail, true);
            return;
        }
        const { ws, canFallbackOnFailure } = created;
        if (this.closedByCaller || token !== this.attemptToken) {
            safeTeardownSocket(ws);
            return;
        }
        this.activeWs = ws;
        let settled = false;
        let pendingError;
        if (index + 1 < this.attempts.length && spec.timeoutMs && spec.timeoutMs > 0) {
            this.attemptTimer = setTimeout(() => {
                if (settled || this.committed || this.closedByCaller || token !== this.attemptToken)
                    return;
                settled = true;
                this.clearAttemptTimer();
                this.activeWs = null;
                safeTeardownSocket(ws);
                void this.resolveAndHandleFailure(token, index, spec, 1006, `${spec.label} connect timed out after ${spec.timeoutMs}ms`, canFallbackOnFailure('', pendingError, true));
            }, spec.timeoutMs);
            this.attemptTimer.unref?.();
        }
        ws.on('open', () => {
            if (settled || this.closedByCaller || token !== this.attemptToken) {
                safeTeardownSocket(ws);
                return;
            }
            this.clearAttemptTimer();
            this.committed = true;
            if (this.hadPriorProxyAttempt && !spec.isProxyAttempt) {
                this.logger?.info('[rc.ws-proxy] direct fallback succeeded after proxy failure');
            }
            this.emitter.emit('open');
        });
        ws.on('message', (data) => {
            if (settled || this.closedByCaller || token !== this.attemptToken)
                return;
            if (this.emitter.listenerCount('message') === 0)
                this.earlyMessages.push(data);
            else
                this.emitter.emit('message', data);
        });
        ws.on('error', (err) => {
            if (settled || this.closedByCaller || token !== this.attemptToken)
                return;
            if (this.committed) {
                this.emitError(err.message ? err : new Error('WebSocket transport error'));
            }
            else {
                pendingError = err;
            }
        });
        ws.on('close', (code, rawReason) => {
            if (settled)
                return;
            settled = true;
            this.clearAttemptTimer();
            if (token !== this.attemptToken)
                return;
            this.activeWs = null;
            if (this.committed || this.closedByCaller) {
                this.emitCloseOnce(code, rawReason);
                return;
            }
            const reasonStr = Buffer.isBuffer(rawReason)
                ? rawReason.toString('utf8')
                : typeof rawReason === 'string'
                    ? rawReason
                    : '';
            const detail = redactProxyLogMessage(reasonStr || pendingError?.message || `${spec.label} connection failed`);
            void this.resolveAndHandleFailure(token, index, spec, code, detail, canFallbackOnFailure(reasonStr, pendingError, false));
        });
    }
    async resolveAndHandleFailure(token, index, spec, code, detail, decision) {
        let allowFallback = false;
        try {
            if (typeof decision === 'boolean') {
                allowFallback = decision;
            }
            else {
                const resolved = await decision;
                if (this.closedByCaller || token !== this.attemptToken)
                    return;
                allowFallback = resolved.allowFallback;
                if (resolved.prependAttempt) {
                    this.attempts.splice(index + 1, 0, resolved.prependAttempt);
                }
            }
        }
        catch {
            allowFallback = false;
        }
        if (this.closedByCaller || token !== this.attemptToken)
            return;
        this.handlePreOpenFailure(index, spec, code, detail, allowFallback);
    }
    handlePreOpenFailure(index, spec, code, detail, allowFallback) {
        if (spec.isProxyAttempt) {
            this.hadPriorProxyAttempt = true;
            this.firstProxyFailureReason ?? (this.firstProxyFailureReason = detail);
        }
        const hasNextFallback = index + 1 < this.attempts.length;
        if (hasNextFallback && allowFallback && !this.closedByCaller) {
            const nextSpec = this.attempts[index + 1];
            const nextDesc = nextSpec && !nextSpec.isProxyAttempt
                ? 'direct connection'
                : (nextSpec?.label ?? 'fallback');
            this.logger?.warn(`[rc.ws-proxy] ${spec.label} failed (${detail}); falling back to ${nextDesc}`);
            void this.startAttempt(index + 1);
            return;
        }
        const finalMessage = this.firstProxyFailureReason && !spec.isProxyAttempt
            ? `${this.firstProxyFailureReason}; direct fallback failed: ${detail}`
            : detail;
        this.emitError(new Error(finalMessage));
        this.emitCloseOnce(code, finalMessage);
    }
}
async function detectChromiumSystemProxy(targetUrl, deps) {
    if (!deps.resolveProxy)
        return { hasProxy: false, proxyCandidateCount: 0 };
    try {
        const resolution = await resolveWithTimeout(deps.resolveProxy, toSanitizedHttpProbeUrl(targetUrl), deps.resolveTimeoutMs ?? DEFAULT_SYSTEM_PROXY_PROBE_TIMEOUT_MS);
        const tokens = resolution
            .split(';')
            .map((part) => part.trim())
            .filter((token) => token.length > 0);
        if (tokens.length === 0 || tokens[0]?.toUpperCase() === 'DIRECT') {
            return { hasProxy: false, proxyCandidateCount: 0 };
        }
        const proxyTokens = tokens.filter((token) => token.toUpperCase() !== 'DIRECT');
        return { hasProxy: proxyTokens.length > 0, proxyCandidateCount: proxyTokens.length };
    }
    catch {
        deps.logger?.warn('[rc.ws-proxy] system proxy probe timed out or failed; arming direct fallback');
        return { hasProxy: true, proxyCandidateCount: 1 };
    }
}
function createNodeProxiedSocket(url, proxyUrl, targetSecure, timeoutMs, options, deps, extraCaCerts, allowSystemCaRetry = true) {
    const env = deps.env ?? process.env;
    const attemptStartedAt = Date.now();
    deps.logger?.debug(`[rc.ws-proxy] dialing via proxy=${proxyOriginForLog(proxyUrl)}`);
    let tunnelHandedToWs = false;
    const agent = createOutboundProxyAgent(proxyUrl, targetSecure, {
        ...(timeoutMs !== undefined ? { connectTimeoutMs: timeoutMs } : {}),
        ...(deps.tlsOptions ? { tlsOptions: deps.tlsOptions } : {}),
        ...(extraCaCerts ? { extraCaCerts } : {}),
        env,
        onTunnelEstablished: () => {
            tunnelHandedToWs = true;
        },
    });
    const ws = new WebSocket(url, { ...options, agent });
    ws.once('close', () => agent.destroy());
    return {
        ws: ws,
        canFallbackOnFailure: async (closeReason, error) => {
            if (tunnelHandedToWs || didAttemptReachGatewayHandshake(closeReason, error?.message)) {
                return { allowFallback: false };
            }
            if (allowSystemCaRetry &&
                deps.tlsOptions?.ca === undefined &&
                isNodeTlsCertificateTrustError(error)) {
                const sysCerts = await loadIsolatedSystemCaCertificates(deps.getSystemCaCertificates);
                const baseBudgetMs = timeoutMs ?? DEFAULT_SINGLE_PROXY_TIMEOUT_MS;
                const remainingRetryMs = baseBudgetMs - (Date.now() - attemptStartedAt);
                if (sysCerts.length > 0 && remainingRetryMs >= 250) {
                    return {
                        allowFallback: true,
                        prependAttempt: proxySpec(`proxy ${proxyOriginForLog(proxyUrl)} (OS root CAs)`, remainingRetryMs, () => createNodeProxiedSocket(url, proxyUrl, targetSecure, remainingRetryMs, options, deps, sysCerts, false)),
                    };
                }
            }
            return { allowFallback: true };
        },
    };
}
function createNodeDirectSocket(url, options, deps, extraCaCerts = []) {
    const env = deps.env ?? process.env;
    const tlsOpts = resolveEffectiveTlsOptions(deps.tlsOptions, extraCaCerts, env);
    const ws = new WebSocket(url, {
        ...options,
        ...(tlsOpts?.ca !== undefined ? { ca: tlsOpts.ca } : {}),
        ...(tlsOpts?.cert !== undefined ? { cert: tlsOpts.cert } : {}),
        ...(tlsOpts?.key !== undefined ? { key: tlsOpts.key } : {}),
        ...(tlsOpts?.rejectUnauthorized !== undefined
            ? { rejectUnauthorized: tlsOpts.rejectUnauthorized }
            : {}),
        ...(deps.directLookup ? { lookup: deps.directLookup } : {}),
    });
    return {
        ws: ws,
        canFallbackOnFailure: () => false,
    };
}
function createChromiumSocket(NetWebSocketCtor, url, session, options, onCertFailurePrepend) {
    const wsOptions = {
        useSessionCookies: false,
        ...(options?.headers && Object.keys(options.headers).length > 0
            ? { headers: options.headers }
            : {}),
        ...(session ? { session } : {}),
    };
    return {
        ws: adaptElectronWebSocket(new NetWebSocketCtor(url, wsOptions), options?.maxPayload),
        canFallbackOnFailure: async (closeReason, _error, timedOut) => {
            if (onCertFailurePrepend && isChromiumCertificateFailure(closeReason)) {
                const extraAttempt = await onCertFailurePrepend();
                if (extraAttempt) {
                    return { allowFallback: true, prependAttempt: extraAttempt };
                }
            }
            return {
                allowFallback: timedOut === true || isChromiumPreUpgradeProxyOrTlsFailure(closeReason),
            };
        },
    };
}
const directSpec = (create, prepareSession) => ({
    label: 'direct',
    isProxyAttempt: false,
    ...(prepareSession ? { prepareSession } : {}),
    create,
});
const proxySpec = (label, timeoutMs, create) => ({ label, isProxyAttempt: true, timeoutMs, create });
export function createRemoteControlWebSocketFactory(deps = {}) {
    return (url, options) => new ManagedFallbackWebSocket(async () => {
        let targetUrl;
        try {
            targetUrl = new URL(url);
        }
        catch {
            return [
                directSpec(() => deps.netWebSocket
                    ? createChromiumSocket(deps.netWebSocket, url, deps.getDefaultSession?.(), options)
                    : createNodeDirectSocket(url, options, deps)),
            ];
        }
        const targetSecure = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:';
        const env = deps.env ?? process.env;
        const NetWebSocketCtor = deps.netWebSocket;
        const hasExtraCaPem = targetSecure && Boolean(readExtraCaCertsPem(env));
        if (NetWebSocketCtor) {
            // Bind NODE_EXTRA_CA_CERTS fallback to the active route: direct attempts stay direct,
            // and system-proxy attempts resolve only the OS/PAC proxy (ignoring already-failed env proxies).
            const buildNodeDirectExtraCaFallback = hasExtraCaPem
                ? async () => directSpec(() => createNodeDirectSocket(url, options, deps))
                : undefined;
            const buildNodeSystemExtraCaFallback = hasExtraCaPem
                ? async () => {
                    const sysOnlyEnv = {
                        ...(env.NODE_EXTRA_CA_CERTS
                            ? { NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS }
                            : {}),
                    };
                    const sysProxyUrl = await resolveRemoteControlWebSocketProxyUrl(url, {
                        ...deps,
                        env: sysOnlyEnv,
                    });
                    if (sysProxyUrl) {
                        const timeoutMs = deps.primaryConnectTimeoutMs ??
                            deps.connectTimeoutMs ??
                            DEFAULT_SINGLE_PROXY_TIMEOUT_MS;
                        return proxySpec(`proxy ${proxyOriginForLog(sysProxyUrl)} (NODE_EXTRA_CA_CERTS)`, timeoutMs, () => createNodeProxiedSocket(url, sysProxyUrl, targetSecure, timeoutMs, options, deps));
                    }
                    return directSpec(() => createNodeDirectSocket(url, options, deps));
                }
                : undefined;
            const chromiumDirectFallback = () => directSpec((directSession) => directSession
                ? createChromiumSocket(NetWebSocketCtor, url, directSession, options, buildNodeDirectExtraCaFallback)
                : createNodeDirectSocket(url, options, deps), () => deps.getDirectSession?.());
            if (shouldBypassRemoteControlProxy(targetUrl, env)) {
                const directSession = await deps.getDirectSession?.();
                return [
                    directSpec(() => createChromiumSocket(NetWebSocketCtor, url, directSession ?? deps.getDefaultSession?.(), options, buildNodeDirectExtraCaFallback)),
                ];
            }
            const envProxyUrl = resolveExplicitEnvProxyUrl(targetUrl, deps);
            if (envProxyUrl) {
                const sysProbe = await detectChromiumSystemProxy(targetUrl, deps);
                const stageTimeoutMs = deps.primaryConnectTimeoutMs ??
                    deps.connectTimeoutMs ??
                    (sysProbe.hasProxy
                        ? DEFAULT_MULTI_STAGE_PROXY_TIMEOUT_MS
                        : DEFAULT_SINGLE_PROXY_TIMEOUT_MS);
                const attempts = [
                    proxySpec(`proxy ${proxyOriginForLog(envProxyUrl)}`, stageTimeoutMs, () => createNodeProxiedSocket(url, envProxyUrl, targetSecure, stageTimeoutMs, options, deps)),
                ];
                if (sysProbe.hasProxy) {
                    attempts.push(proxySpec('system proxy', stageTimeoutMs, () => createChromiumSocket(NetWebSocketCtor, url, deps.getDefaultSession?.(), options, buildNodeSystemExtraCaFallback)));
                }
                attempts.push(chromiumDirectFallback());
                return attempts;
            }
            const sysProbe = await detectChromiumSystemProxy(targetUrl, deps);
            if (!sysProbe.hasProxy) {
                return [
                    directSpec(() => createChromiumSocket(NetWebSocketCtor, url, deps.getDefaultSession?.(), options, buildNodeDirectExtraCaFallback)),
                ];
            }
            const defaultSystemTimeoutMs = sysProbe.proxyCandidateCount >= 2
                ? DEFAULT_PAC_CHAIN_PROXY_TIMEOUT_MS
                : DEFAULT_SINGLE_PROXY_TIMEOUT_MS;
            const primaryTimeoutMs = deps.primaryConnectTimeoutMs ?? deps.connectTimeoutMs ?? defaultSystemTimeoutMs;
            return [
                proxySpec('system proxy', primaryTimeoutMs, () => createChromiumSocket(NetWebSocketCtor, url, deps.getDefaultSession?.(), options, buildNodeSystemExtraCaFallback)),
                chromiumDirectFallback(),
            ];
        }
        const proxyUrl = await resolveRemoteControlWebSocketProxyUrl(url, deps);
        if (!proxyUrl) {
            return [directSpec(() => createNodeDirectSocket(url, options, deps))];
        }
        const primaryTimeoutMs = deps.primaryConnectTimeoutMs ?? deps.connectTimeoutMs ?? DEFAULT_SINGLE_PROXY_TIMEOUT_MS;
        return [
            proxySpec(`proxy ${proxyOriginForLog(proxyUrl)}`, primaryTimeoutMs, () => createNodeProxiedSocket(url, proxyUrl, targetSecure, primaryTimeoutMs, options, deps)),
            directSpec(() => createNodeDirectSocket(url, options, deps)),
        ];
    }, deps.logger);
}
