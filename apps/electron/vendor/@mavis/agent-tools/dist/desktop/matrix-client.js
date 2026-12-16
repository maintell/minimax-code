import { getGlobalDispatcher, fetch as undiciFetch } from 'undici';
import { MatrixAuthRequiredError, } from '../cloud/matrix-tools/types.js';
import { getDesktopMatrixEndpoint, isManagedMatrixBaseUrl, normalizeMatrixBaseUrl, } from './matrix-env.js';
const MATRIX_USER_AGENT = 'MiniMaxAgent';
const DEFAULT_TIMEOUT_MS = 120_000;
const UNDICI_DEFAULT_TIMEOUT_MS = 300_000;
const LONG_REQUEST_THRESHOLD_MS = UNDICI_DEFAULT_TIMEOUT_MS - 20_000;
const LONG_REQUEST_TIMEOUT_BUFFER_MS = 15_000;
const MATRIX_PROXY_PREFIX = '/matrix/api/v1/mcp/';
const LOCAL_GATEWAY_PREFIX = '/mavis/api/v1/mcp/';
export class DesktopGatewayHttpError extends Error {
    pathname;
    statusCode;
    backend;
    errorCode;
    serverMessage;
    responsePreview;
    constructor(pathname, statusCode, errorCode, responseText = '', 
    /** Whose credential the request carried, so a 401 names the right one. */
    backend) {
        // Preserve the pre-existing error text for every non-WebSearch caller.
        const preview = responseText.slice(0, 500);
        super(`Matrix backend ${pathname} HTTP ${statusCode}: ${preview}`);
        this.pathname = pathname;
        this.statusCode = statusCode;
        this.backend = backend;
        this.name = 'DesktopGatewayHttpError';
        this.responsePreview = preview;
        const body = parseGatewayErrorBody(responseText);
        this.errorCode = errorCode ?? readGatewayErrorCode(body);
        this.serverMessage = readGatewayErrorMessage(body);
    }
}
/**
 * No access token is available for the gateway (signed out, or MATRIX_TOKEN missing). Still a
 * MatrixAuthRequiredError, so generic Matrix callers keep their auth-required handling.
 */
