import { parseGenUiSandboxUrl, GEN_UI_SANDBOX_SCHEME } from "@mavis/shared/gen-ui-sandbox";
export let GEN_UI_CDN_HOSTS = [
    'cdnjs.cloudflare.com',
    'cdn.jsdelivr.net',
    'esm.sh',
    'unpkg.com',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'fonts.bunny.net',
];
const CDN_SOURCES = GEN_UI_CDN_HOSTS.map((host) => `https://${host}`).join(' ');
/**
 * 允许哪些来源只由这份 CSP 决定（第 7 节）。它随协议响应头下发，页面改不了。
 * 内联脚本就是产品本身：片段不可信，靠 guest 隔离和宿主校验兜住。
 */
export let GEN_UI_SANDBOX_CSP = [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${CDN_SOURCES}`,
    `style-src 'self' 'unsafe-inline' ${CDN_SOURCES}`,
    `font-src 'self' data: ${CDN_SOURCES}`,
    `img-src 'self' data: blob: ${CDN_SOURCES}`,
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "media-src 'none'",
    "manifest-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
].join('; ');
/** 禁止沙箱 iframe 访问硬件设备、定位、录屏与剪贴板，作为默认空 allow 属性与主进程拦截之外的浏览器层防线。 */
export let GEN_UI_SANDBOX_PERMISSIONS_POLICY = [
    'camera=()',
    'microphone=()',
    'geolocation=()',
    'display-capture=()',
    'clipboard-read=()',
    'clipboard-write=()',
    'usb=()',
    'hid=()',
    'serial=()',
    'bluetooth=()',
    'midi=()',
    'payment=()',
    'publickey-credentials-get=()',
    'screen-wake-lock=()',
].join(', ');
/** 仅允许桌面宿主 origin（打包 `app:` 与本地开发服务）嵌入沙箱页。 */
export let GEN_UI_SANDBOX_FRAME_ANCESTORS = 'app: http://localhost:* http://127.0.0.1:*';
export function buildGenUiSandboxCsp(frameAncestors = GEN_UI_SANDBOX_FRAME_ANCESTORS) {
    return `${GEN_UI_SANDBOX_CSP}; frame-ancestors ${frameAncestors}`;
}
/**
 * 识别 `<script src>` 常见的 CDN 写法，取出包名、主版本和包内路径。
 * esm.sh 与 jsDelivr 的 `+esm` 是 ES 模块，本地只有 UMD 文件，不改写。
 */
export function parseCdnReference(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return null;
    }
    if (url.protocol !== 'https:')
        return null;
    let segments;
    try {
        segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    }
    catch {
        return null;
    }
    const fromNpm = (parts) => {
        if (parts.length === 0)
            return null;
        const scoped = parts[0].startsWith('@');
        const head = scoped ? `${parts[0]}/${parts[1] ?? ''}` : parts[0];
        const rest = parts.slice(scoped ? 2 : 1);
        const at = head.lastIndexOf('@');
        const hasVersion = at > 0;
        const packageName = (hasVersion ? head.slice(0, at) : head).toLowerCase();
        const version = hasVersion ? head.slice(at + 1) : '';
        const major = /^\^?~?(\d+)/u.exec(version)?.[1];
        if (rest.includes('+esm'))
            return null;
        return {
            packageName,
            major: major === undefined ? null : Number(major),
            path: rest.join('/'),
        };
    };
    if (url.hostname === 'cdn.jsdelivr.net' && segments[0] === 'npm')
        return fromNpm(segments.slice(1));
    if (url.hostname === 'unpkg.com')
        return fromNpm(segments);
    if (url.hostname === 'cdnjs.cloudflare.com' && segments[0] === 'ajax' && segments[1] === 'libs') {
        const [, , name, version, ...rest] = segments;
        if (!name || !version)
            return null;
        const major = /^(\d+)/u.exec(version)?.[1];
        return {
            packageName: name.toLowerCase(),
            major: major === undefined ? null : Number(major),
            path: rest.join('/'),
        };
    }
    return null;
}
/** 命中清单时返回本地文件名；没写版本按清单里的主版本处理。 */
export function resolveGenUiVendor(value, entries) {
    const reference = parseCdnReference(value);
    if (!reference)
        return null;
    const file = reference.path.split('/').pop() ?? '';
    for (const entry of entries) {
        if (entry.packageName !== reference.packageName)
            continue;
        if (reference.major !== null && reference.major !== entry.major)
            continue;
        if (reference.path === '')
            return entry;
        const matches = (candidate) => candidate === reference.path || candidate === file || candidate.endsWith(`/${file}`);
        if (entry.paths.some(matches))
            return entry;
    }
    return null;
}
const REDIRECT_RESOURCE_TYPES = new Set(['script', 'stylesheet']);
/**
 * 主进程请求拦截（shared defaultSession 分发链路上的 GenUI 分支）：
 * ① 沙箱资源只放行已登记给该宿主且来源 `frameUrl` 匹配的请求：
 *    - `subFrame` 首次加载只允许根路径 `/` 且不能由另一个 `minimax-sandbox://` 嵌套；
 *    - 子资源（`/runtime/*`、`/vendor/*`）要求 `frameUrl` 属于同一个 `sandboxId`。
 * ② 清单内的固定 CDN 仅在请求来自有效 `minimax-sandbox://` 帧时重定向到该沙箱本地文件；
 * ③ 宿主与非沙箱请求一律放行。
 */
export function decideGenUiRequest(details, context) {
    const frameSandbox = details.frameUrl ? parseGenUiSandboxUrl(details.frameUrl) : null;
    if (details.url.startsWith(`${GEN_UI_SANDBOX_SCHEME}:`)) {
        const target = parseGenUiSandboxUrl(details.url);
        if (!target || !context.hasHostSandbox(target.sandboxId, details.webContentsId))
            return { action: 'cancel' };
        if (details.resourceType === 'subFrame') {
            const fromSandbox = Boolean(details.frameUrl?.startsWith(`${GEN_UI_SANDBOX_SCHEME}:`));
            return target.pathname === '/' && !fromSandbox ? { action: 'allow' } : { action: 'cancel' };
        }
        return frameSandbox && frameSandbox.sandboxId === target.sandboxId
            ? { action: 'allow' }
            : { action: 'cancel' };
    }
    if (!details.url.startsWith('https:') || !REDIRECT_RESOURCE_TYPES.has(details.resourceType))
        return { action: 'allow' };
    if (!frameSandbox || !context.hasHostSandbox(frameSandbox.sandboxId, details.webContentsId))
        return { action: 'allow' };
    const vendor = resolveGenUiVendor(details.url, context.vendors);
    if (!vendor)
        return { action: 'allow' };
    return {
        action: 'redirect',
        url: `${GEN_UI_SANDBOX_SCHEME}://shell-${frameSandbox.sandboxId}/vendor/${vendor.file}`,
    };
}
