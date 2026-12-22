/**
 * GenUI 沙箱的跨进程契约：主进程（准入、端口、手势）、宿主页面（AppBridge）与沙箱运行时共用。
 * 消息体是 MCP Apps 的 JSON-RPC 2.0；私有扩展用 `minimax/gen-ui/*` 命名空间。
 */
export const GEN_UI_SANDBOX_SCHEME = 'minimax-sandbox';
export const GEN_UI_SANDBOX_HOST_PREFIX = 'shell-';
/** 一次原生点击或按键只放行一个敏感动作，且只在这段时间内有效。 */
export const GEN_UI_GESTURE_TTL_MS = 5_000;
/** 主进程硬上限，防止渲染进程失控；常规运行上限由渲染进程的页面管理器控制。 */
export const GEN_UI_MAX_SANDBOXES = 64;
/** 单条普通 JSON-RPC 消息上限，超出直接丢弃。 */
export const GEN_UI_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
/** 宿主主动发起的快照导出响应上限（与主进程 16 MiB HTML + 1 MiB styles 校验对齐）。 */
export const GEN_UI_MAX_SNAPSHOT_RESPONSE_BYTES = 18 * 1024 * 1024;
/** 宿主主动发起的 SVG 导出响应上限（与主进程 4 MiB SVG 校验对齐）。 */
export const GEN_UI_MAX_SVG_RESPONSE_BYTES = 5 * 1024 * 1024;
/** 沙箱卡片展示与 PNG 导出统一高度保护上限（与 Chromium 离屏渲染纹理硬限对齐）。 */
export const GEN_UI_MAX_CARD_HEIGHT = 16_384;
export const GEN_UI_SANDBOX_CHANNELS = {
    create: 'gen-ui-sandbox:create',
    destroy: 'gen-ui-sandbox:destroy',
    consumeGesture: 'gen-ui-sandbox:consume-gesture',
    closed: 'gen-ui-sandbox:closed',
    exportCard: 'gen-ui-sandbox:export',
};
/** 宿主页面经 iframe.contentWindow.postMessage 转交端口时附带的消息类型。 */
export const GEN_UI_GUEST_PORT_MESSAGE = 'minimax:gen-ui-guest-port';
/** 独立网页里沙箱运行时读取的启动参数（导出、发布用）。 */
export const GEN_UI_STANDALONE_GLOBAL = '__MINIMAX_GEN_UI_STANDALONE__';
export function genUiSandboxHost(sandboxId) {
    return `${GEN_UI_SANDBOX_HOST_PREFIX}${sandboxId}`;
}
export function genUiSandboxSrc(sandboxId) {
    return `${GEN_UI_SANDBOX_SCHEME}://${genUiSandboxHost(sandboxId)}/`;
}
export function isGenUiSandboxSrc(src) {
    return typeof src === 'string' && src.startsWith(`${GEN_UI_SANDBOX_SCHEME}://`);
}
/** 从沙箱地址取 sandboxId；不是沙箱地址时返回 null。 */
export function parseGenUiSandboxUrl(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return null;
    }
    if (url.protocol !== `${GEN_UI_SANDBOX_SCHEME}:`)
        return null;
    if (!url.hostname.startsWith(GEN_UI_SANDBOX_HOST_PREFIX))
        return null;
    const sandboxId = url.hostname.slice(GEN_UI_SANDBOX_HOST_PREFIX.length);
    if (!/^[a-z0-9-]{8,64}$/u.test(sandboxId))
        return null;
    return { sandboxId, pathname: url.pathname };
}
// ─── JSON-RPC（MCP Apps）─────────────────────────────────────────────────
export const GEN_UI_METHODS = {
    initialize: 'ui/initialize',
    initialized: 'ui/notifications/initialized',
    toolInputPartial: 'ui/notifications/tool-input-partial',
    toolInput: 'ui/notifications/tool-input',
    hostContextChanged: 'ui/notifications/host-context-changed',
    sizeChanged: 'ui/notifications/size-changed',
    message: 'ui/message',
    openLink: 'ui/open-link',
    requestDisplayMode: 'ui/request-display-mode',
    state: 'minimax/gen-ui/state',
    ready: 'minimax/gen-ui/ready',
    copyText: 'minimax/gen-ui/copy-text',
    hoverChanged: 'minimax/gen-ui/hover-changed',
    captureSnapshot: 'minimax/gen-ui/capture-snapshot',
    exportSvg: 'minimax/gen-ui/export-svg',
};
export const GEN_UI_EXTENSION_KEY = 'minimax/gen-ui';
export const GEN_UI_PROTOCOL_VERSION = 1;
export const JSON_RPC_ERRORS = {
    methodNotFound: -32601,
    invalidParams: -32602,
    internal: -32603,
    /** 宿主拒绝：没有手势、能力未提供、页面已失效等。 */
    rejected: -32000,
};
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isId(value) {
    return (typeof value === 'number' && Number.isSafeInteger(value)) || typeof value === 'string';
}
/** 只接受结构合法的 JSON-RPC 2.0 消息；其余一律丢弃。 */
export function parseJsonRpcMessage(value) {
    if (!isRecord(value) || value.jsonrpc !== '2.0')
        return null;
    if (typeof value.method === 'string') {
        if (value.method.length === 0 || value.method.length > 128)
            return null;
        if ('id' in value)
            return isId(value.id) ? value : null;
        return value;
    }
    if (!isId(value.id))
        return null;
    if ('error' in value) {
        const error = value.error;
        if (!isRecord(error) || typeof error.code !== 'number' || typeof error.message !== 'string')
            return null;
    }
    return value;
}
export function isJsonRpcRequest(message) {
    return 'method' in message && 'id' in message;
}
export function isJsonRpcNotification(message) {
    return 'method' in message && !('id' in message);
}
const SELF_CHECK_MAX_ITEMS = 5;
const SELF_CHECK_MAX_CHARS = 200;
function selfCheckList(value) {
    if (!Array.isArray(value))
        return [];
    return value
        .filter((item) => typeof item === 'string' && item.length > 0)
        .slice(0, SELF_CHECK_MAX_ITEMS)
        .map((item) => item.slice(0, SELF_CHECK_MAX_CHARS));
}
/** 自检结果来自页面，不可信：只保留固定结构，条数和长度都截断。 */
export function normalizeGenUiSelfCheck(value) {
    if (!value || typeof value !== 'object')
        return undefined;
    const source = value;
    const overlaps = (source.textOverlaps ?? {});
    const count = typeof overlaps.count === 'number' && Number.isFinite(overlaps.count)
        ? Math.max(0, Math.min(10_000, Math.floor(overlaps.count)))
        : 0;
    const unused = source.unusedStyles;
    const unusedCount = boundedCount(unused?.count);
    return {
        failedResources: selfCheckList(source.failedResources),
        brokenRefs: selfCheckList(source.brokenRefs),
        textOverlaps: { count, samples: selfCheckList(overlaps.samples) },
        ...(unusedCount > 0
            ? {
                unusedStyles: {
                    count: unusedCount,
                    total: Math.max(unusedCount, boundedCount(unused?.total)),
                    samples: selfCheckList(unused?.samples),
                },
            }
            : {}),
    };
}
function boundedCount(value) {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.max(0, Math.min(10_000, Math.floor(value)))
        : 0;
}
/**
 * 资源加载失败或引用无效：内容会缺一块，卡片要提示。
 * 文字重叠、自写样式没生效只上报（日志、修复追问），不出横幅：内容都在，只是排版问题。
 */
