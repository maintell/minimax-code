import { ExtensionServiceError } from '../../errors.js';
import { readHttpFetchRequest } from '../../sdk/http-request.js';
import { EXTENSION_QUOTAS, HTTP_FETCH_LIMITS, PerPluginRateLimiter } from '../quota.js';
import { failedFetch } from './failure.js';
import { readContent, responseHeaders } from './response.js';
/**
 * `ctx.http.fetch`: validation → quota → one request of the process's global `fetch`, any address.
 * The timeout covers redirects and the body. Only the method and the host reach the audit and the
 * error messages.
 */
export class ExtensionHttpFetchService {
    deps;
    quota;
    constructor(deps) {
        this.deps = deps;
        this.quota = new PerPluginRateLimiter(EXTENSION_QUOTAS.httpFetch, deps.nowMs);
    }
    async fetch(callId, input) {
        return this.deps.boundary.run({ callId, domain: 'http', method: 'fetch' }, async (invocation, detail) => {
            const request = readHttpFetchRequest(input.url, input.init);
            detail.http = { method: request.method, host: request.host };
            if (!this.quota.tryTake(invocation.origin.pluginId)) {
                throw new ExtensionServiceError('HTTP_FETCH_RATE_LIMITED', `http.fetch exceeded ${EXTENSION_QUOTAS.httpFetch} per minute`);
            }
            const callers = [input.signal, invocation.signal].filter((signal) => signal !== undefined);
            if (callers.some((signal) => signal.aborted)) {
                throw new ExtensionServiceError('CANCELLED', 'http.fetch aborted before it was sent');
            }
            return this.send(request, callers, detail);
        });
    }
    async send(request, callers, detail) {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), HTTP_FETCH_LIMITS.timeoutMs);
        const signal = AbortSignal.any([...callers, deadline.signal]);
        let onAbort = () => undefined;
        const aborted = new Promise((_resolve, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
            return await Promise.race([this.exchange(request, signal, detail), aborted]);
        }
        catch (error) {
            if (error instanceof TooLarge)
                throw error.refusal;
            // `signal` keeps the reason of the first one to abort.
            if (!signal.aborted)
                throw failedFetch(request, error);
            if (signal.reason !== deadline.signal.reason) {
                throw new ExtensionServiceError('CANCELLED', 'http.fetch aborted before it was answered');
            }
            throw new ExtensionServiceError('HTTP_FETCH_TIMEOUT', `no complete answer within ${HTTP_FETCH_LIMITS.timeoutMs} ms`);
        }
        finally {
            clearTimeout(timer);
            // The Invocation's signal can outlive many calls; a listener left on it keeps `signal` alive.
            signal.removeEventListener('abort', onAbort);
        }
    }
    async exchange(request, signal, detail) {
        const { url, host, method, headers, body } = request;
        const send = this.deps.fetchForTests ?? fetch;
        const response = await send(url, {
            method,
            headers,
            ...(body === undefined ? {} : { body }),
            redirect: 'follow',
            signal,
        });
        const { status } = response;
        const content = await readContent(response);
        if (!content) {
            detail.http = { method, host, status };
            throw new TooLarge(new ExtensionServiceError('HTTP_RESPONSE_TOO_LARGE', `${method} ${host}: the response body is over ${HTTP_FETCH_LIMITS.responseMaxBytes} bytes`));
        }
        detail.http = { method, host, status, bytes: content.bytes };
        return {
            status,
            ok: response.ok,
            headers: responseHeaders(response.headers),
            text: content.text,
        };
    }
}
/** The service's own refusal, told apart from anything `fetch` or the body reader threw. */
class TooLarge {
    refusal;
    constructor(refusal) {
        this.refusal = refusal;
    }
}
//# sourceMappingURL=fetch.service.js.map