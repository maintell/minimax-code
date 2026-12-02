import { logger } from '../../../infra/logging/logger.js';
import { recordCollectionObservation, recordEvalUpload, } from './metrics.js';
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CLIO_REQUEST_TIMEOUT_MS = 30_000;
const MAX_CLIO_REQUEST_TIMEOUT_MS = 120_000;
const CLIO_SLOW_UPLINK_FLOOR_BYTES_PER_SEC = 8 * 1024;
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
        return {
            status: 'failed',
            retryable: true,
            reason: `transport:${error instanceof Error ? error.message : String(error)}`,
        };
    }
    const responseText = await readClioResponseText(response);
    return classifyClioResponse(response, responseText);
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
function classifyClioResponse(response, responseText) {
    if (!response.ok) {
        return {
            status: 'failed',
            retryable: isRetryableClioStatus(response.status),
            reason: `http:${response.status}`,
        };
    }
    const payload = parseEvalResponse(responseText);
    if (!payload)
        return { status: 'failed', retryable: true, reason: 'non-json-response' };
    const statusCode = payload.base_resp?.status_code;
    if (typeof statusCode === 'number' && statusCode !== 0) {
        return { status: 'failed', retryable: true, reason: `business:${statusCode}` };
    }
    if (typeof payload.error === 'string' && payload.error.length > 0) {
        return { status: 'failed', retryable: true, reason: `business:${payload.error.slice(0, 120)}` };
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