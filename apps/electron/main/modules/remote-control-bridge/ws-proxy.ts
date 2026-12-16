/**
 * Outbound proxy support for the Remote Control main-process WebSocket.
 *
 * Pairing and attachment HTTP requests use Electron's `net.fetch` (Chromium
 * network stack), whereas the long-lived gateway WebSocket runs on Node's `ws`
 * package. Without an HTTP CONNECT agent, mandatory-proxy corporate networks
 * drop direct TCP `:443` and every handshake times out at 15s.
 *
 * Resolution order per connection attempt:
 *   1. Loopback (`localhost`, `127.0.0.1`, `::1`) and `no_proxy` / `NO_PROXY` → direct
 *   2. Explicit env (`https_proxy`/`HTTPS_PROXY` for wss, `http_proxy`/`HTTP_PROXY`
 *      for ws, falling back to `all_proxy`/`ALL_PROXY`)
 *   3. Chromium `session.defaultSession.resolveProxy(sanitizedHttpUrl)` (PAC / OS
 *      proxy; query string stripped so one-shot WS tickets never enter PAC scripts)
 */
import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { WebSocket } from "ws";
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
const OUTBOUND_PROXY_PROTOCOLS = new Set([
    'http:',
    'https:',
    'socks:',
    'socks4:',
    'socks4a:',
    'socks5:',
    'socks5h:',
]);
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
function evaluatePacProxyResolution(resolution, allowSocks = false) {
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
export function parsePacProxyResolution(resolution) {
    return evaluatePacProxyResolution(resolution).proxyUrl;
}
function toSanitizedHttpProbeUrl(targetUrl) {
    const scheme = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:' ? 'https:' : 'http:';
    return `${scheme}//${targetUrl.host}${targetUrl.pathname || '/'}`;
}
function proxyOriginForLog(proxyUrl) {
    return `${proxyUrl.protocol}//${proxyUrl.host}`;
}
async function resolveWithTimeout(resolveProxy, probeUrl, timeoutMs) {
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
export async function resolveRemoteControlWebSocketProxyUrl(wsUrl, deps = {}) {
    return resolveProxyUrlInternal(wsUrl, deps, false);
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
    const isSecure = targetUrl.protocol === 'wss:' || targetUrl.protocol === 'https:';
    const schemeProxy = isSecure
        ? readEnvLowercaseFirst(env, 'https_proxy', 'HTTPS_PROXY')
        : readEnvLowercaseFirst(env, 'http_proxy', 'HTTP_PROXY');
    const envProxy = schemeProxy ?? readEnvLowercaseFirst(env, 'all_proxy', 'ALL_PROXY');
    if (envProxy) {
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
    }
    if (!deps.resolveProxy)
        return null;
    try {
        const resolution = await resolveWithTimeout(deps.resolveProxy, toSanitizedHttpProbeUrl(targetUrl), deps.resolveTimeoutMs ?? DEFAULT_PROXY_RESOLVE_TIMEOUT_MS);
        const outcome = evaluatePacProxyResolution(resolution, allowSocks);
        if (!outcome.proxyUrl && outcome.skippedDirective) {
            deps.logger?.warn(`[rc.ws-proxy] system proxy returned unsupported ${outcome.skippedDirective} directive without HTTP(S) fallback; connecting directly`);
        }
        return outcome.proxyUrl;
    }
    catch {
        deps.logger?.warn('[rc.ws-proxy] system proxy resolution failed; connecting directly');
        return null;
    }
}
export class HttpConnectProxyAgent extends http.Agent {
    constructor(proxyUrl, targetSecure, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, tlsOptions) {
        super({ keepAlive: false });
        this.proxyUrl = proxyUrl;
        this.targetSecure = targetSecure;
        this.connectTimeoutMs = connectTimeoutMs;
        this.tlsOptions = tlsOptions;
        this.pendingConnectRequests = new Set();
        this.defaultPort = targetSecure ? 443 : 80;
        this.protocol = targetSecure ? 'https:' : 'http:';
    }
    createConnection(options, oncreate) {
        let done = false;
        const settleError = (err) => {
            if (done)
                return;
            done = true;
            oncreate?.(err, undefined);
        };
        const settleSocket = (stream) => {
            if (done)
                return;
            done = true;
            oncreate?.(null, stream);
        };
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
        const requestFn = proxySecure ? https.request : http.request;
        const connectReq = requestFn({
            host: bareProxyHost,
            port: proxyPort,
            method: 'CONNECT',
            path: authority,
            headers,
            agent: false,
            timeout: this.connectTimeoutMs,
            ...(proxySecure && net.isIP(bareProxyHost) === 0 ? { servername: bareProxyHost } : {}),
        });
        this.pendingConnectRequests.add(connectReq);
        const cleanupPending = () => {
            this.pendingConnectRequests.delete(connectReq);
        };
        connectReq.once('timeout', () => {
            connectReq.destroy(new Error('Proxy CONNECT timed out'));
        });
        connectReq.once('error', (err) => {
            cleanupPending();
            settleError(err);
        });
        connectReq.once('close', cleanupPending);
        connectReq.once('connect', (res, socket, head) => {
            cleanupPending();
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
            const tlsSocket = tls.connect({
                ...this.tlsOptions,
                socket,
                ...(net.isIP(servernameCandidate) === 0 ? { servername: servernameCandidate } : {}),
            });
            settleSocket(tlsSocket);
        });
        connectReq.end();
        return undefined;
    }
    destroy() {
        for (const req of this.pendingConnectRequests) {
            req.destroy();
        }
        this.pendingConnectRequests.clear();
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
    constructor(proxyUrl, targetSecure, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, tlsOptions) {
        super({ keepAlive: false });
        this.proxyUrl = proxyUrl;
        this.targetSecure = targetSecure;
        this.connectTimeoutMs = connectTimeoutMs;
        this.tlsOptions = tlsOptions;
        this.pendingSockets = new Set();
        this.destroyed = false;
        this.defaultPort = targetSecure ? 443 : 80;
        this.protocol = targetSecure ? 'https:' : 'http:';
    }
    createConnection(options, oncreate) {
        void this.establishTunnel(options).then((stream) => oncreate?.(null, stream), (err) => oncreate?.(err instanceof Error ? err : new Error(String(err)), undefined));
        return undefined;
    }
    trackPendingSocket(socket) {
        if (this.destroyed) {
            socket.destroy();
            throw new Error('Proxy agent destroyed');
        }
        this.pendingSockets.add(socket);
        const remove = () => {
            this.pendingSockets.delete(socket);
            socket.off('close', remove);
        };
        socket.once('close', remove);
        return remove;
    }
    async establishTunnel(options) {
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
        return tls.connect({
            ...this.tlsOptions,
            socket,
            ...(net.isIP(servernameCandidate) === 0 ? { servername: servernameCandidate } : {}),
        });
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
        return new SocksProxyAgent(proxyUrl, targetSecure, options.connectTimeoutMs, options.tlsOptions);
    }
    return new HttpConnectProxyAgent(proxyUrl, targetSecure, options.connectTimeoutMs, options.tlsOptions);
}
export function createRemoteControlWebSocketFactory(deps = {}) {
    return async (url, options) => {
        const proxyUrl = await resolveRemoteControlWebSocketProxyUrl(url, deps);
        if (!proxyUrl) {
            return new WebSocket(url, options);
        }
        let targetSecure = true;
        try {
            const parsed = new URL(url);
            targetSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
        }
        catch {
            // Let `new WebSocket` surface malformed URL errors consistently.
        }
        deps.logger?.debug(`[rc.ws-proxy] dialing via proxy=${proxyOriginForLog(proxyUrl)}`);
        const agent = new HttpConnectProxyAgent(proxyUrl, targetSecure, deps.connectTimeoutMs, deps.tlsOptions);
        const ws = new WebSocket(url, {
            ...options,
            agent,
        });
        ws.once('close', () => agent.destroy());
        return ws;
    };
}
