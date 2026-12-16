import { ExtensionServiceError } from '../errors.js';
import { HTTP_FETCH_LIMITS } from '../services/quota.js';
/**
 * The one rule for what `ctx.http.fetch` may be given, for the host's service and the test driver.
 * Under `sdk/` because the packaged test Worker cannot load the service (see `theme-set.ts`).
 */
export function readHttpFetchRequest(url, init) {
    const target = readUrl(url);
    const { method = 'GET', headers = {}, body, ...others } = readInit(init);
    const [unknownKey] = Object.keys(others);
    if (unknownKey !== undefined)
        throw invalid(`init.${unknownKey} is not supported`);
    if (typeof method !== 'string' || !method)
        throw invalid('init.method must be a non-empty string');
    if (!isStringRecord(headers))
        throw invalid('init.headers must be an object of string values');
    if (body !== undefined && typeof body !== 'string')
        throw invalid('init.body must be a string');
    if (body !== undefined && body.length > HTTP_FETCH_LIMITS.bodyMaxLength) {
        throw invalid(`init.body is over ${HTTP_FETCH_LIMITS.bodyMaxLength} characters`);
    }
    const sentHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'host'));
    return {
        url: target.href,
        host: target.host,
        method: buildableMethod(target, method, sentHeaders, body !== undefined),
        headers: sentHeaders,
        ...(body === undefined ? {} : { body }),
    };
}
function readUrl(url) {
    const target = typeof url === 'string' && URL.canParse(url) ? new URL(url) : undefined;
    if (!target || !['http:', 'https:'].includes(target.protocol)) {
        throw invalid('http.fetch takes an absolute http or https URL');
    }
    if (target.username || target.password)
        throw invalid('the URL must not carry credentials');
    return target;
}
function readInit(init) {
    if (init === undefined || init === null)
        return {};
    if (!isPlainRecord(init))
        throw invalid('init must be an object');
    return init;
}
/**
 * An object literal from any realm (the plugin's VM included): not an array, `Date`, `Map`, class
 * instance or anything with symbol keys, whose `toJSON` or own fields could stand in for it.
 */
export function isPlainRecord(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const proto = Object.getPrototypeOf(value);
    return ((proto === null || Object.getPrototypeOf(proto) === null) &&
        Object.prototype.toString.call(value) === '[object Object]' &&
        Object.getOwnPropertySymbols(value).length === 0);
}
function isStringRecord(value) {
    return isPlainRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}
/**
 * Builds the request once so that what `fetch` would refuse is told from a network failure; the
 * result is the method as `fetch` sends it (`post` is `POST`).
 */
function buildableMethod(target, method, headers, hasBody) {
    try {
        return new Request(target, { method, headers, ...(hasBody ? { body: '' } : {}) }).method;
    }
    catch (error) {
        throw invalid(refusedRequest(error));
    }
}
/** Why `fetch` refuses to build a request; its sentence quotes a refused header, maybe a secret. */
function refusedRequest(error) {
    if (!(error instanceof Error))
        return 'fetch refuses this request';
    return error.message.replace(/".*"/su, '"..."');
}
function invalid(message) {
    return new ExtensionServiceError('ARGUMENT_INVALID', message);
}
//# sourceMappingURL=http-request.js.map