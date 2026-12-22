import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseGenUiSandboxUrl } from "@mavis/shared/gen-ui-sandbox";
import { buildGenUiSandboxCsp, GEN_UI_SANDBOX_PERMISSIONS_POLICY } from "./sandbox-policy";
/** 预置的图标与 tooltip 库在片段之前加载；Chart.js、D3 由模型按需写 `<script src>`。 */
export let GEN_UI_PRESET_VENDOR_FILES = [
    'floating-ui-core.umd.min.js',
    'floating-ui-dom.umd.min.js',
    'lucide.min.js',
];
/** 预置图表组件 `<viz-chart>` / `minimax.mountChart` 用到的库：沙箱里按需加载，导出时内嵌。 */
export let GEN_UI_CHART_VENDOR_FILE = 'chart.umd.min.js';
const GEN_UI_CHART_TAG = /<viz-chart[\s>/]/iu;
const GEN_UI_MOUNT_CHART_CALL = /\bmountChart\s*\(/u;
export let GEN_UI_CHART_COMPONENT = {
    test: (html) => GEN_UI_CHART_TAG.test(html) || GEN_UI_MOUNT_CHART_CALL.test(html),
};
export function usesGenUiChartComponent(html) {
    return GEN_UI_CHART_COMPONENT.test(html);
}
/**
 * 流式渲染用的 htmlparser2 + morphdom。只在沙箱外壳里加载：
 * 导出的独立网页没有流式阶段，不打包它。
 */
export let GEN_UI_STREAMING_VENDOR_FILE = 'streaming-helpers.min.js';
export function buildGenUiShellHtml(presetVendorFiles) {
    const vendors = presetVendorFiles
        .map((file) => `<script src="/vendor/${file}"></script>`)
        .join('\n');
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<link rel="stylesheet" href="/runtime/visualize.css">
${vendors}
<script src="/runtime/runtime.js"></script>
</head>
<body>
<div id="minimax-gen-ui-root"></div>
</body>
</html>
`;
}
const notFound = () => new Response(null, { status: 404 });
const COMMON_HEADERS = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
};
/**
 * 只响应已登记沙箱的地址：`/` 是外壳页，`/runtime/*` 是我们的运行时，
 * `/vendor/*` 是清单里的库文件（读取后核对 sha256，不一致按不存在处理）。
 */
export function createGenUiProtocolHandler(options) {
    const read = options.read ?? ((file) => readFile(file));
    const verified = new Map();
    const vendorBody = async (entry) => {
        const cached = verified.get(entry.file);
        if (cached)
            return cached;
        let body;
        try {
            body = await read(path.join(options.assetRoot, 'vendor', entry.file));
        }
        catch {
            return null;
        }
        if (createHash('sha256').update(body).digest('hex') !== entry.sha256)
            return null;
        const bytes = new Uint8Array(body);
        verified.set(entry.file, bytes);
        return bytes;
    };
    return async (request) => {
        if (request.method !== 'GET')
            return new Response(null, { status: 405 });
        const target = parseGenUiSandboxUrl(request.url);
        if (!target || !options.hasSandbox(target.sandboxId))
            return notFound();
        const { pathname } = target;
        if (pathname === '/') {
            const presets = [...GEN_UI_PRESET_VENDOR_FILES, GEN_UI_STREAMING_VENDOR_FILE].filter((file) => options.vendors().some((entry) => entry.file === file));
            return new Response(buildGenUiShellHtml(presets), {
                headers: {
                    ...COMMON_HEADERS,
                    'Content-Type': 'text/html; charset=utf-8',
                    'Content-Security-Policy': buildGenUiSandboxCsp(),
                    'Permissions-Policy': GEN_UI_SANDBOX_PERMISSIONS_POLICY,
                    'Referrer-Policy': 'no-referrer',
                },
            });
        }
        if (pathname.startsWith('/vendor/')) {
            const file = pathname.slice('/vendor/'.length);
            const entry = options.vendors().find((item) => item.file === file);
            const body = entry ? await vendorBody(entry) : null;
            if (!entry || !body)
                return notFound();
            return new Response(body, {
                headers: {
                    ...COMMON_HEADERS,
                    'Content-Type': entry.mimeType,
                    'Access-Control-Allow-Origin': '*',
                },
            });
        }
        const asset = options.runtimeAssets.get(pathname);
        if (!asset)
            return notFound();
        try {
            const body = await read(path.join(options.assetRoot, asset.file));
            return new Response(new Uint8Array(body), {
                headers: { ...COMMON_HEADERS, 'Content-Type': asset.mimeType },
            });
        }
        catch {
            return notFound();
        }
    };
}
