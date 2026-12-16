import { logger } from '../../../infra/logging/logger.js';
import { recordCollectionObservation, recordEvalUpload, } from './metrics.js';
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CLIO_REQUEST_TIMEOUT_MS = 30_000;
const MAX_CLIO_REQUEST_TIMEOUT_MS = 120_000;
const CLIO_SLOW_UPLINK_FLOOR_BYTES_PER_SEC = 8 * 1024;
/** How much of a rejected response body may reach a log line or the durable outbox. */
const MAX_CLIO_HTTP_ERROR_SNIPPET_CHARS = 200;
/** Appended when the body was cut, so a reader never mistakes the prefix for all of it. */
const CLIO_HTTP_ERROR_TRUNCATION_MARKER = '…[truncated]';
/**
 * Key names whose value must never reach a log line. A gateway error body routinely echoes
 * the request headers or the rejected payload back to the caller, so a plain truncation still
 * leaks whatever credential happened to sit near the front.
 */
const SENSITIVE_KEY_PATTERN = 'access[_-]?token|refresh[_-]?token|id[_-]?token|token|api[_-]?key|apikey|client[_-]?secret|secret|password|passwd|pwd|authorization|auth|cookie|session[_-]?id|signature|sig';
/** The same names with their separators flattened, to compare a whole JSON key against. */
const SENSITIVE_KEY_NAMES = new Set(SENSITIVE_KEY_PATTERN.split('|').map((name) => name.replaceAll('[_-]?', '')));
/**
 * A compound key that ends in one of these names a credential as well, so `x-api-key`,
 * `set-cookie` and `accessToken` are matched once case and separators are flattened.
 */
const SENSITIVE_KEY_SUFFIXES = [
    'token',
    'secret',
    'password',
    'passwd',
    'cookie',
    'apikey',
    'auth',
];
/**
 * A quoted value after a credential-named key, in a JSON body, in a header dump, and inside a
 * JSON string where those quotes are escaped. The whole value goes, spaces and `;` included.
 */
const SENSITIVE_QUOTED_VALUE_PATTERN = new RegExp(String.raw `(\b(?:${SENSITIVE_KEY_PATTERN})\b\\*"?\s*[:=]\s*\\*")(?:[^"\\]|\\.)*(\\*)"`, 'giu');
/** A value whose opening quote never closes — a body cut mid-value — goes to its end. */
const SENSITIVE_UNTERMINATED_QUOTED_PATTERN = new RegExp(String.raw `(\b(?:${SENSITIVE_KEY_PATTERN})\b\\*"?\s*[:=]\s*\\*")(?:[^"\\]|\\.)*$`, 'giu');
/**
 * An unquoted value after a credential-named key: everything up to the next `,`, `}`, `&` or
 * the end, so a password with spaces and a cookie header carrying several pairs go whole.
 */
const SENSITIVE_BARE_VALUE_PATTERN = new RegExp(String.raw `(\b(?:${SENSITIVE_KEY_PATTERN})\b\\*"?\s*[:=]\s*)(?!\\*")([^,}&]+)`, 'giu');
const AUTHORIZATION_SCHEME_PATTERN = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/giu;
/** A JWT is a credential even where no key name precedes it. */
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/gu;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
/** Opaque secrets and identifiers long enough that no prose word matches. */
const OPAQUE_TOKEN_PATTERN = /\b[A-Za-z0-9_-]{24,}\b/gu;
/**
 * Makes one attempt to upload a serialized eval request. Every transport/protocol
 * failure is fail-open: it is logged, counted and returned, never thrown.
 */
