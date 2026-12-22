import { createHash } from "node:crypto";
import { withImpliedGenUiLibraries, GEN_UI_STANDALONE_GLOBAL } from "@mavis/shared/gen-ui-sandbox";
import { resolveGenUiVendor, GEN_UI_SANDBOX_CSP } from "./sandbox-policy";
/**
 * 导出 / 发布用的独立网页（方案第 14 节）：一个 HTML 文件，离线可以打开。
 * - 样式、运行时、预置库全部内嵌；片段里引用的固定 CDN 库换成内嵌的 data URL（同 ZCode）；
 * - 运行时以独立模式启动：没有宿主，追问不可用，链接按普通链接打开，状态只存在页面内存；
 * - 导出前清洗：javascript: 地址、data: 下载链接、表单提交地址、旧式 background 属性。
 */
const SCRIPT_SRC = /(<script\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/giu;
export function sanitizeExportHtml(html) {
    return html
        .replace(/\s(?:href|src|xlink:href)\s*=\s*(["'])\s*javascript:[^"']*\1/giu, '')
        .replace(/(<a\b[^>]*?)\shref\s*=\s*(["'])data:[^"']*\2/giu, '$1')
        .replace(/\s(?:action|formaction)\s*=\s*(["'])[^"']*\1/giu, '')
        .replace(/(<(?:body|table|td|th|tr|div)\b[^>]*?)\sbackground\s*=\s*(["'])[^"']*\2/giu, '$1');
}
function escapeScript(text) {
    return text.replace(/<\/script/giu, '<\\/script').replace(/<!--/gu, '<\\!--');
}
function escapeHtml(text) {
    return text.replace(/[&<>"]/gu, (char) => char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : '&quot;');
}
async function inlineCdnScripts(html, assets) {
    const dataUrls = new Map();
    const external = [];
    for (const match of html.matchAll(SCRIPT_SRC)) {
        const url = match[3];
        if (dataUrls.has(url))
            continue;
        const entry = resolveGenUiVendor(url, assets.vendors);
        const body = entry ? await assets.readVendor(entry) : null;
        dataUrls.set(url, body ? `data:text/javascript;base64,${body.toString('base64')}` : null);
        if (!body && /^https?:/iu.test(url))
            external.push(url);
    }
    return {
        html: html.replace(SCRIPT_SRC, (whole, prefix, quote, url) => {
            const dataUrl = dataUrls.get(url);
            return dataUrl ? `${prefix}${quote}${dataUrl}${quote}` : whole;
        }),
        external,
    };
}
export function variablesCss(appearance) {
    const declarations = Object.entries(appearance.variables)
        .filter(([name, value]) => /^--[a-z0-9-]+$/u.test(name) && !/[;{}<]/u.test(value))
        .map(([name, value]) => `${name}:${value}`)
        .join(';');
    return declarations ? `:root[data-theme="${appearance.theme}"]{${declarations}}` : '';
}
export async function buildStandaloneHtml(input, assets) {
    const fragment = await inlineCdnScripts(withImpliedGenUiLibraries(sanitizeExportHtml(input.html)).html, assets);
    const presets = [];
    for (const entry of assets.presetVendors) {
        const body = await assets.readVendor(entry);
        if (body)
            presets.push(`<script>${escapeScript(body.toString('utf8'))}</script>`);
    }
    const boot = {
        title: input.title,
        html: fragment.html,
        appearance: input.appearance,
    };
    // 内嵌库用 data: 地址；meta CSP 不支持 frame-ancestors 等指令，其余与沙箱一致。
    const csp = GEN_UI_SANDBOX_CSP.replace(/script-src 'self'/u, "script-src 'self' data:");
    const html = `<!doctype html>
<html lang="${escapeHtml(input.appearance.locale)}" data-theme="${input.appearance.theme}" style="color-scheme:${input.appearance.theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<meta name="generator" content="MiniMax Code">
<title>${escapeHtml(input.title)}</title>
<style>${assets.css.replace(/<\/style/giu, '<\\/style')}</style>
<style>${variablesCss(input.appearance)}html,body{background:var(--background)}body{min-height:100vh;display:flex;flex-direction:column;max-width:960px;margin:0 auto;padding:24px}#minimax-gen-ui-root{width:100%;margin:auto 0}</style>
${presets.join('\n')}
<script>window.${GEN_UI_STANDALONE_GLOBAL}=${escapeScript(JSON.stringify(boot)).replace(/\u2028|\u2029/gu, '')};</script>
<script>${escapeScript(assets.runtime)}</script>
</head>
<body>
<div id="minimax-gen-ui-root"></div>
</body>
</html>
`;
    return { html, external: fragment.external };
}
export function sha256Hex(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
/** 导出文件名：去掉路径和控制字符，保留中文。 */
export function exportFileName(title, extension) {
    const base = title
        .replace(/[\\/:*?"<>|\u0000-\u001f]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, 80) || 'visualization';
    return `${base}.${extension}`;
}
