import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { getRuntimeRegion } from '@mavis/config';
import { ACCOUNT_ON_HOLD_CODE, accountHoldDisplayEndAt, accountOnHoldToolText, isAccountOnHoldPayload, readAccountHoldWindowFromPayload, } from '@mavis/agent-tools/desktop';
import { accountHoldOf, accountHoldSenderOf, } from '../account-hold/index.js';
import { writeFileChunkFully } from './file-chunk-writer.js';
import { PLUGIN_PACKAGE_V1_LIMITS } from './plugin/package/package-contract.js';
const SIGNATURE_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2';
const YY_SUFFIX = 'ooui';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const CLOUD_API_BASE = '/minimax-cloud/api/v1';
const PLUGIN_ACTION_SEGMENTS = 2;
/**
 * The six request classes the server intercepts for an account on hold:
 * install / enable / disable / uninstall (`POST …/plugins/:name/:action`),
 * download authorization, and the Connector tool call. Every marketplace and
 * installed-state route is a GET and stays untouched.
 *
 * This list mirrors the server's interception table in archon_biz
 * `internal/middleware/account_hold_routes.go`, which rejects write methods by default and
 * only lets through an explicit allowlist. That allowlist contains none of the Plugin POSTs
 * and none of `connectors/tools/call` (it only carries `connectors/connected-tools/list`, a
 * read-semantics POST), so all six are rejected server-side. Read methods are let through
 * there, which is why `GET …/plugins/full-state` passes both locally and on the server.
 *
 * The local list must stay a subset of the server's: blocking something the server would
 * allow takes a capability away with no server round trip to correct it. Missing an entry
 * only means the request is sent and refused there, which passive reporting picks up.
 */
