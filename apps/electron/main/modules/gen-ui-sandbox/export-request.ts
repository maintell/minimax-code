const MAX_HTML_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_HTML_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_STYLES_BYTES = 1024 * 1024;
const MAX_SVG_BYTES = 4 * 1024 * 1024;
const SVG_SCRIPT_OR_FOREIGN_RE = /<(script|foreignObject)\b[^>]*>[\s\S]*?<\/\1\s*>|<(script|foreignObject)\b[^>]*\/?>/giu;
const SVG_EVENT_ATTR_RE = /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/giu;
const SVG_UNSAFE_URL_ATTR_RE = /\s+(?:xlink:href|href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;
const UNSAFE_SCRIPT_SCHEME_RE = /^(?:javascript|vbscript):/iu;
/** 主进程侧结构化清洗导出 SVG：移除主动脚本节点、事件属性及可执行协议链接。 */
export function sanitizeExportedSvg(svg) {
    return svg
        .replace(SVG_SCRIPT_OR_FOREIGN_RE, '')
        .replace(SVG_EVENT_ATTR_RE, '')
        .replace(SVG_UNSAFE_URL_ATTR_RE, (match, dq, sq, bare) => {
        const value = dq ?? sq ?? bare ?? '';
        // eslint-disable-next-line no-control-regex -- strip control/whitespace chars before scheme check
        const normalized = value.replace(/[\u0000-\u0020]+/gu, '');
        if (UNSAFE_SCRIPT_SCHEME_RE.test(normalized)) {
            return '';
        }
        return match;
    });
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readAppearance(value) {
    if (!isRecord(value))
        return null;
    const { theme, locale, variables } = value;
    if (theme !== 'light' && theme !== 'dark')
        return null;
    if (typeof locale !== 'string' || locale.length > 32 || !isRecord(variables))
        return null;
    const clean = {};
    for (const [name, variable] of Object.entries(variables).slice(0, 400)) {
        if (/^--[a-z0-9-]{1,64}$/u.test(name) && typeof variable === 'string' && variable.length < 256)
            clean[name] = variable;
    }
    return { theme, locale, variables: clean };
}
function readSnapshot(value) {
    if (!isRecord(value))
        return null;
    const { html, styles, width, height } = value;
    if (typeof html !== 'string' || typeof styles !== 'string')
        return null;
    if (Buffer.byteLength(html, 'utf8') > MAX_SNAPSHOT_HTML_BYTES ||
        Buffer.byteLength(styles, 'utf8') > MAX_SNAPSHOT_STYLES_BYTES)
        return null;
    if (typeof width !== 'number' ||
        !Number.isFinite(width) ||
        typeof height !== 'number' ||
        !Number.isFinite(height))
        return null;
    return {
        html,
        styles,
        width: Math.max(1, Math.min(Math.ceil(width), 4096)),
        height: Math.max(1, Math.min(Math.ceil(height), 16384)),
    };
}
/** 渲染进程传来的导出请求按白名单重建，多余字段一律丢掉。 */
export function parseGenUiExportRequest(raw) {
    if (!isRecord(raw) || typeof raw.title !== 'string')
        return null;
    const title = raw.title.slice(0, 120);
    if (raw.kind === 'copy-image' || raw.kind === 'png') {
        const snapshot = readSnapshot(raw.snapshot);
        const appearance = readAppearance(raw.appearance);
        if (!snapshot || !appearance)
            return null;
        return { kind: raw.kind, title, snapshot, appearance };
    }
    if (raw.kind === 'svg') {
        if (typeof raw.svg !== 'string' ||
            Buffer.byteLength(raw.svg, 'utf8') > MAX_SVG_BYTES ||
            !/^<svg[\s>]/iu.test(raw.svg.trimStart()))
            return null;
        const sanitized = sanitizeExportedSvg(raw.svg);
        if (!/^<svg[\s>]/iu.test(sanitized.trimStart()))
            return null;
        return { kind: 'svg', title, svg: sanitized };
    }
    if (raw.kind === 'html' || raw.kind === 'html-file') {
        const appearance = readAppearance(raw.appearance);
        if (typeof raw.html !== 'string' || !appearance)
            return null;
        if (Buffer.byteLength(raw.html, 'utf8') > MAX_HTML_BYTES)
            return null;
        return { kind: raw.kind, title, html: raw.html, appearance };
    }
    return null;
}
