import { Buffer } from 'node:buffer';
import { promisify } from 'node:util';
import { gzip as gzipCallback } from 'node:zlib';
import { withMiniMaxCodeUserAgent } from '@mavis/shared';
import { managedBackendRoutingHeaders, } from '@mavis/agent-tools/desktop';
const MANAGED_PROVIDER_USER_AGENT = 'MiniMaxAgent';
/** 托管模型请求所属的本地 turn id，网关写进诊断和审核记录。 */
const TURN_ID_HEADER = 'X-Mavis-Turn-Id';
/**
 * Turn phase of each model request (initial, iteration, compaction), read by
 * biz-gateway. Only managed Token Plan requests carry it: BYOK and third-party
 * upstreams never see it.
 */
const TURN_PHASE_HEADER = 'X-Mavis-Turn-Phase';
/** Capability header advertised by biz-gateway when inbound request-body gzip is enabled. */
const MANAGED_ACCEPT_REQUEST_ENCODING_HEADER = 'X-Mavis-Accept-Request-Encoding';
/** Minimum serialized UTF-8 byte size (> 32 KiB) before managed request-body gzip is considered. */
const MANAGED_REQUEST_GZIP_MIN_BYTES = 32 * 1024;
const MANAGED_REQUEST_GZIP_LEVEL = 3;
const gzipAsync = promisify(gzipCallback);
const REJECTED_GZIP_ORIGINS = new WeakMap();
export function turnPhaseHeaderFor(route) {
    return route === 'managed_token_plan' ? { turnPhaseHeader: TURN_PHASE_HEADER } : {};
}
export function buildLocalProviderHeaders(input) {
    // Third-party providers see MiniMax Code instead of the SDK default unless the
    // user configured a User-Agent; managed routes keep their own identity below.
    const headers = {
        ...(input.managedProvider ? input.headers : withMiniMaxCodeUserAgent(input.headers)),
        'X-Mavis-Session-Id': input.sessionId,
        'X-Mavis-Agent-Id': input.agentId,
        'X-Mavis-Timezone-Offset': String(new Date().getTimezoneOffset() * -60),
    };
    for (const key of Object.keys(headers)) {
        const normalizedKey = key.toLowerCase();
        if (normalizedKey === 'bedrock-lane' || normalizedKey === 'bedrock_lane')
            delete headers[key];
    }
    if (input.managedProvider) {
        headers['User-Agent'] = MANAGED_PROVIDER_USER_AGENT;
        Object.assign(headers, managedBackendRoutingHeaders(input.routingContext, currentBuildEnv()));
        if (input.turnId?.trim())
            headers[TURN_ID_HEADER] = input.turnId;
    }
    return headers;
}
/** The part of the effective config `resolveModelCallRoute` reads. */
export function modelCallRouteView(providerConfig, byok) {
    return {
        ...(providerConfig ? { provider: providerConfig } : {}),
        ...(byok?.minimaxModelSource ? { minimaxModelSource: byok.minimaxModelSource } : {}),
    };
}
function currentBuildEnv() {
    const value = process.env.MAVIS_BUILD_ENV;
    return value === 'dev' || value === 'test' || value === 'staging' || value === 'prod'
        ? value
        : undefined;
}
export function readAgentHeaderId(agentConfig) {
    const id = agentConfig.agent_id;
    if (typeof id === 'string' && id.trim())
        return id.trim();
    return typeof id === 'number' && Number.isFinite(id) ? String(id) : 'main';
}
export function stripUrlCredentials(value) {
    try {
        const parsed = new URL(value);
        if (!parsed.username && !parsed.password)
            return value;
        parsed.username = '';
        parsed.password = '';
        return parsed.toString();
    }
    catch {
        return value;
    }
}
export function createManagedAuthRetryFetch(input) {
    const { fetchImpl, authContextGetter, authContextInvalidator } = input;
    // A resolved model is reused across LLM steps; bind the login, not its expiring token.
    const loginEpoch = input.authContext?.loginEpoch;
    if (!authContextGetter || !loginEpoch)
        return fetchImpl;
    const managedFetch = fetchImpl ?? fetch;
    const recoverToken = async (rejectedToken, signal) => {
        if (!authContextInvalidator)
            return undefined;
        signal?.throwIfAborted();
        await authContextInvalidator(rejectedToken, loginEpoch);
        signal?.throwIfAborted();
        const token = tokenForLogin(authContextGetter(), loginEpoch);
        return token === rejectedToken ? undefined : token;
    };
    return async (request, init) => {
        const signal = requestSignal(request, init);
        signal?.throwIfAborted();
        const retryRequest = request instanceof Request ? request.clone() : request;
        const headers = mergedRequestHeaders(request, init);
        const currentAuth = authContextGetter();
        if (hasLoginChanged(currentAuth, loginEpoch)) {
            return Response.json({ error: { type: 'authentication_error', message: 'Authentication session changed.' } }, { status: 401 });
        }
        const currentToken = tokenForLogin(currentAuth, loginEpoch);
        if (currentToken) {
            headers.set('Authorization', `Bearer ${currentToken}`);
        }
        const requestInit = { ...init, headers };
        const rejectedToken = bearerToken(request, requestInit);
        const response = await managedFetch(request, requestInit);
        if (response.status !== 401 || !rejectedToken)
            return response;
        const freshToken = await recoverToken(rejectedToken, signal);
        if (!freshToken)
            return response;
        await discardResponseBody(response);
        signal?.throwIfAborted();
        const retryToken = tokenForLogin(authContextGetter(), loginEpoch, freshToken);
        if (!retryToken || retryToken === rejectedToken) {
            return response;
        }
        headers.set('Authorization', `Bearer ${retryToken}`);
        return managedFetch(retryRequest, { ...init, headers });
    };
}
function hasLoginChanged(auth, loginEpoch) {
    return (auth?.authState === 'logged_out' || Boolean(auth?.loginEpoch && auth.loginEpoch !== loginEpoch));
}
function tokenForLogin(auth, loginEpoch, recoveredToken) {
    if (hasLoginChanged(auth, loginEpoch))
        return undefined;
    // A pending projection carries no credentials; retain the token just recovered for this login.
    if (auth?.authState === 'pending')
        return recoveredToken;
    if (auth?.loginEpoch !== loginEpoch)
        return undefined;
    return auth.accessToken?.trim();
}
function requestSignal(request, init) {
    if (init?.signal !== undefined)
        return init.signal;
    return request instanceof Request ? request.signal : undefined;
}
async function discardResponseBody(response) {
    try {
        await response.arrayBuffer();
    }
    catch {
        // Some synthetic transports expose an unreadable body; retry does not depend on it.
    }
}
function bearerToken(request, init) {
    const authorization = mergedRequestHeaders(request, init).get('Authorization')?.trim();
    const match = authorization?.match(/^Bearer\s+(.+)$/iu);
    return match?.[1]?.trim();
}
function mergedRequestHeaders(request, init) {
    const headers = new Headers(request instanceof Request ? request.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    return headers;
}
function isManagedRequestGzipEnabled(explicitSetting) {
    if (explicitSetting === false)
        return false;
    if (isTruthyEnvFlag(process.env.MCODE_DISABLE_LLM_REQUEST_GZIP))
        return false;
    const envToggle = process.env.MCODE_LLM_REQUEST_GZIP ?? process.env.MAVIS_LLM_REQUEST_GZIP;
    if (isFalsyEnvFlag(envToggle))
        return false;
    if (explicitSetting === true || isTruthyEnvFlag(envToggle))
        return true;
    return true;
}
/**
 * Wraps a managed biz-gateway `fetch` with capability-negotiated outbound `gzip`
 * compression and rollback self-healing:
 *
 * - First request to an unknown origin always sends plaintext JSON.
 * - Responses carrying `X-Mavis-Accept-Request-Encoding: gzip` mark that origin capable.
 * - Subsequent requests to a capable origin with body `> 32 KiB` compress asynchronously
 *   via Node `zlib.gzip` (level 3) and send `Content-Encoding: gzip`.
 * - If a compressed request receives HTTP 415, or HTTP 400 *without*
 *   `X-Mavis-Accept-Request-Encoding: gzip` (gateway rollback, Apollo kill-switch,
 *   or intermediate WAF rejection, rather than a genuine upstream 400 already
 *   decompressed by an upgraded biz-gateway), the origin capability is evicted
 *   and pinned off for this capability set, and the in-memory plaintext request
 *   is re-sent once without surfacing an error or re-entering a WAF retry loop.
 */
export function createManagedRequestGzipFetch(input) {
    const baseFetch = input.fetchImpl ?? fetch;
    const capabilityOrigins = input.capabilityOrigins ?? new Set();
    const minBytes = input.minBytes ?? MANAGED_REQUEST_GZIP_MIN_BYTES;
    return async (request, init) => {
        const origin = isManagedRequestGzipEnabled(input.enabled) ? requestOrigin(request) : undefined;
        if (!origin)
            return baseFetch(request, init);
        const signal = requestSignal(request, init);
        signal?.throwIfAborted();
        const headers = mergedRequestHeaders(request, init);
        const rejectedOrigins = rejectedOriginsFor(capabilityOrigins);
        const candidate = selectCompressibleCandidate({
            headers,
            init,
            minBytes,
            capable: capabilityOrigins.has(origin) && !rejectedOrigins.has(origin),
        });
        if (!candidate) {
            return sendAndObserveEncoding({ baseFetch, request, init, origin, capabilityOrigins });
        }
        return sendCompressedWithPlaintextFallback({
            baseFetch,
            request,
            init,
            headers,
            candidate,
            origin,
            signal,
            capabilityOrigins,
        });
    };
}
function rejectedOriginsFor(capabilityOrigins) {
    let rejected = REJECTED_GZIP_ORIGINS.get(capabilityOrigins);
    if (!rejected) {
        rejected = new Set();
        REJECTED_GZIP_ORIGINS.set(capabilityOrigins, rejected);
    }
    return rejected;
}
function selectCompressibleCandidate(input) {
    if (input.headers.has('content-encoding') || !input.capable)
        return undefined;
    const candidate = readCompressibleBody(input.init);
    return candidate && candidate.byteLength > input.minBytes ? candidate : undefined;
}
async function sendAndObserveEncoding(input) {
    const response = await input.baseFetch(input.request, input.init);
    observeAcceptRequestEncoding(input.origin, response.headers, input.capabilityOrigins);
    return response;
}
function shouldFallbackCompressedResponseToPlaintext(response) {
    if (response.status === 415)
        return true;
    if (response.status === 400) {
        // An upgraded biz-gateway that accepted and decompressed our gzip body still
        // attaches X-Mavis-Accept-Request-Encoding: gzip on upstream 400 responses.
        // Only fall back on 400 when that header is absent (rolled-back gateway or WAF).
        return !headersAdvertiseGzipRequestEncoding(response.headers);
    }
    return false;
}
async function sendCompressedWithPlaintextFallback(input) {
    const { baseFetch, request, init, headers, candidate, origin, signal, capabilityOrigins } = input;
    const compressed = await gzipAsync(candidate.gzipInput, { level: MANAGED_REQUEST_GZIP_LEVEL });
    signal?.throwIfAborted();
    if (compressed.byteLength >= candidate.byteLength) {
        return sendAndObserveEncoding({ baseFetch, request, init, origin, capabilityOrigins });
    }
    const retryRequest = request instanceof Request ? request.clone() : request;
    const compressedHeaders = new Headers(headers);
    compressedHeaders.set('Content-Encoding', 'gzip');
    compressedHeaders.delete('content-length');
    const response = await baseFetch(request, {
        ...init,
        headers: compressedHeaders,
        body: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
    });
    if (!shouldFallbackCompressedResponseToPlaintext(response)) {
        observeAcceptRequestEncoding(origin, response.headers, capabilityOrigins);
        return response;
    }
    capabilityOrigins.delete(origin);
    rejectedOriginsFor(capabilityOrigins).add(origin);
    await discardResponseBody(response);
    signal?.throwIfAborted();
    return baseFetch(retryRequest, init);
}
function headersAdvertiseGzipRequestEncoding(headers) {
    const advertised = headers.get(MANAGED_ACCEPT_REQUEST_ENCODING_HEADER);
    if (!advertised)
        return false;
    return advertised.split(',').some((token) => token.trim().toLowerCase() === 'gzip');
}
function observeAcceptRequestEncoding(origin, headers, capabilityOrigins) {
    if (rejectedOriginsFor(capabilityOrigins).has(origin))
        return;
    const advertised = headers.get(MANAGED_ACCEPT_REQUEST_ENCODING_HEADER);
    if (!advertised)
        return;
    if (headersAdvertiseGzipRequestEncoding(headers)) {
        capabilityOrigins.add(origin);
    }
    else {
        capabilityOrigins.delete(origin);
    }
}
function requestOrigin(request) {
    let rawUrl;
    if (typeof request === 'string') {
        rawUrl = request;
    }
    else if (request instanceof URL) {
        rawUrl = request.href;
    }
    else {
        rawUrl = request.url;
    }
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
    }
    catch {
        return undefined;
    }
}
function readCompressibleBody(init) {
    const body = init?.body;
    if (body === undefined || body === null)
        return undefined;
    if (typeof body === 'string') {
        return { byteLength: Buffer.byteLength(body, 'utf8'), gzipInput: body };
    }
    if (body instanceof ArrayBuffer) {
        return { byteLength: body.byteLength, gzipInput: new Uint8Array(body) };
    }
    if (ArrayBuffer.isView(body)) {
        return {
            byteLength: body.byteLength,
            gzipInput: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        };
    }
    return undefined;
}
function isTruthyEnvFlag(value) {
    if (!value)
        return false;
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}
function isFalsyEnvFlag(value) {
    if (!value)
        return false;
    const normalized = value.trim().toLowerCase();
    return (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off');
}
//# sourceMappingURL=model-resolver-helpers.js.map