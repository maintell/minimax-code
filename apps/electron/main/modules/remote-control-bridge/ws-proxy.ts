/**
 * Outbound HTTP(S) and SOCKS4/4a/5/5h proxy resolution and Node `http.Agent`
 * implementations for main-process streaming requests (e.g. OSS presigned PUT)
 * and explicit env-var WebSocket proxy overrides.
 *
 * Remote Control's primary WebSocket transport runs on Electron's Chromium
 * `net.WebSocket` stack (see `./net-ws.ts`) and re-exports
 * `createRemoteControlWebSocketFactory` from here for callers.
 *
 * Resolution order:
 *   1. Loopback (`localhost`, `127.0.0.1`, `::1`) and `no_proxy` / `NO_PROXY` → direct
 *   2. Explicit env (`https_proxy`/`HTTPS_PROXY` for wss/https, `http_proxy`/`HTTP_PROXY`
 *      for ws/http, falling back to `all_proxy`/`ALL_PROXY`)
 *   3. Chromium `session.defaultSession.resolveProxy(sanitizedHttpUrl)` (PAC / OS
 *      proxy; query string stripped so one-shot tickets never enter PAC scripts)
 */
import { execFile } from "node:child_process";
import * as dns from "node:dns";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
export { adaptElectronWebSocket, createRemoteControlWebSocketFactory, didAttemptReachGatewayHandshake, isChromiumPreUpgradeProxyOrTlsFailure } from "./net-ws";

