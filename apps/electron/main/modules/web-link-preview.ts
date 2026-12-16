import { lookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch } from "undici";
import { isInteractiveWebLink } from "@mavis/shared/web-link-preview-policy";
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 8000;
const blockedV4 = new BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
])
    blockedV4.addSubnet(address, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [address, prefix] of [
    ['2001::', 23],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['3fff::', 20],
])
    blockedV6.addSubnet(address, prefix, 'ipv6');
export function isPublicWebLinkAddress(address) {
    if (isIP(address) === 4)
        return !blockedV4.check(address, 'ipv4');
    return (isIP(address) === 6 && globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6'));
}
// Validate the addresses actually used by the connection, including after a redirect.
const publicLookup = (hostname, options, callback) => {
    lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
        if (error ||
            !addresses.length ||
            addresses.some(({ address }) => !isPublicWebLinkAddress(address))) {
            callback(error ?? new Error('Non-public preview destination'), '', 4);
            return;
        }
        const matching = options.family
            ? addresses.filter(({ family }) => family === options.family)
            : addresses;
        if (!matching.length) {
            callback(new Error('No public address for requested family'), '', 4);
        }
        else if (options.all) {
            callback(null, matching);
        }
        else {
            callback(null, matching[0].address, matching[0].family);
        }
    });
};
function publicUrl(value) {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    if (!['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.port ||
        isInteractiveWebLink(url) ||
        (!host.includes('.') && !isIP(host)) ||
        /(^|\.)(localhost|local|internal|lan)$/iu.test(host) ||
        (isIP(host) && !isPublicWebLinkAddress(host)))
        throw new Error('Unsupported preview destination');
    url.hash = '';
    return url;
}
let activeRequests = 0;
const transientNetworkCodes = new Set([
    'EAI_AGAIN',
    'ENOTFOUND',
    'ENETDOWN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'UND_ERR_SOCKET',
]);
const timeoutCodes = new Set([
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
]);
function networkFailure(error, timedOut) {
    if (timedOut)
        return { failure: 'timeout' };
    // Undici wraps transport errors in a TypeError. Policy and parsing failures are terminal.
    for (const detail of [
        error,
        error instanceof Error && 'cause' in error ? error.cause : undefined,
    ]) {
        if (!detail ||
            typeof detail !== 'object' ||
            !('code' in detail) ||
            typeof detail.code !== 'string')
            continue;
        if (timeoutCodes.has(detail.code))
            return { failure: 'timeout' };
        if (transientNetworkCodes.has(detail.code))
            return { failure: 'temporary' };
    }
    return null;
}
function httpFailure(status, retryAfter) {
    if (status === 401 || status === 403)
        return { failure: 'denied' };
    if (![408, 429, 500, 502, 503, 504].includes(status))
        return null;
    const failure = status === 408 || status === 504 ? 'timeout' : 'temporary';
    if (retryAfter || status === 429) {
        const seconds = /^\d+$/u.test(retryAfter ?? '') ? Number(retryAfter) : NaN;
        const retryAt = Number.isFinite(seconds)
            ? Date.now() + seconds * 1000
            : Date.parse(retryAfter ?? '');
        return { failure, retryAt: Number.isFinite(retryAt) ? retryAt : Date.now() + 60000 };
    }
    return { failure };
}
/** Anonymous public HTML only; never use the application's authenticated proxy or cookie store. */
export async function readWebLinkPreview(value) {
    if (typeof value !== 'string' || value.length > 8192)
        return null;
    if (activeRequests >= 4)
        return { failure: 'temporary' };
    activeRequests += 1;
    const dispatcher = new Agent({ connect: { lookup: publicLookup }, connections: 1 });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        let url = publicUrl(value);
        for (let redirects = 0; redirects <= 3; redirects += 1) {
            const response = await fetch(url, {
                dispatcher,
                signal: controller.signal,
                redirect: 'manual',
                credentials: 'omit',
                headers: {
                    Accept: 'text/html,application/xhtml+xml',
                    'User-Agent': 'Mozilla/5.0 (compatible; BunnyLinkPreview/1.0)',
                },
            });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                await response.body?.cancel();
                const location = response.headers.get('location');
                if (!location)
                    return null;
                url = publicUrl(new URL(location, url).href);
                continue;
            }
            const contentType = response.headers.get('content-type') ?? '';
            if (!/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/iu.test(contentType) ||
                !response.ok ||
                !response.body) {
                await response.body?.cancel();
                return httpFailure(response.status, response.headers.get('retry-after'));
            }
            const reader = response.body.getReader();
            const chunks = [];
            let size = 0;
            let headEndTail = '';
            try {
                for (let next = await reader.read(); !next.done; next = await reader.read()) {
                    const chunk = next.value.subarray(0, MAX_BYTES - size);
                    size += chunk.byteLength;
                    chunks.push(chunk);
                    // HTML end tags are ASCII. Retain only a possible partial "</head "
                    // across reads, including whitespace split over several chunks.
                    const scan = (headEndTail +
                        Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1')).replace(/[\t\n\f\r ]+/gu, ' ');
                    if (/<\/head *>/iu.test(scan))
                        break;
                    if (chunk.byteLength < next.value.byteLength)
                        return null;
                    headEndTail = scan.slice(-7);
                }
            }
            finally {
                await reader.cancel();
            }
            const bytes = Buffer.concat(chunks);
            const charset = /charset\s*=\s*["']?([^\s;"'>]+)/iu.exec(contentType)?.[1] ??
                /<meta\b[^>]*charset\s*=\s*["']?([^\s;"'>]+)/iu.exec(bytes.toString('ascii'))?.[1] ??
                'utf-8';
            return { html: new TextDecoder(charset).decode(bytes) };
        }
        return null;
    }
    catch (error) {
        return networkFailure(error, controller.signal.aborted);
    }
    finally {
        clearTimeout(timer);
        controller.abort();
        await dispatcher.destroy();
        activeRequests -= 1;
    }
}
