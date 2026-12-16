import { responseHeadersFromHttpServiceContext } from '@mavis/thrift-gen/runtime';
import { settleInBackground } from '../../service/plugin-system/index.js';
import { toErrorBody } from '../errors.js';
function hasGetResponse(err) {
    return (typeof err === 'object' &&
        err !== null &&
        'getResponse' in err &&
        typeof err.getResponse === 'function');
}
const MAX_ERROR_FIELD_CHARS = 128;
const MAX_ERROR_STACK_CHARS = 2_000;
function boundErrorText(value, maxChars) {
    return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…[truncated]`;
}
function readScalarErrorProperty(target, key) {
    try {
        if (!(key in target))
            return undefined;
        const value = Reflect.get(target, key);
        if (typeof value === 'number' && Number.isFinite(value))
            return value;
        if (typeof value === 'string' && value.length > 0) {
            return boundErrorText(value, MAX_ERROR_FIELD_CHARS);
        }
        return undefined;
    }
    catch {
        return undefined;
    }
}
const SCALAR_ERROR_FIELDS = [
    ['code', 'error_code'],
    ['errno', 'errno'],
    ['syscall', 'syscall'],
];
function readCauseCode(cause) {
    if (typeof cause !== 'object' || cause === null)
        return undefined;
    return readScalarErrorProperty(cause, 'code');
}
/**
 * Extracts bounded diagnostic fields (`error_name`, `error_code`, `errno`, `syscall`,
 * `cause_code`, `error_stack`) without serializing arbitrary error properties such as
 * SDK request bodies, headers, config objects, or filesystem paths.
 */
function unhandledErrorLogFields(err) {
    if (!(err instanceof Error)) {
        return { error_name: 'NonError', thrown_type: typeof err };
    }
    const fields = {
        error_name: boundErrorText(err.name || 'Error', MAX_ERROR_FIELD_CHARS),
    };
    for (const [sourceKey, fieldKey] of SCALAR_ERROR_FIELDS) {
        const value = readScalarErrorProperty(err, sourceKey);
        if (value !== undefined)
            fields[fieldKey] = value;
    }
    const causeCode = readCauseCode(err.cause);
    if (causeCode !== undefined)
        fields.cause_code = causeCode;
    if (err.stack)
        fields.error_stack = boundErrorText(err.stack, MAX_ERROR_STACK_CHARS);
    return fields;
}
/** Keeps the original failure visible in logs when it was mapped to a stable status. */
function describeError(err) {
    const cause = err instanceof Error ? err.cause : undefined;
    return cause === undefined ? String(err) : `${String(err)} (cause: ${String(cause)})`;
}
/** Start best-effort cancellation without delaying the replacement response. */
export function cancelDiscardedBody(body) {
    if (!body)
        return;
    settleInBackground(cancelBody(body));
}
async function cancelBody(body) {
    await body.cancel();
}
/**
 * Catches pre-open failures only. Once an SSE stream Response is returned
 * (2xx text/event-stream), errors travel inside the stream (iron rule #1).
 *
 * Hono v4 note: Hono's compose() intercepts Error throws inside next() before
 * they reach a middleware's try/catch (setting c.error and calling
 * app.onError). We therefore read c.error after awaiting next() and overwrite
 * c.res with our structured error body, which takes priority because compose
 * only overwrites c.res when the handler itself returns a truthy Response
 * value. Non-Error throws (e.g. `throw 'string'`) are NOT intercepted by
 * compose (it rethrows them), so the try/catch below still catches those.
 *
 * Prerequisite: Hono's DEFAULT onError console.errors every thrown error
 * (full stack, even expected 4xx) before this middleware maps it. buildApp
 * MUST register a quiet app.onError to suppress that noise; the mapping here
 * stays authoritative because compose sets c.error before onError runs.
 */
export function errorBoundaryMiddleware() {
    return async (c, next) => {
        const ctx = c.get('requestContext');
        let caught;
        let didCatch = false;
        try {
            await next();
        }
        catch (err) {
            // Only non-Error throws reach here; Errors are absorbed by compose.
            caught = err;
            didCatch = true;
        }
        // didCatch sentinel prevents falsy throws (throw null / throw undefined)
        // from being swallowed by the nullish coalescing operator.
        const err = didCatch ? caught : c.error;
        if (!didCatch && c.error === undefined)
            return;
        let replacement;
        if (hasGetResponse(err)) {
            // HTTPException-like: keep its status/body, add Trace-Id headers.
            const orig = err.getResponse();
            const headers = responseHeadersFromHttpServiceContext(ctx, orig.headers);
            replacement = new Response(orig.body, { status: orig.status, headers });
        }
        else {
            const body = toErrorBody(err);
            if (body.code >= 500) {
                ctx.logger.ctxError(ctx, unhandledErrorLogFields(err), `unhandled error: ${describeError(err)}`);
            }
            replacement = new Response(JSON.stringify(body), {
                status: body.code,
                headers: responseHeadersFromHttpServiceContext(ctx, { 'Content-Type': 'application/json' }),
            });
        }
        // Cancel the discarded response body (unless the replacement reuses the
        // same stream). This in-boundary cancel only covers non-Error throws
        // (where c.res still holds the original stream); for Error throws,
        // compose's res setter orphans the stream BEFORE this middleware resumes
        // — buildApp's quiet onError cancels it there instead.
        if (c.res.body && c.res.body !== replacement.body) {
            cancelDiscardedBody(c.res.body);
        }
        c.res = replacement;
        // Mark the error handled for outer observers (accessLog, tests).
        c.error = undefined;
    };
}
//# sourceMappingURL=error-boundary.mw.js.map