import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { PLUGIN_APPEARANCE_FONT_EXTENSIONS, PLUGIN_WALLPAPER_IMAGE_EXTENSIONS, PLUGIN_WALLPAPER_VIDEO_EXTENSIONS } from "@mavis/shared/plugin-appearance";
import { PLUGIN_APPEARANCE_PROTOCOL, isPathInside } from "./cache";
export { PLUGIN_APPEARANCE_PROTOCOL };
// connect-src 'self': a page may fetch its own files (e.g. animation JSON). The page session's
// request filter and protocol handler still serve only that page's directory, so nothing else,
// network included, is reachable.
export let PLUGIN_APPEARANCE_CSP = "default-src mcode-appearance: data: blob: 'unsafe-inline'; connect-src 'self'; frame-src 'none'; object-src 'none'";
// The lists a declaration is validated against: every accepted file can be served.
const FONT_EXTENSIONS = new Set(PLUGIN_APPEARANCE_FONT_EXTENSIONS);
const WALLPAPER_EXTENSIONS = new Set([
    ...PLUGIN_WALLPAPER_IMAGE_EXTENSIONS,
    ...PLUGIN_WALLPAPER_VIDEO_EXTENSIONS,
]);
const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.wasm': 'application/wasm',
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
};
const HOST = /^[0-9a-f]{16}$/;
const DIGEST = /^[0-9a-f]{24}$/;
const UNIT = /^(?:font|page|wallpaper)-[a-z0-9-]{1,64}$/;
export function isSafeProtocolPathSegment(segment, options = {}) {
    if (segment.length === 0 || segment.length > 255 || segment === '.' || segment === '..') {
        return false;
    }
    return options.rejectControlChars
        ? !/[\\/:\u0000-\u001f\u007f]/.test(segment)
        : !/[\\/:\u0000]/.test(segment);
}
function isSafeSegment(segment) {
    return isSafeProtocolPathSegment(segment);
}
export function parsePluginAppearanceUrl(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    }
    catch {
        return null;
    }
    if (url.protocol !== `${PLUGIN_APPEARANCE_PROTOCOL}:`)
        return null;
    if (!HOST.test(url.hostname) || url.username || url.password || url.port)
        return null;
    const rawSegments = url.pathname.split('/').slice(1);
    if (rawSegments.length < 3)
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
    const [digestKey, unit, ...rest] = segments;
    if (!digestKey || !unit || !DIGEST.test(digestKey) || !UNIT.test(unit))
        return null;
    return { keyHash: url.hostname, digestKey, unit, segments: rest };
}
/** Absolute path of a regular file inside the requested unit, or null. */
export async function resolvePluginAppearanceFile(cacheRoot, parts) {
    const unitDir = path.join(cacheRoot, parts.keyHash, parts.digestKey, parts.unit);
    const candidate = path.join(unitDir, ...parts.segments);
    if (!isPathInside(unitDir, candidate) || candidate === unitDir)
        return null;
    try {
        const [realUnit, realFile] = await Promise.all([
            fsp.realpath(unitDir),
            fsp.realpath(candidate),
        ]);
        if (!isPathInside(realUnit, realFile) || realFile === realUnit)
            return null;
        const stat = await fsp.stat(realFile);
        if (!stat.isFile())
            return null;
        if (path.basename(realFile).startsWith('.mcode-unit'))
            return null;
        return realFile;
    }
    catch {
        return null;
    }
}
function contentTypeFor(filePath) {
    return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}