const DEFAULT_PROXY_RESOLVE_TIMEOUT_MS = 5000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
function stripIpv6Brackets(hostname) {
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}
function formatAuthorityHost(bareHost) {
    return bareHost.includes(':') ? `[${bareHost}]` : bareHost;
}
function defaultPortForProtocol(protocol) {
    return protocol === 'wss:' || protocol === 'https:' ? 443 : 80;
}
function readEnvLowercaseFirst(env, lowerKey, upperKey) {
    const lower = env[lowerKey]?.trim();
    if (lower)
        return { key: lowerKey, value: lower };
    const upper = env[upperKey]?.trim();
    if (upper)
        return { key: upperKey, value: upper };
    return undefined;
}
export function shouldBypassRemoteControlProxy(targetUrl, env = process.env) {
    const host = stripIpv6Brackets(targetUrl.hostname).toLowerCase();
    if (!host || LOOPBACK_HOSTS.has(host))
        return true;
    const rawNoProxy = readEnvLowercaseFirst(env, 'no_proxy', 'NO_PROXY')?.value;
    if (!rawNoProxy)
        return false;
    const targetPort = targetUrl.port
        ? Number.parseInt(targetUrl.port, 10)
        : defaultPortForProtocol(targetUrl.protocol);
    for (const token of rawNoProxy.split(/[,\s]+/)) {
        const entry = token.trim().toLowerCase();
        if (!entry)
            continue;
        if (entry === '*')
            return true;
        let ruleHost = entry;
        let rulePort;
        if (entry.startsWith('[')) {
            const closeIdx = entry.indexOf(']');
            if (closeIdx > 0) {
                ruleHost = entry.slice(1, closeIdx);
                const rest = entry.slice(closeIdx + 1);
                if (rest.startsWith(':')) {
                    const parsedPort = Number.parseInt(rest.slice(1), 10);
                    if (Number.isInteger(parsedPort) && parsedPort > 0)
                        rulePort = parsedPort;
                }
            }
        }
        else {
            const colonIdx = entry.lastIndexOf(':');
            if (colonIdx > 0 && entry.indexOf(':') === colonIdx) {
                const parsedPort = Number.parseInt(entry.slice(colonIdx + 1), 10);
                if (Number.isInteger(parsedPort) && parsedPort > 0) {
                    ruleHost = entry.slice(0, colonIdx);
                    rulePort = parsedPort;
                }
            }
        }
        if (rulePort !== undefined && rulePort !== targetPort)
            continue;
        if (ruleHost.startsWith('*.')) {
            const suffix = ruleHost.slice(2);
            if (suffix && (host === suffix || host.endsWith(`.${suffix}`)))
                return true;
            continue;
        }
        if (ruleHost.startsWith('.')) {
            const suffix = ruleHost.slice(1);
            if (suffix && (host === suffix || host.endsWith(`.${suffix}`)))
                return true;
            continue;
        }
        if (host === ruleHost)
            return true;
    }
    return false;
}
const OUTBOUND_PROXY_PROTOCOLS = new Set([
    'http:',
    'https:',
    'socks:',
    'socks4:',
    'socks4a:',
    'socks5:',
    'socks5h:',
]);
function parseHttpProxyCandidate(raw) {
    const normalized = raw.includes('://') ? raw : `http://${raw}`;
    try {
        const parsed = new URL(normalized);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
            return parsed;
        }
        return null;
    }
    catch {
        return null;
    }
}
function parseOutboundProxyCandidate(raw) {
    const normalized = raw.includes('://') ? raw : `http://${raw}`;
    try {
        const parsed = new URL(normalized);
        if (OUTBOUND_PROXY_PROTOCOLS.has(parsed.protocol) && parsed.hostname) {
            return parsed;
        }
        return null;
    }
    catch {
        return null;
    }
}
function decodeProxyCredential(value) {
    try {
        return { decoded: decodeURIComponent(value), malformed: false };
    }
    catch {
        return { decoded: value, malformed: true };
    }
}
function evaluatePacProxyResolution(resolution, allowSocks = true) {
    let skippedDirective;
    for (const part of resolution.split(';')) {
        const token = part.trim();
        if (!token)
            continue;
        const upper = token.toUpperCase();
        if (upper === 'DIRECT') {
            return skippedDirective ? { proxyUrl: null, skippedDirective } : { proxyUrl: null };
        }
        if (upper.startsWith('PROXY ')) {
            const target = token.slice('PROXY '.length).trim();
            const parsed = target ? parseHttpProxyCandidate(`http://${target}`) : null;
            if (parsed)
                return { proxyUrl: parsed };
            skippedDirective ?? (skippedDirective = 'PROXY');
            continue;
        }
        if (upper.startsWith('HTTPS ')) {
            const target = token.slice('HTTPS '.length).trim();
            const parsed = target ? parseHttpProxyCandidate(`https://${target}`) : null;
            if (parsed)
                return { proxyUrl: parsed };
            skippedDirective ?? (skippedDirective = 'HTTPS');
            continue;
        }
        if (allowSocks) {
            const socksMatch = /^(SOCKS5|SOCKS4|SOCKS)\s+(.+)$/i.exec(token);
            if (socksMatch) {
                const directive = (socksMatch[1] ?? '').toUpperCase();
                const target = (socksMatch[2] ?? '').trim();
                const scheme = directive === 'SOCKS5' ? 'socks5' : directive === 'SOCKS4' ? 'socks4' : 'socks';
                const parsed = target ? parseOutboundProxyCandidate(`${scheme}://${target}`) : null;
                if (parsed)
                    return { proxyUrl: parsed };
                skippedDirective ?? (skippedDirective = directive);
                continue;
            }
        }
        const keyword = upper.split(/\s+/, 1)[0] ?? '';
        skippedDirective ?? (skippedDirective = /^[A-Z0-9_-]{1,16}$/.test(keyword) ? keyword : 'UNSUPPORTED');
    }
    return skippedDirective ? { proxyUrl: null, skippedDirective } : { proxyUrl: null };
}
export function parsePacProxyResolution(resolution, allowSocks = true) {
    return evaluatePacProxyResolution(resolution, allowSocks).proxyUrl;
}
export function toSanitizedHttpProbeUrl(targetUrl) {
    const scheme = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:' ? 'https:' : 'http:';
    return `${scheme}//${targetUrl.host}${targetUrl.pathname || '/'}`;
}
export function proxyOriginForLog(proxyUrl) {
    return `${proxyUrl.protocol}//${proxyUrl.host}`;
}
export function redactProxyLogMessage(message) {
    return message
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
        .replace(/([?&]ticket=)[^&\s]+/gi, '$1[REDACTED]');
}
export async function resolveWithTimeout(resolveProxy, probeUrl, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            resolveProxy(probeUrl),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('resolveProxy timed out')), timeoutMs);
                timer.unref?.();
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
export function resolveExplicitEnvProxyUrl(targetUrl, deps = {}, allowSocks = true) {
    const env = deps.env ?? process.env;
    if (shouldBypassRemoteControlProxy(targetUrl, env))
        return null;
    const isSecure = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:';
    const schemeProxy = isSecure
        ? readEnvLowercaseFirst(env, 'https_proxy', 'HTTPS_PROXY')
        : readEnvLowercaseFirst(env, 'http_proxy', 'HTTP_PROXY');
    const envProxy = schemeProxy ?? readEnvLowercaseFirst(env, 'all_proxy', 'ALL_PROXY');
    if (!envProxy)
        return null;
    const parsed = allowSocks
        ? parseOutboundProxyCandidate(envProxy.value)
        : parseHttpProxyCandidate(envProxy.value);
    if (parsed) {
        if (decodeProxyCredential(parsed.username).malformed ||
            decodeProxyCredential(parsed.password).malformed) {
            deps.logger?.warn(`[rc.ws-proxy] ${envProxy.key} contains unescaped '%' in proxy credentials; using literal value`);
        }
        return parsed;
    }
    deps.logger?.warn(`[rc.ws-proxy] ignoring unsupported ${envProxy.key} URL; falling back to system/direct`);
    return null;
}
export async function resolveRemoteControlWebSocketProxyUrl(wsUrl, deps = {}) {
    return resolveProxyUrlInternal(wsUrl, deps, true);
}
/**
 * Resolves an outbound HTTP(S) or SOCKS4/4a/5/5h proxy URL for main-process Node
 * streaming requests (e.g. OSS presigned PUT), matching Electron's Chromium
 * proxy support including PAC `SOCKS5` / `SOCKS4` / `SOCKS` directives.
 */
