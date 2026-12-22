import { logger } from '../../../infra/logging/logger.js';
import { LocalMatrixClient } from '../../matrix/index.js';
/** @internal Exported only for focused tests. */
export const WEBSITE_STATE_GET_PATH = '/mavis/api/v1/drive/websites/state/get';
/** @internal Exported only for focused tests. */
export const WEBSITE_LIST_PATH = '/mavis/api/v1/drive/websites/list';
const WEBSITE_LIST_MAX_OFFSET = 2_147_483_647;
/** @internal Exported only for focused tests. */
export const WEBSITE_TRAFFIC_GET_PATH = '/mavis/api/v1/drive/websites/traffic/get';
/** @internal Exported only for focused tests. */
export const WEBSITE_WATERMARK_UPDATE_PATH = '/mavis/api/v1/drive/websites/watermark/update';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_CHECK_PATH = '/mavis/api/v1/drive/websites/alias/check';
/** @internal Exported only for focused tests. */
export const WEBSITE_NAME_UPDATE_PATH = '/mavis/api/v1/drive/websites/name/update';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_SET_PATH = '/mavis/api/v1/drive/websites/alias/set';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_UNBIND_PATH = '/mavis/api/v1/drive/websites/alias/unbind';
/** @internal Exported only for focused tests. */
export const WEBSITE_ALIAS_REMOVE_PATH = '/mavis/api/v1/drive/websites/alias/remove';
/** @internal Exported only for focused tests. */
export const WEBSITE_DEPLOYMENT_CANCEL_PATH = '/mavis/api/v1/drive/websites/deployment/cancel';
/** @internal Exported only for focused tests. */
export const WEBSITE_UNPUBLISH_PATH = '/mavis/api/v1/drive/websites/deployment/unpublish';
/** @internal Exported only for focused tests. */
export const WEBSITE_REPUBLISH_PATH = '/mavis/api/v1/drive/websites/deployment/republish';
/** @internal Exported only for focused tests. */
export const WEBSITE_PROJECT_SOURCE_DOWNLOAD_URL_PATH = '/mavis/api/v1/drive/websites/project-source/download-url';
export class LocalWebsiteManagementClient {
    gateway;
    constructor(options = {}) {
        this.gateway =
            options.gateway ??
                new LocalMatrixClient({
                    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
                    ...(options.authContext ? { authContext: options.authContext } : {}),
                    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
                    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
                    ...(options.accountHoldReporter
                        ? { accountHoldReporter: options.accountHoldReporter }
                        : {}),
                    routingContextGetter: options.routingContextGetter,
                });
    }
    listWebsites(offset, limit, sort = {}, signal) {
        return this.post('list', WEBSITE_LIST_PATH, { ...requireWebsitePage(offset, limit), ...requireWebsiteListSort(sort) }, signal);
    }
    getState(nodeId, signal) {
        return this.post('state_get', WEBSITE_STATE_GET_PATH, { node_id: requireNodeId(nodeId) }, signal);
    }
    getTraffic(nodeId, days, query = {}, signal) {
        const body = {
            node_id: requireNodeId(nodeId),
            days: requireWebsiteTrafficDays(days),
        };
        if (query.path !== undefined) {
            body.path = query.path;
        }
        if (query.granularity !== undefined) {
            body.granularity = requireWebsiteTrafficGranularity(query.granularity);
        }
        return this.post('traffic_get', WEBSITE_TRAFFIC_GET_PATH, body, signal);
    }
    updateWatermark(nodeId, enabled, signal) {
        if (typeof enabled !== 'boolean')
            throw new Error('watermark_enabled must be a boolean.');
        return this.post('watermark_update', WEBSITE_WATERMARK_UPDATE_PATH, { node_id: requireNodeId(nodeId), watermark_enabled: enabled }, signal);
    }
    updateName(nodeId, displayName, signal) {
        const normalizedDisplayName = displayName.trim();
        if (!normalizedDisplayName)
            throw new Error('display_name must not be empty.');
        return this.post('name_update', WEBSITE_NAME_UPDATE_PATH, { node_id: requireNodeId(nodeId), display_name: normalizedDisplayName }, signal);
    }
    setAlias(nodeId, alias, signal) {
        return this.post('alias_set', WEBSITE_ALIAS_SET_PATH, { node_id: requireNodeId(nodeId), alias: requireAlias(alias) }, signal);
    }
    /**
     * An availability probe also runs before a first publish, when the account has
     * no site yet: an empty `node_id` is sent as is and the service answers for the
     * name globally. Every other method still requires a node id.
     */
    checkAlias(nodeId, alias, signal) {
        const normalizedNodeId = nodeId.trim();
        return this.post('alias_check', WEBSITE_ALIAS_CHECK_PATH, { node_id: normalizedNodeId, alias: requireAlias(alias) }, signal);
    }
    unbindAlias(nodeId, alias, signal) {
        return this.post('alias_unbind', WEBSITE_ALIAS_UNBIND_PATH, { node_id: requireNodeId(nodeId), alias: requireAlias(alias) }, signal);
    }
    removeAlias(nodeId, signal) {
        return this.post('alias_remove', WEBSITE_ALIAS_REMOVE_PATH, { node_id: requireNodeId(nodeId) }, signal);
    }
    cancel(nodeId, signal) {
        return this.post('cancel', WEBSITE_DEPLOYMENT_CANCEL_PATH, { node_id: requireNodeId(nodeId) }, signal);
    }
    unpublish(nodeId, signal) {
        return this.post('unpublish', WEBSITE_UNPUBLISH_PATH, { node_id: requireNodeId(nodeId) }, signal);
    }
    republish(nodeId, signal) {
        return this.post('republish', WEBSITE_REPUBLISH_PATH, { node_id: requireNodeId(nodeId) }, signal);
    }
    getProjectSourceDownloadUrl(nodeId, signal) {
        return this.post('project_source_download_url', WEBSITE_PROJECT_SOURCE_DOWNLOAD_URL_PATH, { node_id: requireNodeId(nodeId) }, signal);
    }
    /**
     * One structured line per gateway call. It carries the operation, how long the
     * call took and the codes the service returned — never a token, a signed URL or
     * the free text of a request or answer. Logging never changes what the caller
     * receives: the answer and any thrown error pass through unchanged.
     */
    async post(operation, pathname, body, signal) {
        const startedAt = Date.now();
        try {
            const response = await this.gateway.postGatewayJson(pathname, body, signal);
            logWebsiteManagementAnswer(operation, response, Date.now() - startedAt);
            return response;
        }
        catch (error) {
            logger.warn(websiteManagementErrorFields(operation, error, Date.now() - startedAt), 'website management request failed');
            throw error;
        }
    }
}
/** The codes a rejected answer carries; the answer body itself is never logged. */
function websiteManagementRejectionFields(operation, response, durationMs, codes) {
    const errorCode = safeErrorCode(response.error_code);
    const entitlementDenialPresent = response.entitlement_denial !== undefined && response.entitlement_denial !== null;
    return {
        operation,
        result: 'rejected',
        duration_ms: durationMs,
        ...(codes.baseStatusCode !== 0 ? { base_status_code: codes.baseStatusCode } : {}),
        ...(codes.code !== undefined ? { code: codes.code } : {}),
        ...(errorCode ? { error_code: errorCode } : {}),
        ...(entitlementDenialPresent ? { entitlement_denial_present: true } : {}),
    };
}
function logWebsiteManagementAnswer(operation, response, durationMs) {
    const baseStatusCode = numberValue(recordValue(response.base_resp)?.status_code) ?? 0;
    const code = numberValue(response.code);
    if (baseStatusCode === 0 && (code === undefined || code === 0)) {
        const availability = operation === 'alias_check' ? numberValue(response.availability) : undefined;
        logger.info({
            operation,
            result: 'ok',
            duration_ms: durationMs,
            ...(availability === undefined ? {} : { availability }),
        }, 'website management request completed');
        return;
    }
    logger.warn(websiteManagementRejectionFields(operation, response, durationMs, { baseStatusCode, code }), 'website management request rejected');
}
/**
 * The fixed fields a failed call logs. A gateway HTTP error carries the response
 * body in its message, stack, `responsePreview` and `serverMessage`, and that body
 * may hold a signed download URL, so the thrown value itself never reaches the log.
 */