export async function uploadLocalEvalRequest(input) {
    const { request, sessionId } = input;
    const startedAt = performance.now();
    let outcome = 'network_error';
    let retryable = false;
    let signal;
    try {
        signal = AbortSignal.timeout(input.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
        const response = await input.fetchImpl(endpointFor(request, input.options), {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${input.accessToken}`,
                'User-Agent': 'MiniMaxAgent',
                'X-Mavis-Desktop-Channel': 'desktop',
                'Content-Type': 'application/json',
            },
            body: request.body,
            signal,
        });
        const responseText = await response.text();
        if (!response.ok) {
            outcome = 'http_error';
            retryable = isRetryableHttpStatus(response.status);
            logEvalHttpError(sessionId, request.kind, response.status);
            return { outcome, retryable };
        }
        const payload = parseEvalResponse(responseText);
        if (!payload) {
            outcome = 'invalid_response';
            logger.warn({ sessionId, status: response.status }, `[eval-capture] local eval_${request.kind} upload returned non-JSON response`);
            return { outcome, retryable };
        }
        outcome = recordEvalResponse(sessionId, request.kind, payload);
    }
    catch (error) {
        // Only this request's own timeout is worth another attempt; see EvalUploadResult.
        if (signal?.aborted) {
            outcome = 'timeout';
            retryable = true;
        }
        logger.warn({ sessionId, error: error instanceof Error ? error.message : String(error) }, `[eval-capture] local eval_${request.kind} upload failed`);
    }
    finally {
        recordEvalUpload(input.options.metricsClient, request, outcome, performance.now() - startedAt);
    }
    return { outcome, retryable };
}
function parseEvalResponse(responseText) {
    try {
        return JSON.parse(responseText);
    }
    catch {
        return undefined;
    }
}
function logEvalHttpError(sessionId, kind, status) {
    logger.warn({ sessionId, status }, `[eval-capture] local eval_${kind} upload failed`);
}
function recordEvalResponse(sessionId, kind, payload) {
    const statusCode = payload.base_resp?.status_code;
    if (typeof statusCode === 'number' && statusCode !== 0) {
        logger.warn({
            sessionId,
            statusCode,
            statusMessage: typeof payload.base_resp?.status_msg === 'string'
                ? payload.base_resp.status_msg.slice(0, 200)
                : undefined,
        }, `[eval-capture] local eval_${kind} upload returned a business error`);
        return 'business_error';
    }
    if (typeof payload.error === 'string' && payload.error.length > 0) {
        logger.warn({ sessionId, error: payload.error.slice(0, 200) }, `[eval-capture] local eval_${kind} upload returned an error`);
        return 'business_error';
    }
    return 'success';
}
/**
 * Uploads one Session Clio batch through the same desktop gateway route as raw
 * Eval, and reports the outcome instead of failing open.
 *
 * Raw Eval may drop a diagnostic step; Session Clio may not drop a QA record, so
 * the caller needs to know whether these exact sequences were durably accepted.
 * The response is all-or-nothing for the batch that was sent, so only the sent
 * sequences may be retired — never a high-water mark, which would close holes it
 * never actually delivered.
 */
export async function uploadLocalClioSteps(input) {
    let response;
    try {
        response = await input.fetchImpl(input.options.endpoint, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${input.accessToken}`,
                'User-Agent': 'MiniMaxAgent',
                'X-Mavis-Desktop-Channel': 'desktop',
                'Content-Type': 'application/json',
            },
            body: input.body,
            signal: AbortSignal.timeout(resolveClioRequestTimeoutMs(input.body, input.options)),
        });
    }
    catch (error) {
        return logClioFailure(input.sessionId, {
            status: 'failed',
            retryable: true,
            // The request never reached the server: nothing was refused, so nothing is spent.
            serverRejected: false,
            reason: `transport:${error instanceof Error ? error.message : String(error)}`,
        });
    }
    const responseText = await readClioResponseText(response);
    return logClioFailure(input.sessionId, classifyClioResponse(response, responseText));
}
/**
 * Logs every failed Clio upload with the server's status and its sanitized body.
 *
 * Only this layer sees the raw response, and a rejection that never reaches a log line cannot
 * be explained afterwards: a status code says that the server refused, never what it refused.
 */
