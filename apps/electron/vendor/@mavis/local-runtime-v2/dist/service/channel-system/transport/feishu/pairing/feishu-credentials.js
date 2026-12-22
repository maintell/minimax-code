/**
 * Feishu / Lark open-platform credential verification for the desktop AKSK pairing.
 *
 * Defaults to the mainland Feishu origin (`https://open.feishu.cn`) when no
 * brand/domain is specified, and routes to `https://open.larksuite.com` when
 * `brand === 'lark'`.
 *
 * Neither the App Secret nor the returned `tenant_access_token` may appear in
 * any error message or log line produced by this module — every failure is
 * reported as a stable code plus a fixed sentence.
 */
import { LocalImConnectionError } from '../../../binding/im-connection-types.js';
import { FEISHU_OPEN_API_ORIGIN, resolveFeishuOpenApiOrigin, } from '../feishu-adapter-utils.js';
/** @internal Exported only for focused tests. */
export const FEISHU_OPEN_API_BASE = FEISHU_OPEN_API_ORIGIN;
const UNAVAILABLE_MESSAGE = 'Feishu open platform could not be reached. Try again in a moment.';
const INVALID_CREDENTIALS_MESSAGE = 'The Feishu App ID or App Secret is invalid.';
const BOT_NOT_ENABLED_MESSAGE = 'This Feishu app has no bot capability enabled, or its version is not published.';
/**
 * Exchange an App ID / App Secret pair for a `tenant_access_token`.
 * A business refusal (`code != 0` or a missing token) is the caller's
 * credential problem; a transport failure is not.
 */
export async function requestFeishuTenantAccessToken(input) {
    const origin = resolveFeishuOpenApiOrigin(input);
    const payload = await readFeishuJson(`${origin}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: input.appId, app_secret: input.appSecret }),
    }, input.fetchImpl);
    const token = readString(payload.tenant_access_token);
    if (payload.code !== 0 || !token) {
        throw new LocalImConnectionError(400, 'FEISHU_INVALID_CREDENTIALS', INVALID_CREDENTIALS_MESSAGE);
    }
    return token;
}
/**
 * Verify that the credentials can authenticate AND that the app exposes a bot,
 * returning the real app display name used as the binding label.
 */
export async function verifyFeishuCredentials(input) {
    const origin = resolveFeishuOpenApiOrigin(input);
    const token = await requestFeishuTenantAccessToken(input);
    const payload = await readFeishuJson(`${origin}/open-apis/bot/v3/info`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } }, input.fetchImpl);
    const bot = isRecord(payload.bot) ? payload.bot : undefined;
    const appName = bot ? readString(bot.app_name) : undefined;
    if (payload.code !== 0 || !appName) {
        throw new LocalImConnectionError(400, 'FEISHU_BOT_NOT_ENABLED', BOT_NOT_ENABLED_MESSAGE);
    }
    const botOpenId = bot ? readString(bot.open_id) : undefined;
    return { appName, ...(botOpenId ? { botOpenId } : {}) };
}
async function readFeishuJson(url, init, fetchImpl) {
    const request = fetchImpl ?? ((input, options) => fetch(input, options));
    let response;
    try {
        response = await request(url, init);
    }
    catch {
        throw verifyUnavailable();
    }
    if (response.status >= 500)
        throw verifyUnavailable();
    let payload;
    try {
        payload = await response.json();
    }
    catch {
        throw verifyUnavailable();
    }
    if (!isRecord(payload))
        throw verifyUnavailable();
    return payload;
}
function verifyUnavailable() {
    return new LocalImConnectionError(502, 'FEISHU_VERIFY_UNAVAILABLE', UNAVAILABLE_MESSAGE);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
//# sourceMappingURL=feishu-credentials.js.map