function websiteManagementErrorFields(operation, error, durationMs) {
    const errorName = error instanceof Error && error.name.trim() ? error.name.trim() : 'NonError';
    const httpStatus = readHttpStatus(error);
    const errorCode = safeErrorCode(readErrorProperty(error, 'errorCode'));
    return {
        operation,
        result: 'error',
        duration_ms: durationMs,
        error_name: errorName,
        ...(httpStatus === undefined ? {} : { http_status: httpStatus }),
        ...(errorCode === undefined ? {} : { error_code: errorCode }),
    };
}
/** An error code is a fixed identifier; free text, URLs and whitespace never pass. */
const SAFE_ERROR_CODE_RE = /^(?:[A-Z][A-Z0-9_]{0,127}|[0-9]{1,16})$/u;
function safeErrorCode(value) {
    return typeof value === 'string' && SAFE_ERROR_CODE_RE.test(value) ? value : undefined;
}
function readErrorProperty(error, key) {
    return error !== null && typeof error === 'object'
        ? error[key]
        : undefined;
}
function readHttpStatus(error) {
    const statusCode = readErrorProperty(error, 'statusCode');
    return typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode > 0
        ? statusCode
        : undefined;
}
function recordValue(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
function numberValue(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function requireNodeId(nodeId) {
    const normalized = nodeId.trim();
    if (!normalized)
        throw new Error('node_id is required.');
    return normalized;
}
function requireAlias(alias) {
    const normalized = typeof alias === 'string' ? alias.trim() : '';
    if (!normalized)
        throw new Error('alias must not be empty.');
    return normalized;
}
function requireWebsitePage(offset, limit) {
    if (!Number.isInteger(offset) || offset < 0 || offset > WEBSITE_LIST_MAX_OFFSET) {
        throw new Error(`offset must be an integer between 0 and ${WEBSITE_LIST_MAX_OFFSET}.`);
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('limit must be an integer between 1 and 100.');
    }
    return { offset, limit };
}
function requireWebsiteListSort(sort) {
    const sortBy = sort.sortBy ?? 'updated_at';
    const sortOrder = sort.sortOrder ?? 'desc';
    if (sortBy !== 'deployed_at' && sortBy !== 'updated_at') {
        throw new Error('sort_by must be deployed_at or updated_at.');
    }
    if (sortOrder !== 'asc' && sortOrder !== 'desc') {
        throw new Error('sort_order must be asc or desc.');
    }
    return { sort_by: sortBy, sort_order: sortOrder };
}
function requireWebsiteTrafficDays(days) {
    if (days !== 7 && days !== 30)
        throw new Error('days must be 7 or 30.');
    return days;
}
function requireWebsiteTrafficGranularity(granularity) {
    if (granularity !== 'hour' && granularity !== 'day') {
        throw new Error('granularity must be hour or day.');
    }
    return granularity;
}
export { WEBSITE_LIST_MAX_OFFSET };
//# sourceMappingURL=local-website-management-client.js.map