export async function resolveOutboundProxyUrl(targetUrlString, deps = {}) {
    return resolveProxyUrlInternal(targetUrlString, deps, true);
}
async function resolveProxyUrlInternal(rawTargetUrl, deps, allowSocks) {
    let targetUrl;
    try {
        targetUrl = new URL(rawTargetUrl);
    }
    catch {
        return null;
    }
    const env = deps.env ?? process.env;
    if (shouldBypassRemoteControlProxy(targetUrl, env))
        return null;
    const envParsed = resolveExplicitEnvProxyUrl(targetUrl, deps, allowSocks);
    if (envParsed)
        return envParsed;
    if (!deps.resolveProxy)
        return null;
    try {
        const resolution = await resolveWithTimeout(deps.resolveProxy, toSanitizedHttpProbeUrl(targetUrl), deps.resolveTimeoutMs ?? DEFAULT_PROXY_RESOLVE_TIMEOUT_MS);
        const outcome = evaluatePacProxyResolution(resolution, allowSocks);
        if (!outcome.proxyUrl && outcome.skippedDirective) {
            deps.logger?.warn(`[rc.ws-proxy] system proxy returned unsupported ${outcome.skippedDirective} directive without usable fallback; connecting directly`);
        }
        return outcome.proxyUrl;
    }
    catch {
        deps.logger?.warn('[rc.ws-proxy] system proxy resolution failed; connecting directly');
        return null;
    }
}
const SYSTEM_CA_CHILD_TIMEOUT_MS = 4000;
const extraCaCache = new Map();
let isolatedSystemCaPromise = null;
export function readExtraCaCertsPem(env = process.env) {
    const filePath = env.NODE_EXTRA_CA_CERTS?.trim();
    if (!filePath)
        return undefined;
    if (!extraCaCache.has(filePath)) {
        try {
            const content = fs.readFileSync(filePath, 'utf8').trim();
            extraCaCache.set(filePath, content.includes('-----BEGIN CERTIFICATE-----') ? content : null);
        }
        catch {
            extraCaCache.set(filePath, null);
        }
    }
    return extraCaCache.get(filePath) ?? undefined;
}
export function isNodeTlsCertificateTrustError(err) {
    if (!(err instanceof Error))
        return false;
    const code = err.code ?? '';
    if (code === 'UNABLE_TO_GET_ISSUER_CERT' ||
        code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' ||
        code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
        code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
        code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
        code === 'CERT_UNTRUSTED') {
        return true;
    }
    return /self[- ]signed certificate|unable to get local issuer certificate|unable to verify the first certificate/i.test(err.message);
}
/**
 * Loads OS system root CAs inside an isolated `ELECTRON_RUN_AS_NODE=1` child process
 * (never synchronously in the Electron main process, isolating the main process from
 * any native macOS Keychain `SIGABRT` crash; see `utility-process-manager.ts`).
 */