function logClioFailure(sessionId, outcome) {
    if (outcome.status !== 'failed')
        return outcome;
    logger.warn({
        sessionId,
        retryable: outcome.retryable,
        serverRejected: outcome.serverRejected,
        reason: outcome.reason,
        ...(outcome.httpStatus !== undefined ? { status: outcome.httpStatus } : {}),
        ...(outcome.responseBody ? { responseBody: outcome.responseBody } : {}),
    }, '[eval-capture] session clio upload failed');
    return outcome;
}
function resolveClioRequestTimeoutMs(body, options) {
    const explicit = options.clio?.requestTimeoutMs;
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
        return explicit;
    }
    const bytes = Buffer.byteLength(body, 'utf8');
    const adaptiveMs = Math.ceil(bytes / CLIO_SLOW_UPLINK_FLOOR_BYTES_PER_SEC) * 1_000;
    return Math.min(MAX_CLIO_REQUEST_TIMEOUT_MS, Math.max(DEFAULT_CLIO_REQUEST_TIMEOUT_MS, adaptiveMs));
}
async function readClioResponseText(response) {
    try {
        return await response.text();
    }
    catch {
        return '';
    }
}
/**
 * Reduces a rejected response body to something safe to log and to keep in the outbox.
 *
 * A body that parses as JSON is redacted by structure, so the whole value of a
 * credential-named key goes even when it carries spaces, `;` or escaped quotes; anything else
 * falls back to text rules covering the same shapes. What remains is cut to a short prefix:
 * a gateway may echo the rejected payload — real conversation content — back in its error body.
 */
function sanitizeClioResponseBody(responseText) {
    const normalized = responseText
        .replace(/[\r\n\t]+/gu, ' ')
        .replace(/\s{2,}/gu, ' ')
        .trim();
    if (!normalized)
        return '';
    const redacted = (redactJsonSensitiveValues(normalized) ?? normalized)
        .replace(AUTHORIZATION_SCHEME_PATTERN, '$1 [redacted]')
        .replace(JWT_PATTERN, '[redacted-jwt]')
        .replace(SENSITIVE_QUOTED_VALUE_PATTERN, '$1[redacted]$2')
        .replace(SENSITIVE_UNTERMINATED_QUOTED_PATTERN, '$1[redacted]')
        .replace(SENSITIVE_BARE_VALUE_PATTERN, '$1[redacted]')
        .replace(EMAIL_PATTERN, '[redacted-email]')
        .replace(OPAQUE_TOKEN_PATTERN, '[redacted]');
    return redacted.length > MAX_CLIO_HTTP_ERROR_SNIPPET_CHARS
        ? `${redacted.slice(0, MAX_CLIO_HTTP_ERROR_SNIPPET_CHARS)}${CLIO_HTTP_ERROR_TRUNCATION_MARKER}`
        : redacted;
}
/**
 * Replaces the value of every credential-named key in a JSON body, whole.
 *
 * A text rule has to guess where a value ends; a parsed body knows, so a cookie carrying
 * several pairs or a password containing spaces is removed entirely instead of up to its
 * first delimiter. Returns undefined when the body is not JSON, for the text rules to take.
 */
function redactJsonSensitiveValues(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return undefined;
    }
    return JSON.stringify(redactJsonValue(parsed));
}
function redactJsonValue(value) {
    if (Array.isArray(value))
        return value.map(redactJsonValue);
    if (value === null || typeof value !== 'object')
        return value;
    const redacted = {};
    for (const [key, entry] of Object.entries(value)) {
        redacted[key] = isSensitiveKey(key) ? '[redacted]' : redactJsonValue(entry);
    }
    return redacted;
}
/** Whether a JSON key names a credential, compared without case or separators. */
function isSensitiveKey(key) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, '');
    return (SENSITIVE_KEY_NAMES.has(normalized) ||
        SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix)));
}
/**
 * One failed Clio upload, carrying the server's own words beside its status.
 *
 * `reason` stays short and greppable for the outbox's `last_error` column; the status code and
 * the sanitized body travel as their own fields so a log line can say what was rejected.
 */