function isAccountHoldBlockedPluginRequest(method, path) {
    if (method !== 'POST')
        return false;
    const route = (path.split('?', 1)[0] ?? path).replace(/\/+$/u, '');
    if (route === `${CLOUD_API_BASE}/connectors/tools/call`)
        return true;
    const prefix = `${CLOUD_API_BASE}/plugins/`;
    if (!route.startsWith(prefix))
        return false;
    const segments = route.slice(prefix.length).split('/');
    if (segments.length === PLUGIN_ACTION_SEGMENTS && segments[0] && segments[1])
        return true;
    return (segments.length === 4 && segments[1] === 'versions' && segments[3] === 'download-authorization');
}
/** 封控期不发会改云端状态或调 Connector 的请求；市场读接口照常。 */
/** POST 才带 body；带上调用者的 user_id 供服务端识别。 */
function buildRequestBody(request, auth) {
    if (request.method !== 'POST')
        return undefined;
    return {
        ...(request.body ?? {}),
        ...(auth ? { common_param: { user_id: auth.realUserID } } : {}),
    };
}
function assertNotOnHold(request, authContext) {
    const hold = accountHoldOf(authContext);
    if (hold && isAccountHoldBlockedPluginRequest(request.method, request.path)) {
        throw accountOnHoldTransportError(hold);
    }
}
/** 失败响应的包体只用来认 40321；读不出来就当没有。 */
async function readTextQuietly(response) {
    try {
        return await response.text();
    }
    catch {
        return '';
    }
}
export class PluginSystemCloudTransportError extends Error {
    code;
    status;
    business;
    constructor(code, message, status, 
    /** archon_biz `base_resp` rejection detail, present only for `BUSINESS_ERROR`. */
    business) {
        super(message);
        this.code = code;
        this.status = status;
        this.business = business;
        this.name = 'PluginSystemCloudTransportError';
    }
}
/** Signed archon_biz transport owned by the Desktop utility runtime. */
export class PluginSystemCloudTransport {
    options;
    nowMs;
    timeoutMs;
    downloadTimeoutMs;
    constructor(options) {
        this.options = options;
        const baseUrl = options.baseUrl.trim();
        if (!/^https?:\/\//u.test(baseUrl)) {
            throw new PluginSystemCloudTransportError('BASE_URL_INVALID', 'Plugin System Cloud base URL is invalid');
        }
        this.nowMs = options.nowMs ?? Date.now;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    }
    currentLane() {
        return this.options.laneGetter ? this.options.laneGetter() : this.options.lane;
    }
    appVersionOf() {
        return this.options.appVersion;
    }
    async request(request) {
        const rawAuthContext = resolveAuthContext(request, this.options.authContextGetter);
        assertNotOnHold(request, rawAuthContext);
        // 这次请求带的登录态：被动上报按它判断归属，切换账号后迟到的拒绝不会记到新账号上。
        const sender = accountHoldSenderOf(rawAuthContext);
        const loginEpoch = rawAuthContext?.loginEpoch;
        const auth = readAuth(rawAuthContext, request.auth);
        const dispatchOnce = async (currentAuth, notifyDispatch) => {
            const now = this.nowMs();
            const route = buildRoute(request.path, request.query);
            const publicParams = buildPublicParams({
                now,
                appVersion: this.appVersionOf(),
                userId: currentAuth?.realUserID,
            });
            const signedPath = appendQuery(route, publicParams);
            const body = buildRequestBody(request, currentAuth);
            const bodyText = body ? JSON.stringify(body) : '';
            const signal = composeSignal(request.signal, request.timeoutMs ?? this.timeoutMs);
            const responsePromise = this.options.fetchImpl(joinUrl(this.options.baseUrl, signedPath), {
                method: request.method,
                headers: buildHeaders({
                    auth: currentAuth,
                    body,
                    bodyText,
                    now,
                    signedPath,
                    previewSecret: this.options.previewSecret,
                    lane: this.currentLane(),
                }),
                ...(bodyText ? { body: bodyText } : {}),
                signal,
            });
            if (notifyDispatch)
                request.onDispatch?.();
            return responsePromise;
        };
        let response;
        try {
            response = await dispatchOnce(auth, true);
            if (response.status === 401) {
                const refreshedAuth = await this.refreshAuth(request, auth, loginEpoch);
                if (refreshedAuth)
                    response = await dispatchOnce(refreshedAuth, false);
            }
        }
        catch (error) {
            throw transportFailure(error);
        }
        if (!response.ok) {
            await this.refuseServerHold(response, sender);
            throw new PluginSystemCloudTransportError('HTTP_ERROR', `Plugin Cloud request failed with HTTP ${response.status}`, response.status);
        }
        let payload;
        try {
            payload = await response.json();
        }
        catch {
            throw new PluginSystemCloudTransportError('RESPONSE_INVALID', 'Plugin System Cloud response is not JSON');
        }
        this.reportAccountHold(payload, sender);
        const holdError = serverAccountHoldError(payload);
        if (holdError)
            throw holdError;
        assertBusinessSuccess(payload);
        return payload;
    }
    async refreshAuth(request, previousAuth, loginEpoch) {
        if (request.authContext !== undefined ||
            !previousAuth?.accessToken ||
            !this.options.authContextInvalidator ||
            this.options.authContextGetter()?.loginEpoch !== loginEpoch) {
            return undefined;
        }
        await this.options.authContextInvalidator(previousAuth.accessToken, loginEpoch);
        const currentContext = this.options.authContextGetter();
        if (currentContext?.loginEpoch !== loginEpoch)
            return undefined;
        const currentAuth = readAuth(currentContext, request.auth);
        return currentAuth?.accessToken === previousAuth.accessToken ? undefined : currentAuth;
    }
    /**
     * 非 2xx 响应：先被动上报，再看是不是服务端兜底的 40321。
     * 本地标记过期时请求已经发出去了，这里不认出来，出口就会退化成通用错误。
     */
    async refuseServerHold(response, sender) {
        // 非 2xx 的响应文本只解析一次：上报和出口映射读同一份结果。
        const payload = parseJsonQuietly(await readTextQuietly(response));
        // 解析不出来（例如代理错误页）就不是一次封控应答，不上报。
        if (payload !== undefined)
            this.reportAccountHold(payload, sender);
        const holdError = serverAccountHoldError(payload);
        if (holdError)
            throw holdError;
    }
    reportAccountHold(payload, sender) {
        this.options.accountHoldReporter?.(payload, sender);
    }
    /**
     * Streams a download into a new file. `maxBytes` bounds it and defaults to the package contract
     * archive limit; a caller whose archives may be larger passes its own bound.
     */
    async downloadToFile(url, targetPath, signal, maxBytes = PLUGIN_PACKAGE_V1_LIMITS.maxArchiveBytes) {
        const parsed = parseDownloadUrl(url);
        const deadline = new DownloadDeadline(this.downloadTimeoutMs, signal);
        try {
            let response;
            try {
                response = await this.options.fetchImpl(parsed, { method: 'GET', signal: deadline.signal });
            }
            catch (error) {
                throw transportFailure(error);
            }
            if (!response.ok || !response.body) {
                throw new PluginSystemCloudTransportError('DOWNLOAD_HTTP_ERROR', `Plugin package download failed with HTTP ${response.status}`, response.status);
            }
            const announced = Number(response.headers.get('content-length'));
            deadline.allowFor(Number.isFinite(announced) && announced > 0 ? announced : maxBytes);
            await writeBoundedBody(response, targetPath, maxBytes);
        }
        finally {
            deadline.clear();
        }
    }
}
/**
 * 服务端回的 40321 兜底：本地标记过期时请求已经发出去了。
 *
 * 识别规则只有一份：`isAccountOnHoldPayload`。服务端产生封控拒绝的只有 biz-gateway 和
 * archon_biz 两处中间件，两处都同时写顶层 `errorCode: 40321` 和 `account_hold` 对象；
 * HTTP 200 的形态另带 `base_resp`，它的 `status_code` 是 1400011471 而不是 40321。
 * 文案用服务端给的结束时间，读不到就退回不带结束时间的固定说明。
 */
