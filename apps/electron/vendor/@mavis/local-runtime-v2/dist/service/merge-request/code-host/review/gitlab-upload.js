import { readIsoBmffBrands } from '../../../../infra/util/iso-bmff.js';
import { CodeHostRequestError } from '../cli-runner.js';
/**
 * Single-image cap: base64 adds 4/3 (ceil(10 MB / 3) * 4 = 13.33 MB), safely
 * under cli-runner's 16 MB stdout cap.
 * @internal Exported only for focused tests.
 */
export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
const SCOPED_UPLOAD_PATH = /^\/-\/(project|group)\/(\d+)\/uploads\/([0-9a-f]{32})\/([^/]+)$/iu;
const LEGACY_UPLOAD_PATH = /^(?:\/(.+?))?\/uploads\/([0-9a-f]{32})\/([^/]+)$/iu;
const ENCODED_SEPARATOR = /%(?:2f|5c|00)/iu;
const AVIF_BRANDS = new Set(['avif', 'avis']);
const RASTER_SIGNATURES = [
    {
        mime: 'image/png',
        match: (b) => startsWithBytes(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    },
    { mime: 'image/jpeg', match: (b) => startsWithBytes(b, [0xff, 0xd8, 0xff]) },
    {
        mime: 'image/gif',
        match: (b) => startsWithBytes(b, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
            startsWithBytes(b, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
    },
    {
        mime: 'image/webp',
        match: (b) => startsWithBytes(b, [0x52, 0x49, 0x46, 0x46]) &&
            startsWithBytes(b, [0x57, 0x45, 0x42, 0x50], 8),
    },
    {
        mime: 'image/avif',
        match: (b) => {
            const brands = readIsoBmffBrands(b);
            return brands !== undefined && brands.some((brand) => AVIF_BRANDS.has(brand));
        },
    },
];
/**
 * Turns a GitLab Markdown upload URL on `ref.host` into the GitLab 17.4+ REST
 * endpoint path (`projects/:id/uploads/:secret/:filename` or
 * `groups/:id/uploads/:secret/:filename`), or `undefined` when the URL is not
 * an upload of this merge request's host/project.
 */
export function parseGitLabUploadApiPath(ref, rawUrl) {
    const pathname = sameHostPathname(ref.host, rawUrl);
    if (!pathname)
        return undefined;
    return matchScopedUpload(pathname) ?? matchProjectUpload(ref.projectPath, pathname);
}
function sameHostPathname(expectedHost, rawUrl) {
    let url;
    try {
        url = new URL(rawUrl.trim());
    }
    catch {
        return undefined;
    }
    const validOrigin = (url.protocol === 'http:' || url.protocol === 'https:') &&
        !url.username &&
        !url.password &&
        url.host.toLowerCase() === expectedHost.toLowerCase();
    if (!validOrigin || ENCODED_SEPARATOR.test(url.pathname))
        return undefined;
    return url.pathname;
}
function matchScopedUpload(pathname) {
    const match = SCOPED_UPLOAD_PATH.exec(pathname);
    if (!match?.[1] || !match[2] || !match[3] || !match[4])
        return undefined;
    const filename = encodeFilenameSegment(match[4]);
    const collection = match[1].toLowerCase() === 'group' ? 'groups' : 'projects';
    return filename && `${collection}/${match[2]}/uploads/${match[3].toLowerCase()}/${filename}`;
}
function matchProjectUpload(projectPath, pathname) {
    const match = LEGACY_UPLOAD_PATH.exec(pathname);
    if (!match?.[2] || !match[3])
        return undefined;
    const rawPrefix = match[1]?.replace(/\/-$/u, '');
    if (rawPrefix !== undefined && rawPrefix.toLowerCase() !== projectPath.toLowerCase()) {
        return undefined;
    }
    const filename = encodeFilenameSegment(match[3]);
    return (filename &&
        `projects/${encodeURIComponent(projectPath)}/uploads/${match[2].toLowerCase()}/${filename}`);
}
function encodeFilenameSegment(raw) {
    let decoded;
    try {
        decoded = decodeURIComponent(raw);
    }
    catch {
        return undefined;
    }
    if (!decoded || decoded === '.' || decoded === '..')
        return undefined;
    if (/[/\\\u0000-\u001f\u007f]/u.test(decoded))
        return undefined;
    return encodeURIComponent(decoded);
}
function startsWithBytes(bytes, prefix, offset = 0) {
    if (bytes.byteLength < offset + prefix.length)
        return false;
    return prefix.every((value, index) => bytes[offset + index] === value);
}
function isSafeSvgPayload(bytes, contentTypeHeader) {
    const declared = contentTypeHeader?.split(';')[0]?.trim().toLowerCase();
    if (declared !== 'image/svg+xml')
        return false;
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 1024)))
        .toString('utf8')
        .trimStart();
    const looksLikeSvg = head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
    return looksLikeSvg && !/<!doctype\s+html|<html\b/iu.test(head);
}
/**
 * Validates that `bytes` is a web image and returns its MIME type. GitLab often
 * serves uploads with `Content-Type: application/octet-stream` alongside
 * `Content-Disposition: attachment`, so raster formats are identified from
 * their magic bytes; HTML or script payloads disguised as images are rejected.
 * @internal Exported only for focused tests.
 */
export function detectImageMimeType(bytes, contentTypeHeader) {
    const raster = RASTER_SIGNATURES.find((candidate) => candidate.match(bytes));
    if (raster)
        return raster.mime;
    return isSafeSvgPayload(bytes, contentTypeHeader) ? 'image/svg+xml' : undefined;
}
export async function readGitLabUpload(ref, url, context) {
    const apiPath = parseGitLabUploadApiPath(ref, url);
    if (!apiPath) {
        throw new CodeHostRequestError('invalid', 'URL is not a GitLab Markdown upload on this host');
    }
    const support = await context.versions.uploadSupport(ref.host, context.call);
    if (support === 'unsupported') {
        throw new CodeHostRequestError('unsupported', 'GitLab 17.4 or newer is required to read merge request uploads');
    }
    if (support === 'unknown') {
        throw new CodeHostRequestError('upstream', 'Could not determine the GitLab version of this host');
    }
    const { response } = await context.call(['api', '--include', '--hostname', ref.host, apiPath], {
        include: true,
        binary: true,
    });
    const bytes = response?.bodyBytes;
    if (!bytes || bytes.byteLength === 0) {
        throw new CodeHostRequestError('invalid', 'Upload response was empty');
    }
    if (bytes.byteLength > MAX_UPLOAD_IMAGE_BYTES) {
        throw new CodeHostRequestError('invalid', 'Upload exceeds the 10 MB image limit');
    }
    const mimeType = detectImageMimeType(bytes, response?.headers['content-type']);
    if (!mimeType) {
        throw new CodeHostRequestError('invalid', 'Upload is not a supported image');
    }
    return {
        contentBase64: Buffer.from(bytes).toString('base64'),
        mimeType,
    };
}
//# sourceMappingURL=gitlab-upload.js.map