export class DesktopMatrixAuthError extends MatrixAuthRequiredError {
    accountHoldEndAt;
    constructor(message, reason = 'managed_login', 
    /** Hold end (Unix ms) when `reason` is `account_on_hold`; drives the tool-result text. */
    accountHoldEndAt) {
        // Keeps the MatrixAuthRequiredError name so separately bundled readers still match it.
        super(reason, message);
        this.accountHoldEndAt = accountHoldEndAt;
    }
}
/** Reads the hold end carried by a {@link DesktopMatrixAuthError}, across bundles. */
export function readMatrixAccountHoldEndAt(err) {
    if (!(err instanceof Error))
        return undefined;
    const endAt = err.accountHoldEndAt;
    return typeof endAt === 'number' && Number.isFinite(endAt) ? endAt : undefined;
}
export class DesktopMatrixClient {
    baseUrl;
    explicitAccessToken;
    managedEndpoint;
    /** True when requests carry the managed-login token rather than an explicit one. */
    useManagedAuth;
    authContext;
    authContextGetter;
    timeoutMs;
    fetchImpl;
    dispatcherFactory;
    routingHeadersGetter;
    constructor(options = {}) {
        const endpoint = resolveEndpoint(options);
        const explicitAccessToken = options.accessToken?.trim() || endpoint.explicitToken;
        this.baseUrl = endpoint.baseUrl;
        this.explicitAccessToken = explicitAccessToken;
        this.managedEndpoint = endpoint.managed;
        this.useManagedAuth = endpoint.managed && !explicitAccessToken;
        this.authContext = options.authContext;
        this.authContextGetter = options.authContextGetter;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        // Keep Matrix on this package's fetch when Node bundles a different Undici version.
        this.fetchImpl = options.fetchImpl ?? undiciFetch;
        this.dispatcherFactory =
            options.dispatcherFactory ??
                ((timeouts) => getGlobalDispatcher().compose((dispatch) => (dispatchOptions, handler) => dispatch({ ...dispatchOptions, ...timeouts }, handler)));
        this.routingHeadersGetter = options.routingHeadersGetter;
    }
    async postJson(pathname, body, signal, options) {
        const response = await this.postGatewayJson(toLocalGatewayPath(pathname), body, signal, options?.timeoutMs);
        return normalizeMatrixToolResponse(response);
    }
    async postGatewayJson(pathname, body, signal, timeoutMs) {
        return this.requestGatewayJson({ method: 'POST', pathname, body, signal, timeoutMs });
    }
    /** Reads a JSON document from the same backend, e.g. an archon_biz config endpoint. */
    async getGatewayJson(pathname, signal, timeoutMs) {
        return this.requestGatewayJson({ method: 'GET', pathname, signal, timeoutMs });
    }
    /**
     * One JSON request to the gateway with any method. A non-2xx answer throws
     * DesktopGatewayHttpError and `base_resp` is left to the caller.
     */
    async requestGatewayJson(request) {
        const { method, pathname, query, body, signal, timeoutMs } = request;
        const requestTimeoutMs = timeoutMs ?? this.timeoutMs;
        const scoped = createScopedAbortSignal(signal, requestTimeoutMs);
        try {
            const init = {
                method,
                headers: {
                    ...this.buildHeaders(body ? { 'Content-Type': 'application/json' } : {}),
                    ...(this.managedEndpoint ? (this.routingHeadersGetter?.() ?? {}) : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
                signal: scoped.signal,
            };
            const dispatcher = buildLongRequestDispatcher(requestTimeoutMs, this.dispatcherFactory);
            if (dispatcher !== undefined) {
                setFetchDispatcher(init, dispatcher);
            }
            const res = await this.fetchImpl(`${this.baseUrl}${pathname}${buildQueryString(query)}`, init);
            const text = await res.text();
            if (!res.ok) {
                throw new DesktopGatewayHttpError(pathname, res.status, undefined, text, this.managedEndpoint ? 'managed' : 'custom');
            }
            return text ? JSON.parse(text) : {};
        }
        finally {
            scoped.dispose();
        }
    }
    async putBytes(url, body, headers, signal, timeoutMs) {
        const scoped = createScopedAbortSignal(signal, timeoutMs ?? this.timeoutMs);
        try {
            const res = await this.fetchImpl(url, {
                method: 'PUT',
                body,
                headers,
                signal: scoped.signal,
                duplex: 'half',
            });
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(`Matrix upload PUT HTTP ${res.status}: ${text.slice(0, 500)}`);
            }
        }
        finally {
            scoped.dispose();
        }
    }
    async getStream(url, signal, timeoutMs) {
        const scoped = createScopedAbortSignal(signal, timeoutMs ?? this.timeoutMs);
        try {
            const res = await this.fetchImpl(url, {
                method: 'GET',
                signal: scoped.signal,
            });
            if (!res.ok || !res.body) {
                const text = await res.text().catch(() => '');
                throw new Error(`Matrix download HTTP ${res.status}: ${text.slice(0, 500)}`);
            }
            const contentLengthRaw = res.headers.get('content-length');
            const contentLength = contentLengthRaw ? Number.parseInt(contentLengthRaw, 10) : undefined;
            return {
                body: res.body,
                dispose: scoped.dispose,
                ...(Number.isFinite(contentLength) && contentLength !== undefined ? { contentLength } : {}),
            };
        }
        catch (err) {
            scoped.dispose();
            throw err;
        }
    }
    buildHeaders(extraHeaders = {}) {
        const token = this.explicitAccessToken ?? this.getManagedAccessToken();
        if (!token) {
            throw this.useManagedAuth
                ? new DesktopMatrixAuthError('Matrix tools require a managed-login access token.')
                : new DesktopMatrixAuthError('Matrix tools require MATRIX_TOKEN for non-managed MATRIX_BASE_URL.', 'matrix_token');
        }
        return {
            'User-Agent': MATRIX_USER_AGENT,
            Authorization: `Bearer ${token}`,
            ...extraHeaders,
        };
    }
    getManagedAccessToken() {
        if (!this.useManagedAuth)
            return undefined;
        // With a live getter, never fall back to the static snapshot: its token may
        // already be replaced, or belong to a login the host has since signed out.
        const authContext = this.authContextGetter ? this.authContextGetter() : this.authContext;
        return authContext?.accessToken?.trim() || undefined;
    }
}
function buildQueryString(query) {
    if (!query)
        return '';
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value !== undefined)
            search.set(key, String(value));
    }
    const serialized = search.toString();
    return serialized ? `?${serialized}` : '';
}
function parseGatewayErrorBody(text) {
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && !Array.isArray(value)
            ? value
            : undefined;
    }
    catch {
        return undefined;
    }
}
function readGatewayErrorCode(body) {
    // biz-gateway writes `errorCode`; older Matrix routes write `error_code`.
    for (const value of [body?.errorCode, body?.error_code]) {
        if (typeof value === 'string')
            return value;
        if (typeof value === 'number' && Number.isFinite(value))
            return String(value);
    }
    return undefined;
}
export function readGatewayErrorMessage(body) {
    const base = body?.base_resp;
    const statusMessage = Number(base?.status_code) === 0 ? undefined : base?.status_msg;
    for (const value of [body?.error, body?.message, statusMessage]) {
        if (typeof value === 'string' && value.trim())
            return value.trim();
    }
    return undefined;
}
export function toLocalGatewayPath(pathname) {
    if (pathname.startsWith(MATRIX_PROXY_PREFIX)) {
        return `${LOCAL_GATEWAY_PREFIX}${pathname.slice(MATRIX_PROXY_PREFIX.length)}`;
    }
    if (pathname.startsWith(LOCAL_GATEWAY_PREFIX))
        return pathname;
    throw new Error(`Unsupported Matrix tool path: ${pathname}`);
}
function resolveEndpoint(options) {
    if (options.baseUrl) {
        return {
            baseUrl: normalizeMatrixBaseUrl(options.baseUrl),
            managed: isManagedMatrixBaseUrl(options.baseUrl),
        };
    }
    return options.endpoint ?? getDesktopMatrixEndpoint();
}
function normalizeMatrixToolResponse(response) {
    if (response.base_resp !== undefined)
        return response;
    const code = response.code;
    if (typeof code !== 'number')
        return response;
    const { code: _code, message, ...payload } = response;
    return {
        base_resp: {
            status_code: code,
            ...(typeof message === 'string' ? { status_msg: message } : {}),
        },
        ...payload,
    };
}
function createScopedAbortSignal(upstream, timeoutMs) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (upstream?.aborted)
        abort();
    upstream?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    return {
        signal: controller.signal,
        dispose() {
            clearTimeout(timer);
            upstream?.removeEventListener('abort', abort);
        },
    };
}
function buildLongRequestDispatcher(timeoutMs, dispatcherFactory) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < LONG_REQUEST_THRESHOLD_MS)
        return undefined;
    const relaxedTimeoutMs = timeoutMs + LONG_REQUEST_TIMEOUT_BUFFER_MS;
    return dispatcherFactory({
        headersTimeout: relaxedTimeoutMs,
        bodyTimeout: relaxedTimeoutMs,
    });
}
function setFetchDispatcher(init, dispatcher) {
    Object.assign(init, { dispatcher });
}
//# sourceMappingURL=matrix-client.js.map