function clioFailure(input) {
    const responseBody = input.responseText ? sanitizeClioResponseBody(input.responseText) : '';
    return {
        status: 'failed',
        retryable: input.retryable,
        serverRejected: input.serverRejected,
        reason: input.reason,
        ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
        ...(responseBody ? { responseBody } : {}),
    };
}
function classifyClioResponse(response, responseText) {
    const status = response.status;
    if (!response.ok) {
        const retryable = isRetryableClioStatus(status);
        return clioFailure({
            retryable,
            // A status this transport would not retry is the server refusing these exact bytes;
            // 5xx, 408, 429, 401 and 403 say nothing about the record itself.
            serverRejected: !retryable,
            reason: `http:${status}`,
            httpStatus: status,
            responseText,
        });
    }
    const payload = parseEvalResponse(responseText);
    if (!payload) {
        return clioFailure({
            retryable: true,
            // An answer nobody can read is not a refusal of these bytes.
            serverRejected: false,
            reason: 'non-json-response',
            httpStatus: status,
            responseText,
        });
    }
    const statusCode = payload.base_resp?.status_code;
    if (typeof statusCode === 'number' && statusCode !== 0) {
        const statusMessage = payload.base_resp?.status_msg;
        return clioFailure({
            retryable: true,
            // The server read the batch and refused it, so the same bytes will be refused again.
            serverRejected: true,
            reason: `business:${statusCode}`,
            httpStatus: status,
            responseText: typeof statusMessage === 'string' ? statusMessage : responseText,
        });
    }
    if (typeof payload.error === 'string' && payload.error.length > 0) {
        return clioFailure({
            retryable: true,
            serverRejected: true,
            reason: `business:${sanitizeClioResponseBody(payload.error)}`,
            httpStatus: status,
            responseText: payload.error,
        });
    }
    return { status: 'reported' };
}
/** A server or gateway timeout, overload or rate limit: the same request may succeed later. */
function isRetryableHttpStatus(status) {
    return status >= 500 || status === 408 || status === 429;
}
/** Session Clio also retries 401/403: its outbox waits for a fresh token. */
function isRetryableClioStatus(status) {
    return isRetryableHttpStatus(status) || status === 401 || status === 403;
}
function endpointFor(request, options) {
    if (request.kind === 'steps')
        return options.endpoint;
    if (options.snapshotEndpoint)
        return options.snapshotEndpoint;
    const endpoint = new URL(options.endpoint);
    if (!endpoint.pathname.endsWith('/steps/report')) {
        throw new Error('eval steps endpoint must end with /steps/report');
    }
    endpoint.pathname = `${endpoint.pathname.slice(0, -'/steps/report'.length)}/snapshot/report`;
    return endpoint.toString();
}
/** Auth and metadata readers are fail-open, like the HTTP transport. */
export function readLocalEvalAccessToken(options) {
    try {
        return options.getAccessToken()?.trim() || undefined;
    }
    catch (error) {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, '[eval-capture] failed to read local eval access token');
        return undefined;
    }
}
export async function collectLocalEvalMetaInfo(options, workspaceDir) {
    if (!options.getMetaInfo)
        return undefined;
    const startedAt = performance.now();
    let totalObserved = false;
    let outcome = 'success';
    try {
        const metaInfo = await options.getMetaInfo(workspaceDir, (event) => {
            if (event.phase === 'total')
                totalObserved = true;
            recordCollectionObservation(options.metricsClient, event);
        });
        if (!metaInfo)
            outcome = 'skipped';
        return metaInfo;
    }
    catch (error) {
        outcome = 'error';
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, '[eval-capture] failed to collect local MetaInfo');
        return undefined;
    }
    finally {
        if (!totalObserved) {
            recordCollectionObservation(options.metricsClient, {
                phase: 'total',
                outcome,
                durationMs: performance.now() - startedAt,
            });
        }
    }
}
//# sourceMappingURL=transport.js.map