export function loadIsolatedSystemCaCertificates(customLoader) {
    if (customLoader) {
        return Promise.resolve(customLoader()).then((list) => [...list], () => []);
    }
    if (!isolatedSystemCaPromise) {
        isolatedSystemCaPromise = new Promise((resolve) => {
            const childEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
            delete childEnv.NODE_OPTIONS;
            delete childEnv.NODE_USE_SYSTEM_CA;
            execFile(process.execPath, [
                '-e',
                "const t=require('node:tls');process.stdout.write(JSON.stringify(typeof t.getCACertificates==='function'?t.getCACertificates('system'):[]))",
            ], {
                env: childEnv,
                timeout: SYSTEM_CA_CHILD_TIMEOUT_MS,
                maxBuffer: 8 * 1024 * 1024,
                windowsHide: true,
            }, (err, stdout) => {
                if (err || !stdout) {
                    resolve([]);
                    return;
                }
                try {
                    const parsed = JSON.parse(stdout);
                    resolve(Array.isArray(parsed)
                        ? parsed.filter((item) => typeof item === 'string')
                        : []);
                }
                catch {
                    resolve([]);
                }
            });
        });
    }
    return isolatedSystemCaPromise;
}
export function resolveEffectiveTlsOptions(tlsOptions, extraCaCerts = [], env = process.env) {
    if (tlsOptions?.ca !== undefined)
        return tlsOptions;
    const envExtraPem = readExtraCaCertsPem(env);
    if (!envExtraPem && extraCaCerts.length === 0)
        return tlsOptions;
    const merged = [...tls.rootCertificates];
    if (envExtraPem)
        merged.push(envExtraPem);
    for (const cert of extraCaCerts)
        merged.push(cert);
    return { ...tlsOptions, ca: merged };
}
async function upgradeSocketToTls(rawSocket, servernameCandidate, timeoutMs, tlsOptions, trackSocket) {
    const bareCandidate = stripIpv6Brackets(servernameCandidate);
    const isIpTarget = net.isIP(bareCandidate) !== 0;
    const tlsSocket = tls.connect({
        ...tlsOptions,
        socket: rawSocket,
        host: bareCandidate,
        ...(isIpTarget ? {} : { servername: bareCandidate }),
    });
    let untrack;
    try {
        untrack = trackSocket?.(tlsSocket);
        await new Promise((resolve, reject) => {
            let timer;
            const cleanup = () => {
                if (timer)
                    clearTimeout(timer);
                tlsSocket.off('secureConnect', onSecureConnect);
                tlsSocket.off('error', onError);
                tlsSocket.off('close', onClose);
            };
            const onSecureConnect = () => {
                cleanup();
                if (tlsOptions?.rejectUnauthorized !== false && !tlsSocket.authorized) {
                    const authErr = tlsSocket.authorizationError
                        ? new Error(String(tlsSocket.authorizationError))
                        : new Error('TLS certificate verification failed');
                    reject(authErr);
                    return;
                }
                resolve();
            };
            const onError = (err) => {
                cleanup();
                reject(err);
            };
            const onClose = () => {
                cleanup();
                reject(new Error('TLS socket closed before handshake completed'));
            };
            timer = setTimeout(() => {
                cleanup();
                reject(new Error('TLS handshake timed out'));
            }, timeoutMs);
            timer.unref?.();
            tlsSocket.once('secureConnect', onSecureConnect);
            tlsSocket.once('error', onError);
            tlsSocket.once('close', onClose);
        });
        untrack?.();
        return tlsSocket;
    }
    catch (err) {
        untrack?.();
        tlsSocket.destroy();
        rawSocket.destroy();
        throw err;
    }
}
export class HttpConnectProxyAgent extends http.Agent {
    constructor(proxyUrl, targetSecure, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, tlsOptions, onTunnelEstablished, extraCaCerts, env) {
        super({ keepAlive: false });
        this.proxyUrl = proxyUrl;
        this.targetSecure = targetSecure;
        this.connectTimeoutMs = connectTimeoutMs;
        this.onTunnelEstablished = onTunnelEstablished;
        this.pendingConnectRequests = new Set();
        this.pendingTlsSockets = new Set();
        this.destroyed = false;
        this.defaultPort = targetSecure ? 443 : 80;
        this.protocol = targetSecure ? 'https:' : 'http:';
        this.effectiveTlsOptions =
            targetSecure || proxyUrl.protocol === 'https:'
                ? resolveEffectiveTlsOptions(tlsOptions, extraCaCerts, env)
                : tlsOptions;
    }
    trackPendingTlsSocket(socket) {
        if (this.destroyed) {
            socket.destroy();
            throw new Error('Proxy agent destroyed');
        }
        this.pendingTlsSockets.add(socket);
        const remove = () => {
            this.pendingTlsSockets.delete(socket);
            socket.off('close', remove);
        };
        socket.once('close', remove);
        return remove;
    }
    createConnection(options, oncreate) {
        let done = false;
        let wallTimer;
        const clearWallTimer = () => {
            if (wallTimer) {
                clearTimeout(wallTimer);
                wallTimer = undefined;
            }
        };
        const settleError = (err) => {
            if (done)
                return;
            done = true;
            clearWallTimer();
            oncreate?.(err, undefined);
        };
        const settleSocket = (stream) => {
            if (done)
                return;
            done = true;
            clearWallTimer();
            this.onTunnelEstablished?.();
            oncreate?.(null, stream);
        };
        if (this.destroyed) {
            settleError(new Error('Proxy agent destroyed'));
            return undefined;
        }
        const rawTargetHost = String(options.host || options.hostname || 'localhost');
        const bareTargetHost = stripIpv6Brackets(rawTargetHost);
        const targetPort = Number(options.port) || (this.targetSecure ? 443 : 80);
        const authority = `${formatAuthorityHost(bareTargetHost)}:${targetPort}`;
        const proxySecure = this.proxyUrl.protocol === 'https:';
        const bareProxyHost = stripIpv6Brackets(this.proxyUrl.hostname);
        const proxyPort = this.proxyUrl.port
            ? Number.parseInt(this.proxyUrl.port, 10)
            : proxySecure
                ? 443
                : 80;
        const headers = { Host: authority };
        if (this.proxyUrl.username || this.proxyUrl.password) {
            const user = decodeProxyCredential(this.proxyUrl.username).decoded;
            const pass = decodeProxyCredential(this.proxyUrl.password).decoded;
            headers['Proxy-Authorization'] =
                `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
        }
        const connectStartedAt = Date.now();
        const requestFn = proxySecure ? https.request : http.request;
        let tunneledSocket;
        const connectReq = requestFn({
            host: bareProxyHost,
            port: proxyPort,
            method: 'CONNECT',
            path: authority,
            headers,
            agent: false,
            timeout: this.connectTimeoutMs,
            ...(proxySecure && this.effectiveTlsOptions?.ca ? { ca: this.effectiveTlsOptions.ca } : {}),
            ...(proxySecure && net.isIP(bareProxyHost) === 0 ? { servername: bareProxyHost } : {}),
        });
        this.pendingConnectRequests.add(connectReq);
        const cleanupPending = () => {
            this.pendingConnectRequests.delete(connectReq);
        };
        wallTimer = setTimeout(() => {
            if (done)
                return;
            const timeoutErr = new Error('Proxy CONNECT timed out');
            connectReq.destroy(timeoutErr);
            tunneledSocket?.destroy();
            settleError(timeoutErr);
        }, this.connectTimeoutMs);
        wallTimer.unref?.();
        connectReq.once('timeout', () => {
            connectReq.destroy(new Error('Proxy CONNECT timed out'));
        });
        connectReq.once('error', (err) => {
            cleanupPending();
            settleError(err);
        });
        connectReq.once('close', cleanupPending);
        connectReq.once('connect', (res, socket, head) => {
            tunneledSocket = socket;
            cleanupPending();
            if (this.destroyed) {
                res.resume();
                socket.destroy();
                settleError(new Error('Proxy agent destroyed'));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                socket.destroy();
                settleError(new Error(`Proxy CONNECT rejected with HTTP ${res.statusCode ?? 'unknown'}`));
                return;
            }
            if (head.length > 0)
                socket.unshift(head);
            if (!this.targetSecure) {
                settleSocket(socket);
                return;
            }
            const explicitServername = options.servername;
            const servernameCandidate = typeof explicitServername === 'string' && explicitServername.length > 0
                ? explicitServername
                : bareTargetHost;
            const remainingTlsMs = Math.max(1, this.connectTimeoutMs - (Date.now() - connectStartedAt));
            void upgradeSocketToTls(socket, servernameCandidate, remainingTlsMs, this.effectiveTlsOptions, (s) => this.trackPendingTlsSocket(s)).then((tlsSocket) => settleSocket(tlsSocket), (err) => settleError(err instanceof Error ? err : new Error(String(err))));
        });
        connectReq.end();
        return undefined;
    }
    destroy() {
        this.destroyed = true;
        for (const req of this.pendingConnectRequests) {
            req.destroy();
        }
        this.pendingConnectRequests.clear();
        for (const sock of this.pendingTlsSockets) {
            sock.destroy();
        }
        this.pendingTlsSockets.clear();
        super.destroy();
    }
}

function createSocketHandshakeReader(socket, timeoutMs) {
    const chunks = [];
    let bufferedBytes = 0;
    let failure;
    const waiterState = {};
    let ended = false;
    const wake = () => {
        const notify = waiterState.current;
        waiterState.current = undefined;
        notify?.();
    };
    const waitForNextEvent = () => new Promise((resolve) => {
        waiterState.current = resolve;
    });
    const onData = (chunk) => {
        if (chunk.byteLength > 0) {
            chunks.push(chunk);
            bufferedBytes += chunk.byteLength;
            wake();
        }
    };
    const onError = (err) => {
        failure ?? (failure = err);
        wake();
    };
    const onTimeout = () => {
        failure ?? (failure = new Error('SOCKS proxy handshake timed out'));
        socket.destroy();
        wake();
    };
    const onEndOrClose = () => {
        ended = true;
        wake();
    };
    socket.setTimeout(timeoutMs);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('timeout', onTimeout);
    socket.on('end', onEndOrClose);
    socket.on('close', onEndOrClose);
    const consumeBytes = (byteCount) => {
        const out = Buffer.allocUnsafe(byteCount);
        let copied = 0;
        while (copied < byteCount) {
            const head = chunks[0];
            if (!head)
                throw new Error('SOCKS buffer underflow');
            const take = Math.min(head.byteLength, byteCount - copied);
            head.copy(out, copied, 0, take);
            copied += take;
            bufferedBytes -= take;
            if (take === head.byteLength) {
                chunks.shift();
            }
            else {
                chunks[0] = head.subarray(take);
            }
        }
        return out;
    };
    return {
        async readExact(byteCount) {
            while (bufferedBytes < byteCount) {
                if (failure)
                    throw failure;
                if (ended)
                    throw new Error('SOCKS proxy closed connection during handshake');
                await waitForNextEvent();
            }
            return consumeBytes(byteCount);
        },
        writeAll(payload) {
            return new Promise((resolve, reject) => {
                if (failure) {
                    reject(failure);
                    return;
                }
                socket.write(payload, (err) => (err ? reject(err) : resolve()));
            });
        },
        release() {
            socket.off('data', onData);
            socket.off('error', onError);
            socket.off('timeout', onTimeout);
            socket.off('end', onEndOrClose);
            socket.off('close', onEndOrClose);
            socket.setTimeout(0);
            if (bufferedBytes > 0) {
                socket.unshift(Buffer.concat(chunks, bufferedBytes));
                chunks.length = 0;
                bufferedBytes = 0;
            }
        },
    };
}
function ipv4ToBytes(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4)
        throw new Error(`Invalid IPv4 address: ${ip}`);
    const out = Buffer.alloc(4);
    for (let i = 0; i < 4; i += 1) {
        const octet = Number.parseInt(parts[i] ?? '', 10);
        if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
            throw new Error(`Invalid IPv4 address: ${ip}`);
        }
        out[i] = octet;
    }
    return out;
}
function ipv6ToBytes(ip) {
    const zoneRemoved = ip.split('%', 1)[0] ?? ip;
    let normalized = zoneRemoved;
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
        const v4 = ipv4ToBytes(normalized.slice(lastColon + 1));
        const hi = (((v4[0] ?? 0) << 8) | (v4[1] ?? 0)).toString(16);
        const lo = (((v4[2] ?? 0) << 8) | (v4[3] ?? 0)).toString(16);
        normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
    }
    const halves = normalized.split('::');
    if (halves.length > 2)
        throw new Error(`Invalid IPv6 address: ${ip}`);
    const head = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = halves.length === 2 ? 8 - head.length - tail.length : 0;
    if (missing < 0 || (halves.length === 1 && head.length !== 8)) {
        throw new Error(`Invalid IPv6 address: ${ip}`);
    }
    const groups = [...head, ...Array(missing).fill('0'), ...tail];
    const out = Buffer.alloc(16);
    for (let i = 0; i < 8; i += 1) {
        out.writeUInt16BE(Number.parseInt(groups[i] ?? '0', 16), i * 2);
    }
    return out;
}
function encodeSocks5TargetAddress(bareTargetHost) {
    const ipVersion = net.isIP(bareTargetHost);
    if (ipVersion === 4) {
        return Buffer.concat([Buffer.from([0x01]), ipv4ToBytes(bareTargetHost)]);
    }
    if (ipVersion === 6) {
        return Buffer.concat([Buffer.from([0x04]), ipv6ToBytes(bareTargetHost)]);
    }
    const hostBuf = Buffer.from(bareTargetHost, 'utf8');
    if (hostBuf.byteLength === 0 || hostBuf.byteLength > 255) {
        throw new Error('SOCKS5 target hostname length out of range');
    }
    return Buffer.concat([Buffer.from([0x03, hostBuf.byteLength]), hostBuf]);
}
async function dialProxyTcpSocket(proxyHost, proxyPort, timeoutMs, trackSocket) {
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let untrack;
    try {
        untrack = trackSocket(socket);
        await new Promise((resolve, reject) => {
            const onConnect = () => {
                cleanup();
                resolve();
            };
            const onError = (err) => {
                cleanup();
                reject(err);
            };
            const onTimeout = () => {
                cleanup();
                socket.destroy();
                reject(new Error('SOCKS proxy TCP connect timed out'));
            };
            const cleanup = () => {
                socket.off('connect', onConnect);
                socket.off('error', onError);
                socket.off('timeout', onTimeout);
            };
            socket.setTimeout(timeoutMs);
            socket.once('connect', onConnect);
            socket.once('error', onError);
            socket.once('timeout', onTimeout);
        });
        return { socket, untrack };
    }
    catch (err) {
        untrack?.();
        socket.destroy();
        throw err;
    }
}
export class SocksProxyAgent extends http.Agent {
    constructor(proxyUrl, targetSecure, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, tlsOptions, onTunnelEstablished, extraCaCerts, env) {
        super({ keepAlive: false });
        this.proxyUrl = proxyUrl;
        this.targetSecure = targetSecure;
        this.connectTimeoutMs = connectTimeoutMs;
        this.onTunnelEstablished = onTunnelEstablished;
        this.pendingSockets = new Set();
        this.destroyed = false;
        this.defaultPort = targetSecure ? 443 : 80;
        this.protocol = targetSecure ? 'https:' : 'http:';
        this.effectiveTlsOptions = targetSecure
            ? resolveEffectiveTlsOptions(tlsOptions, extraCaCerts, env)
            : tlsOptions;
    }
    createConnection(options, oncreate) {
        let settled = false;
        const activeAttemptSockets = new Set();
        const wallTimer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            for (const sock of activeAttemptSockets)
                sock.destroy();
            activeAttemptSockets.clear();
            for (const sock of this.pendingSockets)
                sock.destroy();
            oncreate?.(new Error('SOCKS proxy handshake timed out'), undefined);
        }, this.connectTimeoutMs);
        wallTimer.unref?.();
        void this.establishTunnel(options, activeAttemptSockets).then((stream) => {
            if (settled) {
                stream.destroy();
                return;
            }
            settled = true;
            clearTimeout(wallTimer);
            activeAttemptSockets.clear();
            this.onTunnelEstablished?.();
            oncreate?.(null, stream);
        }, (err) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(wallTimer);
            activeAttemptSockets.clear();
            oncreate?.(err instanceof Error ? err : new Error(String(err)), undefined);
        });
        return undefined;
    }
    trackPendingSocket(socket, attemptSet) {
        if (this.destroyed) {
            socket.destroy();
            throw new Error('Proxy agent destroyed');
        }
        this.pendingSockets.add(socket);
        attemptSet?.add(socket);
        const remove = () => {
            this.pendingSockets.delete(socket);
            attemptSet?.delete(socket);
            socket.off('close', remove);
        };
        socket.once('close', remove);
        return remove;
    }
    async establishTunnel(options, attemptSockets) {
        if (this.destroyed) {
            throw new Error('Proxy agent destroyed');
        }
        const rawTargetHost = String(options.host || options.hostname || 'localhost');
        const bareTargetHost = stripIpv6Brackets(rawTargetHost);
        const targetPort = Number(options.port) || (this.targetSecure ? 443 : 80);
        const bareProxyHost = stripIpv6Brackets(this.proxyUrl.hostname);
        const proxyPort = this.proxyUrl.port ? Number.parseInt(this.proxyUrl.port, 10) : 1080;
        const hasAuth = Boolean(this.proxyUrl.username || this.proxyUrl.password);
        const user = decodeProxyCredential(this.proxyUrl.username).decoded;
        const pass = decodeProxyCredential(this.proxyUrl.password).decoded;
        const scheme = this.proxyUrl.protocol.toLowerCase();
        let socket;
        if (scheme === 'socks4a:') {
            socket = await this.connectSocks4(bareProxyHost, proxyPort, bareTargetHost, targetPort, user, 'socks4a');
        }
        else if (scheme === 'socks4:') {
            socket = await this.connectSocks4WithLocalDnsOr4a(bareProxyHost, proxyPort, bareTargetHost, targetPort, user);
        }
        else if (scheme === 'socks:') {
            // Chromium ToPacString emits `SOCKS host:port` for SOCKS4, whereas custom PAC scripts
            // often write `SOCKS host:port` against a SOCKS5 listener; try SOCKS5 first, then SOCKS4a / pure SOCKS4.
            const socks5Attempt = await this.connectSocks5(bareProxyHost, proxyPort, bareTargetHost, targetPort, hasAuth, user, pass).then((connected) => ({ ok: true, socket: connected }), (error) => ({ ok: false, error }));
            if (socks5Attempt.ok) {
                socket = socks5Attempt.socket;
            }
            else if (!this.destroyed && !hasAuth && net.isIP(bareTargetHost) !== 6) {
                socket = await this.connectSocks4aThenPureSocks4(bareProxyHost, proxyPort, bareTargetHost, targetPort, user);
            }
            else {
                throw socks5Attempt.error;
            }
        }
        else {
            socket = await this.connectSocks5(bareProxyHost, proxyPort, bareTargetHost, targetPort, hasAuth, user, pass);
        }
        if (!this.targetSecure)
            return socket;
        const explicitServername = options.servername;
        const servernameCandidate = typeof explicitServername === 'string' && explicitServername.length > 0
            ? explicitServername
            : bareTargetHost;
        return upgradeSocketToTls(socket, servernameCandidate, this.connectTimeoutMs, this.effectiveTlsOptions, (s) => this.trackPendingSocket(s, attemptSockets));
    }
    async connectSocks5(proxyHost, proxyPort, bareTargetHost, targetPort, hasAuth, user, pass) {
        const { socket, untrack } = await dialProxyTcpSocket(proxyHost, proxyPort, this.connectTimeoutMs, (s) => this.trackPendingSocket(s));
        const reader = createSocketHandshakeReader(socket, this.connectTimeoutMs);
        try {
            await reader.writeAll(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
            const greeting = await reader.readExact(2);
            const greetingVer = greeting[0] ?? 0;
            if (greetingVer !== 0x05) {
                throw new Error(`Unexpected SOCKS5 version byte: 0x${greetingVer.toString(16)}`);
            }
            const method = greeting[1] ?? 0xff;
            if (method === 0x02) {
                if (!hasAuth) {
                    throw new Error('SOCKS5 proxy requires authentication');
                }
                const userBuf = Buffer.from(user, 'utf8');
                const passBuf = Buffer.from(pass, 'utf8');
                if (userBuf.byteLength > 255 || passBuf.byteLength > 255) {
                    throw new Error('SOCKS5 credentials exceed 255 bytes');
                }
                await reader.writeAll(Buffer.concat([
                    Buffer.from([0x01, userBuf.byteLength]),
                    userBuf,
                    Buffer.from([passBuf.byteLength]),
                    passBuf,
                ]));
                const authReply = await reader.readExact(2);
                if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
                    throw new Error('SOCKS5 username/password authentication rejected');
                }
            }
            else if (method !== 0x00) {
                throw new Error(`SOCKS5 proxy rejected authentication methods (0x${method.toString(16)})`);
            }
            const addrPart = encodeSocks5TargetAddress(bareTargetHost);
            const portBuf = Buffer.alloc(2);
            portBuf.writeUInt16BE(targetPort, 0);
            await reader.writeAll(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
            const replyHead = await reader.readExact(4);
            const replyVer = replyHead[0] ?? 0;
            const replyCode = replyHead[1] ?? 0xff;
            if (replyVer !== 0x05) {
                throw new Error(`Invalid SOCKS5 reply version: 0x${replyVer.toString(16)}`);
            }
            if (replyCode !== 0x00) {
                throw new Error(`SOCKS5 CONNECT rejected with code 0x${replyCode.toString(16)}`);
            }
            const bindAtyp = replyHead[3] ?? 0;
            if (bindAtyp === 0x01) {
                await reader.readExact(4 + 2);
            }
            else if (bindAtyp === 0x04) {
                await reader.readExact(16 + 2);
            }
            else if (bindAtyp === 0x03) {
                const domainLen = (await reader.readExact(1))[0] ?? 0;
                await reader.readExact(domainLen + 2);
            }
            else {
                throw new Error(`Invalid SOCKS5 bind address type: 0x${bindAtyp.toString(16)}`);
            }
            reader.release();
            untrack();
            return socket;
        }
        catch (err) {
            reader.release();
            untrack();
            socket.destroy();
            throw err;
        }
    }
    async connectSocks4WithLocalDnsOr4a(proxyHost, proxyPort, bareTargetHost, targetPort, user) {
        if (net.isIP(bareTargetHost) === 0) {
            const resolvedIpv4 = await dns.promises
                .lookup(bareTargetHost, { family: 4 })
                .then((res) => res.address)
                .catch(() => null);
            if (resolvedIpv4) {
                return this.connectSocks4(proxyHost, proxyPort, resolvedIpv4, targetPort, user, 'socks4');
            }
        }
        return this.connectSocks4(proxyHost, proxyPort, bareTargetHost, targetPort, user, 'socks4a');
    }
    async connectSocks4aThenPureSocks4(proxyHost, proxyPort, bareTargetHost, targetPort, user) {
        try {
            return await this.connectSocks4(proxyHost, proxyPort, bareTargetHost, targetPort, user, 'socks4a');
        }
        catch (socks4aErr) {
            if (this.destroyed || net.isIP(bareTargetHost) !== 0) {
                throw socks4aErr;
            }
            const resolvedIpv4 = await dns.promises
                .lookup(bareTargetHost, { family: 4 })
                .then((res) => res.address)
                .catch(() => null);
            if (!resolvedIpv4) {
                throw socks4aErr;
            }
            return this.connectSocks4(proxyHost, proxyPort, resolvedIpv4, targetPort, user, 'socks4');
        }
    }
    async connectSocks4(proxyHost, proxyPort, bareTargetHost, targetPort, user, mode) {
        const ipVersion = net.isIP(bareTargetHost);
        if (ipVersion === 6) {
            throw new Error('SOCKS4 proxy does not support IPv6 targets');
        }
        if (mode === 'socks4' && ipVersion !== 4) {
            throw new Error('Pure SOCKS4 requires an IPv4 target address');
        }
        const { socket, untrack } = await dialProxyTcpSocket(proxyHost, proxyPort, this.connectTimeoutMs, (s) => this.trackPendingSocket(s));
        const reader = createSocketHandshakeReader(socket, this.connectTimeoutMs);
        try {
            const portBuf = Buffer.alloc(2);
            portBuf.writeUInt16BE(targetPort, 0);
            const userBuf = Buffer.from(user, 'utf8');
            const dstIp = ipVersion === 4 ? ipv4ToBytes(bareTargetHost) : Buffer.from([0, 0, 0, 1]);
            const domainTail = ipVersion === 4
                ? Buffer.alloc(0)
                : Buffer.concat([Buffer.from(bareTargetHost, 'utf8'), Buffer.from([0x00])]);
            await reader.writeAll(Buffer.concat([
                Buffer.from([0x04, 0x01]),
                portBuf,
                dstIp,
                userBuf,
                Buffer.from([0x00]),
                domainTail,
            ]));
            const reply = await reader.readExact(8);
            const replyCode = reply[1] ?? 0xff;
            if ((reply[0] !== 0x00 && reply[0] !== 0x04) || replyCode !== 0x5a) {
                throw new Error(`SOCKS4 CONNECT rejected with code 0x${replyCode.toString(16)}`);
            }
            reader.release();
            untrack();
            return socket;
        }
        catch (err) {
            reader.release();
            untrack();
            socket.destroy();
            throw err;
        }
    }
    destroy() {
        this.destroyed = true;
        for (const socket of this.pendingSockets) {
            socket.destroy();
        }
        this.pendingSockets.clear();
        super.destroy();
    }
}

export function createOutboundProxyAgent(proxyUrl, targetSecure, options = {}) {
    if (proxyUrl.protocol.toLowerCase().startsWith('socks')) {
        return new SocksProxyAgent(proxyUrl, targetSecure, options.connectTimeoutMs, options.tlsOptions, options.onTunnelEstablished, options.extraCaCerts, options.env);
    }
    return new HttpConnectProxyAgent(proxyUrl, targetSecure, options.connectTimeoutMs, options.tlsOptions, options.onTunnelEstablished, options.extraCaCerts, options.env);
}
