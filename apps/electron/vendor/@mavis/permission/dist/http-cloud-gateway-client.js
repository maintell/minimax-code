/**
 * HttpCloudGatewayClient — production cloud-gateway implementation.
 *
 * Wire-aligned to the existing managed endpoint
 *   POST {region-routed-host}/mavis/api/v1/permission/check
 * which `cloud-classify-client.ts` already targets. The cloud side is
 * intentionally untouched — this client re-uses the exact same
 * request/response format and host routing, returning verdicts in the
 * {@link CloudClassifyVerdict} vocabulary.
 *
 * Fail-closed policy:
 *   - HTTP non-2xx / non-JSON / verdict missing / network error / abort
 *     → resolves to { kind: 'timeout', reasonLocalized: ... }
 *
 * The daemon then surfaces an ask-user card so the user is never silently
 * bypassed when the gateway is unavailable.
 *
 * Region / buildEnv routing is delegated to the `getPermissionCheckApiUrl()`
 * helper so a single PERMISSION_API_BASE table stays the source of truth.
 */
import { getPermissionCheckApiUrl } from './classifier/cloud-classify-client.js';
import { logger, backgroundCtx, getPermissionAccountHoldReporter, getPermissionManagedAuthToken, getPermissionManagedBackendRoutingHeaders, } from './host-utils.js';
export class HttpCloudGatewayClient {
    timeoutMs;
    endpointOverride;
    authTokenProvider;
    routingHeadersProvider;
    accountHoldReporter;
    constructor(opts = {}) {
        this.timeoutMs = opts.timeoutMs ?? 60_000;
        this.endpointOverride = opts.endpointOverride;
        this.authTokenProvider = opts.authTokenProvider ?? getPermissionManagedAuthToken;
        this.routingHeadersProvider =
            opts.routingHeadersProvider ?? getPermissionManagedBackendRoutingHeaders;
        this.accountHoldReporter = opts.accountHoldReporter;
    }
    async classify(req) {
        const startedAtMs = Date.now();
        const url = this.endpointOverride ?? this.resolveUrl();
        if (!url) {
            return fallbackTimeout('cloud gateway URL not configured', 'no_url');
        }
        const body = {
            tool_name: req.toolName,
            input: req.input,
            platform: req.platform,
            home_dir: req.homeDir,
            workspace_root: req.workspaceRoot,
            mode: req.mode,
            ...(req.conversationContext ? { conversation_context: req.conversationContext } : {}),
            ...(req.agentId ? { agent_id: req.agentId } : {}),
            ...(req.sessionId ? { session_id: req.sessionId } : {}),
            ...(req.daemonPromptVersion ? { daemon_prompt_version: req.daemonPromptVersion } : {}),
        };
        // 发这次请求用的凭据：被动上报按它判断归属，切换账号后迟到的拒绝不会记到新账号上。
        const accessToken = this.authTokenProvider();
        const sender = accessToken ? { accessToken } : undefined;
        try {
            const resp = await fetch(url, {
                method: 'POST',
                headers: {
                    // 泳道头在前：鉴权和内容协商头由本客户端自己定，路由头改不了它们。
                    ...readRoutingHeaders(this.routingHeadersProvider()),
                    'User-Agent': 'MiniMaxAgent',
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${accessToken ?? ''}`,
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
            const respText = await resp.text();
            const durationMs = Date.now() - startedAtMs;
            if (!resp.ok) {
                logger.warn(backgroundCtx(), `[cloud-gateway-v2] non-2xx: status=${resp.status} body=${respText.slice(0, 200)}`);
                // A refusal can arrive as a non-2xx body too (the model proxy answers
                // HTTP 400 + errorCode 40321), so the hold is learned from it as well.
                this.reportAccountHold(parseJsonBody(respText), sender);
                return fallbackTimeout(`permission/check returned ${resp.status}`, httpFailureReason(resp.status), durationMs);
            }
            let data;
            try {
                data = JSON.parse(respText);
            }
            catch {
                logger.warn(backgroundCtx(), `[cloud-gateway-v2] non-JSON body=${respText.slice(0, 200)}`);
                return fallbackTimeout('permission/check returned non-JSON', 'non_json', durationMs);
            }
            // Report every parsed body, not just the ones that look like a refusal:
            // the host owns the hold wire shape and answers `false` for a body that
            // carries none, so this client never has to know the hold vocabulary.
            // A throw here is swallowed — the verdict below is unaffected.
            this.reportAccountHold(data, sender);
            const statusCode = data.base_resp?.status_code;
            if (typeof statusCode === 'number' && statusCode !== 0) {
                const msg = typeof data.base_resp?.status_msg === 'string'
                    ? data.base_resp.status_msg
                    : `status_code=${statusCode}`;
                logger.warn(backgroundCtx(), `[cloud-gateway-v2] biz error: ${msg}`);
                return fallbackTimeout(`permission/check biz error: ${msg}`, 'biz_error', durationMs);
            }
            const verdict = data.verdict;
            if (verdict !== 'allow' && verdict !== 'confirm' && verdict !== 'block') {
                logger.warn(backgroundCtx(), `[cloud-gateway-v2] invalid verdict=${String(verdict)} body=${respText.slice(0, 200)}`);
                return fallbackTimeout('permission/check returned invalid verdict', 'invalid_verdict', durationMs);
            }
            const reason = typeof data.reason === 'string' && data.reason.length > 0
                ? data.reason
                : 'No reason provided by server';
            const model = typeof data.model === 'string' ? data.model : 'cloud:gemini-flash';
            return { kind: verdict, reasonLocalized: reason, durationMs, model };
        }
        catch (err) {
            const durationMs = Date.now() - startedAtMs;
            // Distinguish a real AbortSignal.timeout() trigger from any other
            // throw (network reset, DNS failure, TLS error). The facade keeps the
            // same `kind: 'timeout'` verdict for both — fail-closed routing is
            // identical — but the reasonLocalized prefix lets the daemon log /
            // permission card surface the underlying class of failure rather
            // than always saying "timed out".
            const isAbort = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
            const reason = isAbort
                ? `timed out after ${this.timeoutMs}ms`
                : `network error: ${err instanceof Error ? err.message : String(err)}`;
            logger.warn(backgroundCtx(), `[cloud-gateway-v2] call failed: ${String(err)}`);
            return fallbackTimeout(reason, isAbort ? 'timeout' : 'network', durationMs);
        }
    }
    /**
     * Hand a response body to the host's account-hold state. Never throws: a
     * failing reporter must not change this call's verdict.
     */
    reportAccountHold(body, sender) {
        if (body === undefined)
            return;
        const reporter = this.accountHoldReporter ?? getPermissionAccountHoldReporter();
        if (reporter === undefined)
            return;
        try {
            reporter(body, sender);
        }
        catch (err) {
            logger.warn(backgroundCtx(), `[cloud-gateway-v2] account hold report failed: ${String(err)}`);
        }
    }
    resolveUrl() {
        try {
            return getPermissionCheckApiUrl();
        }
        catch (err) {
            logger.warn(backgroundCtx(), `[cloud-gateway-v2] URL resolution failed: ${String(err)}`);
            return undefined;
        }
    }
}
/** Parse a body for reporting only; a non-JSON body reports nothing. */
function parseJsonBody(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
/** 泳道头不得改写鉴权与内容协商头；HTTP 头名大小写不敏感。 */
const PROTECTED_REQUEST_HEADERS = new Set(['authorization', 'content-type', 'user-agent']);
function readRoutingHeaders(headers) {
    if (!headers)
        return {};
    const safe = {};
    for (const [name, value] of Object.entries(headers)) {
        if (PROTECTED_REQUEST_HEADERS.has(name.toLowerCase()))
            continue;
        if (typeof value !== 'string')
            continue;
        safe[name] = value;
    }
    return safe;
}
function httpFailureReason(status) {
    if (status === 401)
        return 'http_401';
    if (status === 403)
        return 'http_403';
    return status >= 500 ? 'http_5xx' : 'http_4xx';
}
function fallbackTimeout(reason, failureReason, durationMs) {
    return {
        kind: 'timeout',
        reasonLocalized: reason,
        failureReason,
        model: 'cloud:unavailable',
        ...(durationMs !== undefined ? { durationMs } : {}),
    };
}
//# sourceMappingURL=http-cloud-gateway-client.js.map