/**
 * Feishu onboarding OAuth/device-code HTTP client.
 *
 * Migration copy (MR2) of v1 `channels/feishu-onboard-http.ts`, unchanged
 * except imports (session helpers now live in transport/feishu). Kept under
 * `delivery/legacy-http/` because it is consumed only by the onboarding
 * facade; permanent since MR3.
 */
import { FEISHU_ACCOUNTS_BASE_URL, FEISHU_OPEN_API_ORIGIN, LARK_ACCOUNTS_BASE_URL, LARK_OPEN_API_ORIGIN, normalizeFeishuBrand, } from '../../../transport/feishu/feishu-adapter-utils.js';
import { isPendingText, parseJsonObject, readNumber, readPositiveNumber, readRecord, readString, } from '../../../transport/feishu/feishu-onboard-session.js';
export class LocalFeishuOnboardHttpClient {
    fetchImpl;
    accountsBaseUrl;
    openApiBaseUrl;
    larkAccountsBaseUrl;
    larkOpenApiBaseUrl;
    constructor(options) {
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
        this.accountsBaseUrl = (options.accountsBaseUrl ?? FEISHU_ACCOUNTS_BASE_URL).replace(/\/$/u, '');
        this.openApiBaseUrl = (options.openApiBaseUrl ?? FEISHU_OPEN_API_ORIGIN).replace(/\/$/u, '');
        this.larkAccountsBaseUrl = (options.larkAccountsBaseUrl ?? LARK_ACCOUNTS_BASE_URL).replace(/\/$/u, '');
        this.larkOpenApiBaseUrl = (options.larkOpenApiBaseUrl ?? LARK_OPEN_API_ORIGIN).replace(/\/$/u, '');
    }
    /**
     * Initiate app registration. Per the official Feishu/Lark registration
     * protocol, `action=begin` must always hit `accounts.feishu.cn`; initiating
     * directly on `accounts.larksuite.com` causes Lark mobile `ackAppRegistration`
     * to fail with an expired-link error. International Lark tenants are detected
     * from `user_info.tenant_brand` during `pollAppRegistration`, which then
     * switches to `accounts.larksuite.com`.
     */
    async beginAppRegistration() {
        const begin = await this.postRegistration({
            action: 'begin',
            archetype: 'PersonalAgent',
            auth_method: 'client_secret',
            request_user_info: 'open_id tenant_brand',
        }, 'feishu');
        if (!begin.ok)
            return { ok: false, error: begin.error };
        const deviceCode = readString(begin.data, 'device_code');
        const userCode = readString(begin.data, 'user_code');
        const verificationUriComplete = readString(begin.data, 'verification_uri_complete') ??
            (userCode
                ? `${this.openApiBaseUrlFor('feishu')}/page/launcher?user_code=${encodeURIComponent(userCode)}`
                : readString(begin.data, 'verification_uri'));
        if (!deviceCode || !verificationUriComplete) {
            return { ok: false, error: 'app registration device_code or verification_uri missing' };
        }
        return {
            ok: true,
            deviceCode,
            verificationUriComplete,
            ...(userCode ? { userCode } : {}),
            expiresInSec: readPositiveNumber(begin.data, 'expires_in') ?? 300,
            intervalSec: readPositiveNumber(begin.data, 'interval') ?? 5,
        };
    }
    async pollAppRegistration(deviceCode, options) {
        let brand = options?.brand ?? 'feishu';
        let domainSwitched = options?.domainSwitched === true;
        let poll = await this.postRegistration({ action: 'poll', device_code: deviceCode }, brand);
        let userInfo = readRecord(poll.data, 'user_info');
        let tenantBrand = normalizeFeishuBrand(userInfo ? readString(userInfo, 'tenant_brand') : undefined);
        // Match the official larksuite/node-sdk registration flow: once the
        // registration endpoint reports a different `user_info.tenant_brand`
        // (`feishu` <-> `lark`), switch to that brand's accounts host (once only)
        // and immediately re-poll there.
        if (tenantBrand && tenantBrand !== brand && !domainSwitched) {
            brand = tenantBrand;
            domainSwitched = true;
            poll = await this.postRegistration({ action: 'poll', device_code: deviceCode }, brand);
            userInfo = readRecord(poll.data, 'user_info');
            tenantBrand = normalizeFeishuBrand(userInfo ? readString(userInfo, 'tenant_brand') : undefined);
        }
        const resolvedBrand = tenantBrand ?? (domainSwitched ? brand : options?.brand);
        const brandMeta = {
            ...(resolvedBrand ? { brand: resolvedBrand } : {}),
            ...(domainSwitched ? { domainSwitched: true } : {}),
        };
        if (!poll.ok) {
            return isPendingText(poll.error)
                ? { ok: true, pending: true, ...brandMeta }
                : { ok: false, error: poll.error, ...brandMeta };
        }
        const appId = readString(poll.data, 'client_id');
        const appSecret = readString(poll.data, 'client_secret');
        const creatorOpenId = userInfo ? readString(userInfo, 'open_id') : undefined;
        return appId && appSecret
            ? {
                ok: true,
                pending: false,
                appId,
                appSecret,
                creatorOpenId,
                ...brandMeta,
            }
            : { ok: true, pending: true, ...brandMeta };
    }
    async beginUserDeviceCode(appId, options) {
        const body = await this.postForm(`${this.openApiBaseUrlFor(options?.brand)}/open-apis/authen/v1/oidc/device_code`, {
            app_id: appId,
            scope: 'im:message contact:user.id:readonly',
        });
        if (!body.ok)
            return { ok: false, error: body.error };
        const deviceCode = readString(body.data, 'device_code');
        const verificationUriComplete = readString(body.data, 'verification_uri_complete') ??
            readString(body.data, 'verification_uri');
        if (!deviceCode || !verificationUriComplete) {
            return { ok: false, error: 'user device_code or verification_uri missing' };
        }
        const userCode = readString(body.data, 'user_code');
        return {
            ok: true,
            deviceCode,
            verificationUriComplete,
            ...(userCode ? { userCode } : {}),
            expiresInSec: readPositiveNumber(body.data, 'expires_in') ?? 300,
            intervalSec: readPositiveNumber(body.data, 'interval') ?? 5,
        };
    }
    async pollUserToken(session) {
        const body = await this.postForm(`${this.openApiBaseUrlFor(session.brand)}/open-apis/authen/v1/oidc/device_token`, {
            app_id: session.appId ?? '',
            app_secret: session.appSecret ?? '',
            device_code: session.userDeviceCode ?? '',
        });
        if (!body.ok) {
            return isPendingText(body.error)
                ? { ok: true, pending: true }
                : { ok: false, error: body.error };
        }
        const payload = readRecord(body.data, 'data') ?? body.data;
        const accessToken = readString(payload, 'access_token');
        if (!accessToken)
            return { ok: true, pending: true };
        const openId = readString(payload, 'open_id');
        const name = readString(payload, 'name');
        return { ok: true, pending: false, ...(openId ? { openId } : {}), ...(name ? { name } : {}) };
    }
    accountsBaseUrlFor(brand) {
        return brand === 'lark' ? this.larkAccountsBaseUrl : this.accountsBaseUrl;
    }
    openApiBaseUrlFor(brand) {
        return brand === 'lark' ? this.larkOpenApiBaseUrl : this.openApiBaseUrl;
    }
    postRegistration(fields, brand) {
        return this.postForm(`${this.accountsBaseUrlFor(brand)}/oauth/v1/app/registration`, fields);
    }
    async postForm(url, fields) {
        const response = await this.fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(fields).toString(),
        });
        let text = '';
        try {
            text = await response.text();
        }
        catch {
            // Body read failure degrades to an empty payload; the status check
            // below still reports the HTTP failure.
        }
        const data = parseJsonObject(text);
        const dataError = readString(data, 'error');
        if (!response.ok) {
            return { ok: false, error: dataError ?? (text || `HTTP ${response.status}`), data };
        }
        if (dataError) {
            return { ok: false, error: dataError, data };
        }
        const code = readNumber(data, 'code');
        if (code !== undefined && code !== 0) {
            return { ok: false, error: readString(data, 'msg') ?? `code ${code}`, data };
        }
        return { ok: true, data };
    }
}
//# sourceMappingURL=feishu-onboard-http.js.map