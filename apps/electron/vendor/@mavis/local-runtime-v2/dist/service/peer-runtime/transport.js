import { createRuntimeTransportFetch, } from '@mavis/shared/runtime-transport';
import { createDesktopServiceClient, } from '@mavis/thrift-gen/generated/desktop-service/client';
import { mapPeerTransportError } from './errors.js';
/**
 * Creates a generated DesktopServiceClient backed by a peer RuntimeTransportLink.
 * Maps pre-response 502/503/501/404 transport failures to structured PeerRuntimeError codes.
 */
export function createPeerDesktopServiceClient(link, runtimeId) {
    const transportFetch = createRuntimeTransportFetch({ link });
    const peerFetch = async (input, init) => {
        try {
            const response = await transportFetch(input, init);
            await throwIfPeerTransportStatus(response, runtimeId);
            return response;
        }
        catch (error) {
            if (error instanceof Error && error.name === 'AbortError')
                throw error;
            throw mapPeerTransportError(error, runtimeId);
        }
    };
    return createDesktopServiceClient({
        baseUrl: 'http://ssh-runtime',
        fetch: peerFetch,
    });
}
const TRANSPORT_UNAVAILABLE_CODES = new Set([
    'project_runtime_unavailable',
    'runtime_lost',
    'local_runtime_unavailable',
]);
const PEER_ERROR_STATUSES = new Set([404, 501, 502, 503]);
function isMappedUnavailableStatus(status, code) {
    if (status === 501 || status === 502)
        return true;
    return Boolean(code && TRANSPORT_UNAVAILABLE_CODES.has(code));
}
async function throwIfPeerTransportStatus(response, runtimeId) {
    const status = response.status;
    if (!PEER_ERROR_STATUSES.has(status))
        return;
    const { code, message } = await readResponseErrorPayload(response);
    if (status === 404) {
        if (!isNotFoundPayload(code, message))
            return;
        throw mapPeerTransportError(Object.assign(new Error(message || 'Route not found'), {
            status: 404,
            code: code ?? 'ROUTE_NOT_FOUND',
        }), runtimeId);
    }
    if (isMappedUnavailableStatus(status, code)) {
        throw mapPeerTransportError(Object.assign(new Error(message || `HTTP ${status}`), { status, code }), runtimeId);
    }
}
async function readResponseErrorPayload(response) {
    let text = '';
    try {
        text = await response.clone().text();
    }
    catch {
        return {};
    }
    const parsed = parseJsonObject(text);
    const code = pickString(parsed, 'code') ?? pickString(parsed, 'error');
    const message = pickString(parsed, 'message') ?? (text || undefined);
    return { code, message };
}
function isNotFoundPayload(code, message) {
    if (code === undefined || code === 'NOT_FOUND' || code === 'ROUTE_NOT_FOUND')
        return true;
    return Boolean(message && /route not found|not found/iu.test(message));
}
function pickString(record, key) {
    const value = record?.[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function parseJsonObject(text) {
    if (!text)
        return undefined;
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && !Array.isArray(value)
            ? value
            : undefined;
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=transport.js.map