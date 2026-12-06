import { createReadStream } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { isSafeProtocolPathSegment } from "../plugin-appearance/protocol";
export let HTML_THUMBNAIL_PROTOCOL = 'mcode-html-thumb';
export let HTML_THUMBNAIL_PARTITION = 'html-thumbnail-capture';
export let HTML_THUMBNAIL_ENTRY_MAX_BYTES = 8 * 1024 * 1024;
export let HTML_THUMBNAIL_RESOURCE_MAX_BYTES = 8 * 1024 * 1024;
export let MAX_HTML_THUMBNAIL_SUBREQUESTS = 32;
export let MAX_HTML_THUMBNAIL_TOTAL_BYTES = 16 * 1024 * 1024;
// Aligned with WorkspaceHtmlFrame's offline CSP (html-preview-resource.ts): workspace scripts,
// styles, images, and fonts resolve inside the lease origin while network egress stays blocked.
export let HTML_THUMBNAIL_DOCUMENT_CSP = [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:",
    "style-src 'self' 'unsafe-inline' blob: data:",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' data: blob:",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "worker-src 'self' blob:",
    "base-uri 'self'",
    "form-action 'none'",
].join('; ');
const SVG_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";
const LEASE_TOKEN_PATTERN = /^[0-9a-f]{32}$/;
// Only static visual/script/style/font render assets; arbitrary data files (.json/.txt/.xml/.map)
// are excluded so thumbnails do not read non-rendering workspace data.
const HTML_THUMBNAIL_MIME_TYPES = {
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.css': 'text/css; charset=utf-8',
    '.gif': 'image/gif',
    '.htm': 'text/html; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.otf': 'font/otf',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
};
function isSafeSegment(segment) {
    return isSafeProtocolPathSegment(segment, { rejectControlChars: true });
}
export function isPathContained(rootDir, candidatePath) {
    const relative = path.relative(rootDir, candidatePath);
    return (relative !== '' &&
        relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative));
}
export function encodeHtmlThumbnailRoutePath(relativePath) {
    return relativePath
        .replace(/\\/g, '/')
        .split('/')
        .filter(Boolean)
        .map((segment) => encodeURIComponent(segment))
        .join('/');
}
export function normalizeHtmlThumbnailRoutePath(relativePath) {
    if (!relativePath || relativePath.length > 1024 || /[\u0000-\u001f\u007f]/.test(relativePath)) {
        return null;
    }
    const normalized = relativePath.replace(/\\/g, '/');
    if (normalized.startsWith('/'))
        return null;
    const segments = normalized.split('/');
    if (segments.length === 0 || !segments.every(isSafeSegment))
        return null;
    return segments.join('/');
}
export function buildHtmlThumbnailEntryUrl(token, entryRoutePath) {
    return `${HTML_THUMBNAIL_PROTOCOL}://${token}/${encodeHtmlThumbnailRoutePath(entryRoutePath)}`;
}
export function parseHtmlThumbnailUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        return null;
    }
    if (parsed.protocol !== `${HTML_THUMBNAIL_PROTOCOL}:`)
        return null;
    if (!LEASE_TOKEN_PATTERN.test(parsed.hostname) ||
        parsed.username ||
        parsed.password ||
        parsed.port) {
        return null;
    }
    if (/%2e|%2f|%5c/i.test(parsed.pathname))
        return null;
    const rawSegments = parsed.pathname
        .split('/')
        .slice(1)
        .filter((part, idx, arr) => {
        return !(idx === arr.length - 1 && part === '' && arr.length > 1);
    });
    if (rawSegments.length === 0)
        return null;
    let segments;
    try {
        segments = rawSegments.map((segment) => decodeURIComponent(segment));
    }
    catch {
        return null;
    }
    if (!segments.every(isSafeSegment))
        return null;
    return {
        token: parsed.hostname,
        segments,
        routePath: segments.join('/'),
    };
}
async function resolveScopedFile(lease, parsed) {
    try {
        if (lease.scope.kind === 'exact-file') {
            if (parsed.routePath !== lease.scope.entryRoutePath)
                return null;
            const info = await lstat(lease.scope.filePath);
            if (!info.isFile() || info.isSymbolicLink())
                return null;
            if (info.size > HTML_THUMBNAIL_ENTRY_MAX_BYTES)
                return null;
            return { filePath: lease.scope.filePath, sizeBytes: info.size };
        }
        const candidate = path.join(lease.scope.rootDir, ...parsed.segments);
        if (!isPathContained(lease.scope.rootDir, candidate))
            return null;
        const realFile = await realpath(candidate);
        if (!isPathContained(lease.scope.rootDir, realFile))
            return null;
        const info = await stat(realFile);
        if (!info.isFile() || info.size > HTML_THUMBNAIL_RESOURCE_MAX_BYTES)
            return null;
        return { filePath: realFile, sizeBytes: info.size };
    }
    catch {
        return null;
    }
}
function emptyErrorResponse(status) {
    return new Response(null, {
        status,
        headers: {
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'",
            'X-Content-Type-Options': 'nosniff',
        },
    });
}
export function createHtmlThumbnailProtocolHandler(resolveLease) {
    return async (request) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return emptyErrorResponse(405);
        }
        const parsed = parseHtmlThumbnailUrl(request.url);
        if (!parsed)
            return emptyErrorResponse(404);
        const lease = resolveLease(parsed.token);
        if (!lease)
            return emptyErrorResponse(404);
        const ext = path.extname(parsed.segments[parsed.segments.length - 1] ?? '').toLowerCase();
        const contentType = HTML_THUMBNAIL_MIME_TYPES[ext];
        if (!contentType)
            return emptyErrorResponse(415);
        const currentRequests = lease.requestsServed ?? 0;
        if (currentRequests >= MAX_HTML_THUMBNAIL_SUBREQUESTS) {
            return emptyErrorResponse(429);
        }
        // Claim the subrequest slot synchronously before awaiting filesystem I/O so
        // parallel subresource fetches cannot overwrite each other's counter.
        lease.requestsServed = currentRequests + 1;
        const resolved = await resolveScopedFile(lease, parsed);
        if (!resolved)
            return emptyErrorResponse(404);
        // Re-read bytesServed synchronously after the await so parallel resolves accumulate.
        const currentBytes = lease.bytesServed ?? 0;
        if (currentBytes + resolved.sizeBytes > MAX_HTML_THUMBNAIL_TOTAL_BYTES) {
            return emptyErrorResponse(413);
        }
        lease.bytesServed = currentBytes + resolved.sizeBytes;
        const headers = new Headers({
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store',
            'Content-Length': String(resolved.sizeBytes),
            'Content-Type': contentType,
            'X-Content-Type-Options': 'nosniff',
        });
        if (contentType.startsWith('text/html')) {
            headers.set('Content-Security-Policy', HTML_THUMBNAIL_DOCUMENT_CSP);
        }
        else if (contentType === 'image/svg+xml') {
            headers.set('Content-Security-Policy', SVG_CSP);
        }
        if (request.method === 'HEAD' || resolved.sizeBytes === 0) {
            return new Response(null, { status: 200, headers });
        }
        const stream = Readable.toWeb(createReadStream(resolved.filePath));
        return new Response(stream, { status: 200, headers });
    };
}