function errorResponse(status) {
    return new Response(null, {
        status,
        headers: { 'Content-Security-Policy': PLUGIN_APPEARANCE_CSP },
    });
}
function parseRange(header, size) {
    if (!header)
        return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match || (match[1] === '' && match[2] === ''))
        return null;
    let start;
    let end;
    if (match[1] === '') {
        start = Math.max(0, size - Number(match[2]));
        end = size - 1;
    }
    else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
        return null;
    }
    return { start, end };
}
async function fileResponse(request, filePath, extraHeaders) {
    const stat = await fsp.stat(filePath);
    const headers = new Headers({
        'Content-Type': contentTypeFor(filePath),
        'Content-Security-Policy': PLUGIN_APPEARANCE_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
        'Accept-Ranges': 'bytes',
        ...extraHeaders,
    });
    const rangeHeader = request.headers.get('range');
    const range = parseRange(rangeHeader, stat.size);
    if (rangeHeader && !range && stat.size > 0) {
        headers.set('Content-Range', `bytes */${stat.size}`);
        return new Response(null, { status: 416, headers });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? stat.size - 1;
    const length = stat.size === 0 ? 0 : end - start + 1;
    headers.set('Content-Length', String(length));
    if (range)
        headers.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    const status = range ? 206 : 200;
    if (request.method === 'HEAD' || length === 0)
        return new Response(null, { status, headers });
    const stream = Readable.toWeb(fs.createReadStream(filePath, { start, end }));
    return new Response(stream, { status, headers });
}
export function createPluginAppearanceProtocolHandler(options) {
    return async (request) => {
        if (request.method !== 'GET' && request.method !== 'HEAD')
            return errorResponse(405);
        const parts = parsePluginAppearanceUrl(request.url);
        if (!parts || !options.allow(parts))
            return errorResponse(404);
        const cacheRoot = options.getCacheRoot();
        if (!cacheRoot)
            return errorResponse(404);
        const filePath = await resolvePluginAppearanceFile(cacheRoot, parts);
        if (!filePath)
            return errorResponse(404);
        try {
            return await fileResponse(request, filePath, options.extraHeaders?.(parts) ?? {});
        }
        catch {
            return errorResponse(404);
        }
    };
}
/**
 * Default-session handler: font files of font units and wallpaper files of wallpaper units
 * (product windows load plugin fonts and the selected plugin wallpaper).
 */
export function createPluginAppearanceFontProtocolHandler(getCacheRoot) {
    return createPluginAppearanceProtocolHandler({
        getCacheRoot,
        allow: (parts) => {
            const last = parts.segments[parts.segments.length - 1] ?? '';
            const extension = path.extname(last).toLowerCase();
            return ((parts.unit.startsWith('font-') && FONT_EXTENSIONS.has(extension)) ||
                (parts.unit.startsWith('wallpaper-') && WALLPAPER_EXTENSIONS.has(extension)));
        },
        // Fonts (and the wallpaper image read for its colors) are fetched in CORS mode from app://.
        extraHeaders: () => ({ 'Access-Control-Allow-Origin': '*' }),
    });
}
/**
 * Registers the default-session handler for product windows. It belongs to plugin appearance,
 * not to the `app://` setup: development with the direct runtime transport loads the renderer
 * from the dev server and never runs that setup, which left plugin wallpapers and fonts without
 * a handler there.
 */
export function registerPluginAppearanceDefaultProtocol(protocolApi, getCacheRoot) {
    if (protocolApi.isProtocolHandled(PLUGIN_APPEARANCE_PROTOCOL))
        return () => undefined;
    protocolApi.handle(PLUGIN_APPEARANCE_PROTOCOL, createPluginAppearanceFontProtocolHandler(getCacheRoot));
    return () => protocolApi.unhandle(PLUGIN_APPEARANCE_PROTOCOL);
}
/**
 * Page-session handler for the next wave: serves exactly the unit returned by `resolveScope`
 * (the page currently shown in that session), nothing else.
 */
export function createPluginAppearancePageProtocolHandler(getCacheRoot, resolveScope) {
    return createPluginAppearanceProtocolHandler({
        getCacheRoot,
        allow: (parts) => {
            const scope = resolveScope();
            return (!!scope &&
                scope.unit.startsWith('page-') &&
                scope.keyHash === parts.keyHash &&
                scope.digestKey === parts.digestKey &&
                scope.unit === parts.unit);
        },
    });
}