function serverAccountHoldError(payload) {
    if (!isAccountOnHoldPayload(payload))
        return undefined;
    const endAt = readAccountHoldWindowFromPayload(payload)?.endAt;
    return new PluginSystemCloudTransportError(ACCOUNT_ON_HOLD_CODE, accountOnHoldToolText(endAt));
}
function parseJsonQuietly(text) {
    if (!text)
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
function accountOnHoldTransportError(hold) {
    return new PluginSystemCloudTransportError(ACCOUNT_ON_HOLD_CODE, accountOnHoldToolText(accountHoldDisplayEndAt(hold)));
}
function resolveAuthContext(request, getter) {
    return request.authContext === undefined ? getter() : request.authContext;
}
function buildPublicParams(input) {
    const region = getRuntimeRegion();
    return {
        device_platform: 'web',
        biz_id: 3,
        app_id: '3001',
        version_code: '22201',
        unix: input.now,
        timezone_offset: new Date(input.now).getTimezoneOffset() * -60,
        sys_language: region === 'en' ? 'en' : 'zh',
        lang: region === 'en' ? 'en' : 'zh',
        device_id: 0,
        ...(input.userId ? { user_id: input.userId } : {}),
        client: 'desktop',
        region,
        is_desktop: 1,
        ...(input.appVersion ? { desktop_version: input.appVersion } : {}),
    };
}
function buildHeaders(input) {
    const second = Math.floor(input.now / 1000);
    const yyBody = input.body ? JSON.stringify(input.body) : '{}';
    const headers = {
        'content-type': 'application/json',
        yy: md5(`${encodeURIComponent(input.signedPath)}_${yyBody}${md5(String(input.now))}${YY_SUFFIX}`),
        'x-timestamp': String(second),
        'x-signature': md5(`${second}${SIGNATURE_SALT}${input.bodyText}`),
    };
    if (input.auth)
        headers.Authorization = `Bearer ${input.auth.accessToken}`;
    if (input.previewSecret?.trim()) {
        headers['X-Minimax-Agent-Preview-Secret'] = input.previewSecret.trim();
    }
    if (input.lane?.trim()) {
        headers.lane = input.lane.trim();
        headers.bedrock_lane = input.lane.trim();
        headers['bedrock-lane'] = input.lane.trim();
    }
    return headers;
}
function readAuth(context, mode) {
    if (mode === 'none')
        return undefined;
    const accessToken = context?.accessToken?.trim();
    const realUserID = context?.realUserID?.trim();
    if (accessToken && realUserID)
        return { accessToken, realUserID };
    if (mode === 'required') {
        throw new PluginSystemCloudTransportError('AUTH_REQUIRED', 'Plugin System Cloud request requires login');
    }
    return undefined;
}
function buildRoute(path, query) {
    if (!path.startsWith('/') || path.includes('://')) {
        throw new PluginSystemCloudTransportError('PATH_INVALID', 'Plugin System Cloud request path is invalid');
    }
    return appendQuery(path, query ?? {});
}
function appendQuery(value, query) {
    const [pathname, existing = ''] = value.split('?', 2);
    const params = new URLSearchParams(existing);
    for (const [key, item] of Object.entries(query)) {
        if (item !== undefined)
            params.set(key, String(item));
    }
    const suffix = params.toString();
    return suffix ? `${pathname}?${suffix}` : (pathname ?? value);
}
function joinUrl(baseUrl, path) {
    return `${baseUrl.replace(/\/+$/u, '')}${path}`;
}
function parseDownloadUrl(value) {
    let parsed;
    try {
        parsed = new URL(value);
    }
    catch {
        throw new PluginSystemCloudTransportError('DOWNLOAD_URL_INVALID', 'Plugin download URL is invalid');
    }
    if (parsed.protocol !== 'https:' &&
        parsed.hostname !== '127.0.0.1' &&
        parsed.hostname !== 'localhost') {
        throw new PluginSystemCloudTransportError('DOWNLOAD_URL_INVALID', 'Plugin download URL must use HTTPS');
    }
    return parsed.toString();
}
/**
 * How long one download may take. It starts as the transport's download timeout, which is the
 * budget for an archive within the package contract limit. Once the response tells that more
 * bytes are coming (its announced size, or the caller's bound when it announces none), the budget
 * grows in proportion: a larger archive is held to the same minimum transfer rate, not to the
 * same time. A download within the contract limit keeps exactly the timeout it always had.
 */
class DownloadDeadline {
    timeoutMs;
    signal;
    controller = new AbortController();
    startedAtMs = Date.now();
    timer;
    constructor(timeoutMs, signal) {
        this.timeoutMs = timeoutMs;
        this.timer = this.arm(timeoutMs);
        this.signal = signal
            ? AbortSignal.any([signal, this.controller.signal])
            : this.controller.signal;
    }
    allowFor(expectedBytes) {
        const scale = expectedBytes / PLUGIN_PACKAGE_V1_LIMITS.maxArchiveBytes;
        if (!(scale > 1))
            return;
        clearTimeout(this.timer);
        this.timer = this.arm(Math.ceil(this.timeoutMs * scale) - (Date.now() - this.startedAtMs));
    }
    clear() {
        clearTimeout(this.timer);
    }
    arm(delayMs) {
        const timer = setTimeout(() => this.controller.abort(new DOMException('The download timed out', 'TimeoutError')), Math.max(0, delayMs));
        timer.unref?.();
        return timer;
    }
}
function composeSignal(signal, timeoutMs) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
function assertBusinessSuccess(payload) {
    if (!isRecord(payload)) {
        throw new PluginSystemCloudTransportError('RESPONSE_INVALID', 'Plugin System Cloud response is invalid');
    }
    const base = readRecord(payload, 'base_resp', 'baseResp');
    if (!base)
        return;
    const status = readNumber(base, 'status_code', 'statusCode');
    if (status !== undefined && status !== 0) {
        const statusMessage = base.status_message ?? base.statusMessage;
        throw new PluginSystemCloudTransportError('BUSINESS_ERROR', 'Plugin System Cloud request was rejected', undefined, {
            statusCode: status,
            ...(typeof statusMessage === 'string' ? { statusMessage } : {}),
        });
    }
}
async function writeBoundedBody(response, targetPath, maxBytes) {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw new PluginSystemCloudTransportError('DOWNLOAD_TOO_LARGE', 'Plugin package exceeds the byte limit');
    }
    const reader = response.body?.getReader();
    if (!reader)
        throw new PluginSystemCloudTransportError('DOWNLOAD_EMPTY', 'Plugin package body is empty');
    const handle = await open(targetPath, 'wx', 0o600);
    let total = 0;
    let done = false;
    try {
        while (!done) {
            const result = await reader.read();
            if (result.done) {
                done = true;
                continue;
            }
            total += result.value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new PluginSystemCloudTransportError('DOWNLOAD_TOO_LARGE', 'Plugin package exceeds the byte limit');
            }
            await writeFileChunkFully(handle, result.value, () => new PluginSystemCloudTransportError('DOWNLOAD_WRITE_FAILED', 'Plugin package download could not be written completely'));
        }
    }
    finally {
        await handle.close();
    }
}
function transportFailure(error) {
    if (error instanceof PluginSystemCloudTransportError)
        return error;
    const aborted = error instanceof Error && error.name === 'AbortError';
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    if (aborted) {
        return new PluginSystemCloudTransportError('REQUEST_ABORTED', 'Plugin System Cloud request was aborted');
    }
    if (timedOut) {
        return new PluginSystemCloudTransportError('REQUEST_TIMEOUT', 'Plugin System Cloud request timed out');
    }
    return new PluginSystemCloudTransportError('NETWORK_ERROR', 'Plugin System Cloud request failed');
}
function md5(value) {
    return createHash('md5').update(value).digest('hex');
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readRecord(value, snake, camel) {
    const field = value[snake] ?? value[camel];
    return isRecord(field) ? field : undefined;
}
function readNumber(value, snake, camel) {
    const field = value[snake] ?? value[camel];
    return typeof field === 'number' ? field : undefined;
}
//# sourceMappingURL=cloud-transport.js.map