export function hasVisibleGenUiSelfCheckProblem(check) {
    return Boolean(check && (check.failedResources.length > 0 || check.brokenRefs.length > 0));
}
export const GEN_UI_MCP_APPS_PROTOCOL_VERSION = '2026-01-26';
/** 只允许 http(s)；其余（javascript:、file:、自定义协议）一律拒绝。 */
export function isAllowedGenUiExternalUrl(value) {
    if (typeof value !== 'string' || value.length > 4096)
        return false;
    try {
        const url = new URL(value);
        return ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password);
    }
    catch {
        return false;
    }
}
/**
 * 模型常常直接调用 `new Chart(...)` / `d3.xxx`，却忘了写 `<script src>`。这里补上标准 CDN 地址：
 * 卡片里由主进程映射到随包文件，导出时被内嵌，所以不会真的走网络。
 */
const GEN_UI_IMPLIED_LIBRARIES = [
    {
        fix: 'auto-load-chartjs',
        src: 'https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js',
        used: /\bnew\s+Chart\s*\(|\bChart\s*\.\s*(?:register|defaults|getChart|helpers)\b/u,
        loaded: /<script\b[^>]*\bsrc\s*=\s*["'][^"']*chart(?:\.js|js|\.umd|\.min)/iu,
    },
    {
        fix: 'auto-load-d3',
        src: 'https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js',
        used: /(?<![\w$.])d3\s*\.\s*[a-z]/u,
        loaded: /<script\b[^>]*\bsrc\s*=\s*["'][^"']*\bd3(?:@|\.|\/)/iu,
    },
];
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/giu;
export function withImpliedGenUiLibraries(html) {
    const inline = Array.from(html.matchAll(INLINE_SCRIPT));
    const first = inline[0];
    if (first?.index === undefined)
        return { html, fixes: [] };
    const code = inline.map((match) => match[1] ?? '').join('\n');
    const missing = GEN_UI_IMPLIED_LIBRARIES.filter((library) => library.used.test(code) && !library.loaded.test(html));
    if (missing.length === 0)
        return { html, fixes: [] };
    const tags = missing.map((library) => `<script src="${library.src}"></script>`).join('');
    return {
        html: html.slice(0, first.index) + tags + html.slice(first.index),
        fixes: missing.map((library) => library.fix),
    };
}
//# sourceMappingURL=gen-ui-sandbox.js.map