import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { session, net, nativeImage, BrowserWindow, dialog, clipboard } from "electron";
import { GEN_UI_CDN_HOSTS, GEN_UI_SANDBOX_CSP } from "./sandbox-policy";
import { sanitizeExportedSvg } from "./export-request";
import { GEN_UI_PRESET_VENDOR_FILES, usesGenUiChartComponent, GEN_UI_CHART_VENDOR_FILE } from "./sandbox-protocol";
import { variablesCss, buildStandaloneHtml, exportFileName, sha256Hex } from "./standalone-export";
import { getCategoryLogger } from "../../utils/logger";
const log = getCategoryLogger('main');
const EXPORT_CAPTURE_PARTITION = 'gen-ui-export-capture';
const CAPTURE_HOST = 'gen-ui-capture.invalid';
const CAPTURE_TIMEOUT_MS = 10000;
const CAPTURE_SETTLE_DELAY_MS = 80;
export let SNAPSHOT_EXPORT_PADDING_PX = 24;
export let EXPORT_CAPTURE_TARGET_SCALE = 2;
export let EXPORT_CAPTURE_MAX_PIXEL_SIDE = 16384;
const INITIAL_CAPTURE_WINDOW_MAX_WIDTH = 1280;
const INITIAL_CAPTURE_WINDOW_MAX_HEIGHT = 800;
const MAX_CAPTURE_WIDTH = 4096 + SNAPSHOT_EXPORT_PADDING_PX * 2;
const MAX_CAPTURE_HEIGHT = 16384 + SNAPSHOT_EXPORT_PADDING_PX * 2;
const ALLOWED_CAPTURE_CDN_HOSTS = new Set(GEN_UI_CDN_HOSTS);
const ALLOWED_CAPTURE_SUBRESOURCE_TYPES = new Set(['stylesheet', 'font', 'image']);
/** 追踪当前在途的离屏截图窗口，供观测探针识别导出窗口崩溃而不污染主窗口 app.crash。 */
const activeExportCaptureWindows = new WeakSet();
let activeExportCaptureCount = 0;
export function isGenUiExportCaptureWindow(window) {
    return activeExportCaptureWindows.has(window);
}
export function hasActiveGenUiExportCapture() {
    return activeExportCaptureCount > 0;
}
/**
 * 导出快照默认以 2× 原生 HiDPI 光栅化；超高长图按单边 16384px 纹理上限动态降缩放，避免 GPU 截断。
 */
export function resolveCaptureScaleFactor(width, height) {
    const longest = Math.max(1, width, height);
    if (longest * EXPORT_CAPTURE_TARGET_SCALE <= EXPORT_CAPTURE_MAX_PIXEL_SIDE) {
        return EXPORT_CAPTURE_TARGET_SCALE;
    }
    return Math.max(0.5, Math.floor((EXPORT_CAPTURE_MAX_PIXEL_SIDE / longest) * 100) / 100);
}
export function isCaptureRequestAllowed(url, resourceType) {
    if (url.startsWith('data:') || url.startsWith('blob:')) {
        return ALLOWED_CAPTURE_SUBRESOURCE_TYPES.has(resourceType);
    }
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return false;
    }
    if (parsed.protocol !== 'https:')
        return false;
    if (parsed.hostname === CAPTURE_HOST) {
        return (resourceType === 'mainFrame' || ALLOWED_CAPTURE_SUBRESOURCE_TYPES.has(resourceType));
    }
    return (ALLOWED_CAPTURE_SUBRESOURCE_TYPES.has(resourceType) &&
        ALLOWED_CAPTURE_CDN_HOSTS.has(parsed.hostname));
}
function escapeHtml(text) {
    return text.replace(/[&<>"]/gu, (char) => char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : '&quot;');
}
export function buildSnapshotDocument(snapshot, appearance, baseCss) {
    const csp = GEN_UI_SANDBOX_CSP.replace(/script-src [^;]+/u, "script-src 'none'").replace(/\s'self'/gu, '');
    const safeBaseCss = baseCss.replace(/<\/style/giu, '<\\/style');
    const safeExtraStyles = snapshot.styles.replace(/<\/style/giu, '<\\/style');
    const safeSnapshotHtml = snapshot.html
        .replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*(?:["']?\s*refresh\b[^>]*>|[^>\s]*\brefresh\b[^>]*>)/giu, '')
        .replace(/<base\b[^>]*>/giu, '');
    return `<!doctype html>
<html lang="${escapeHtml(appearance.locale)}" data-theme="${appearance.theme}" style="color-scheme:${appearance.theme}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<style>${safeBaseCss}</style>
<style>${variablesCss(appearance)}html{margin:0;padding:0;background:var(--background);overflow:hidden}body{margin:0;padding:${SNAPSHOT_EXPORT_PADDING_PX}px;background:var(--background);overflow:hidden}#minimax-gen-ui-root{width:100%}</style>
${safeExtraStyles ? `<style>${safeExtraStyles}</style>` : ''}
</head>
<body>
<div id="minimax-gen-ui-root">${safeSnapshotHtml}</div>
</body>
</html>`;
}
const pendingCaptureDocs = new Map();
let captureSessionReady = false;
function ensureCaptureSession() {
    const target = session.fromPartition(EXPORT_CAPTURE_PARTITION, { cache: false });
    if (captureSessionReady)
        return target;
    captureSessionReady = true;
    target.setPermissionCheckHandler(() => false);
    target.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    target.setDevicePermissionHandler(() => false);
    target.on('will-download', (event) => event.preventDefault());
    target.webRequest?.onBeforeRequest?.((details, callback) => {
        callback({ cancel: !isCaptureRequestAllowed(details.url, details.resourceType) });
    });
    target.protocol.handle('https', (request) => {
        let parsed;
        try {
            parsed = new URL(request.url);
        }
        catch {
            return new Response(null, { status: 400 });
        }
        if (parsed.hostname === CAPTURE_HOST) {
            const token = parsed.pathname.replace(/^\/+/u, '');
            const doc = pendingCaptureDocs.get(token);
            if (doc === undefined)
                return new Response(null, { status: 404 });
            return new Response(doc, {
                status: 200,
                headers: {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            });
        }
        if (!ALLOWED_CAPTURE_CDN_HOSTS.has(parsed.hostname)) {
            return new Response(null, { status: 403 });
        }
        return net.fetch(request, { bypassCustomProtocolHandlers: true });
    });
    return target;
}
function withCaptureTimeout(promise, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timeout`)), CAPTURE_TIMEOUT_MS);
        }),
    ]).finally(() => {
        if (timer)
            clearTimeout(timer);
    });
}
async function waitForPaintSettle(webContents) {
    await new Promise((resolve) => {
        let finished = false;
        let settleTimer;
        let fallbackTimer;
        const finish = () => {
            if (finished)
                return;
            finished = true;
            if (fallbackTimer)
                clearTimeout(fallbackTimer);
            if (settleTimer)
                clearTimeout(settleTimer);
            resolve();
        };
        fallbackTimer = setTimeout(finish, 300);
        webContents.once('paint', () => {
            if (fallbackTimer)
                clearTimeout(fallbackTimer);
            settleTimer = setTimeout(finish, CAPTURE_SETTLE_DELAY_MS);
        });
        webContents.invalidate();
    });
}
/**
 * 优先走 CDP 离屏整页截图：
 * - `captureBeyondViewport` + `setDeviceMetricsOverride` 绕过 Windows HWND 屏幕高度上限（长图不截断）；
 * - 显式指定 `deviceScaleFactor`（默认 2×）避免 Electron OSR 以 1× 光栅化再放大导致的发糊。
 */
async function captureWithCdp(webContents, width, height) {
    const dbg = webContents.debugger;
    if (!dbg)
        return null;
    const deviceScaleFactor = resolveCaptureScaleFactor(width, height);
    let attached = false;
    try {
        dbg.attach('1.3');
        attached = true;
        await withCaptureTimeout(dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor,
            mobile: false,
        }), 'Offscreen export capture metrics override');
        await waitForPaintSettle(webContents);
        const result = (await withCaptureTimeout(dbg.sendCommand('Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: true,
            fromSurface: true,
            clip: { x: 0, y: 0, width, height, scale: 1 },
        }), 'Offscreen export capture screenshot'));
        if (typeof result?.data !== 'string' || result.data.length === 0)
            return null;
        const image = nativeImage.createFromBuffer(Buffer.from(result.data, 'base64'));
        return image.isEmpty() ? null : image;
    }
    finally {
        if (attached && !webContents.isDestroyed?.()) {
            try {
                dbg.detach();
            }
            catch {
                // 窗口销毁前调试器可能已断开。
            }
        }
    }
}
async function defaultCaptureSnapshotImage(input, onBeforeDestroyCaptureWindow) {
    ensureCaptureSession();
    const token = randomUUID();
    const captureUrl = `https://${CAPTURE_HOST}/${token}`;
    pendingCaptureDocs.set(token, input.html);
    const width = Math.max(1, Math.min(Math.ceil(input.width), MAX_CAPTURE_WIDTH));
    const height = Math.max(1, Math.min(Math.ceil(input.height), MAX_CAPTURE_HEIGHT));
    const initialWidth = Math.min(width, INITIAL_CAPTURE_WINDOW_MAX_WIDTH);
    const initialHeight = Math.min(height, INITIAL_CAPTURE_WINDOW_MAX_HEIGHT);
    const win = new BrowserWindow({
        show: false,
        frame: false,
        width: initialWidth,
        height: initialHeight,
        useContentSize: true,
        enableLargerThanScreen: true,
        paintWhenInitiallyHidden: true,
        backgroundColor: input.theme === 'dark' ? '#1c1c1c' : '#ffffff',
        webPreferences: {
            offscreen: true,
            partition: EXPORT_CAPTURE_PARTITION,
            javascript: false,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            plugins: false,
            spellcheck: false,
            backgroundThrottling: false,
        },
    });
    activeExportCaptureWindows.add(win);
    activeExportCaptureCount += 1;
    try {
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on?.('will-navigate', (event, url) => {
            if (url !== captureUrl)
                event.preventDefault();
        });
        win.webContents.on?.('will-redirect', (event, url) => {
            if (url !== captureUrl)
                event.preventDefault();
        });
        await withCaptureTimeout(win.loadURL(captureUrl), 'Offscreen export capture load');
        try {
            const cdpImage = await captureWithCdp(win.webContents, width, height);
            if (cdpImage)
                return cdpImage;
        }
        catch (error) {
            log.warn('[gen-ui-export] CDP snapshot capture failed, falling back to capturePage', error);
        }
        if (width > initialWidth || height > initialHeight) {
            win.setContentSize?.(width, height);
        }
        await waitForPaintSettle(win.webContents);
        return await win.webContents.capturePage({ x: 0, y: 0, width, height });
    }
    finally {
        pendingCaptureDocs.delete(token);
        if (!win.isDestroyed()) {
            if (typeof win.id === 'number') {
                try {
                    onBeforeDestroyCaptureWindow?.(win.id);
                }
                catch {
                    // 观测标记失败不得阻塞离屏窗口销毁。
                }
            }
            win.destroy();
        }
        activeExportCaptureCount = Math.max(0, activeExportCaptureCount - 1);
    }
}
export function createGenUiCardExporter(options) {
    const read = options.read ?? ((file) => readFile(file));
    const captureSnapshotImage = options.captureSnapshotImage ??
        ((input) => defaultCaptureSnapshotImage(input, options.onBeforeDestroyCaptureWindow));
    const readVendor = async (entry) => {
        try {
            return await read(path.join(options.assetRoot, 'vendor', entry.file));
        }
        catch {
            return null;
        }
    };
    async function standalone(request) {
        const [css, runtime] = await Promise.all([
            read(path.join(options.assetRoot, 'visualize.css')),
            read(path.join(options.assetRoot, 'runtime.js')),
        ]);
        const vendors = options.vendors();
        const built = await buildStandaloneHtml({ title: request.title, html: request.html, appearance: request.appearance }, {
            css: css.toString('utf8'),
            runtime: runtime.toString('utf8'),
            presetVendors: [
                ...GEN_UI_PRESET_VENDOR_FILES,
                // 预置图表组件在沙箱里按需加载 Chart.js；独立网页没有沙箱的 /vendor，直接内嵌。
                ...(usesGenUiChartComponent(request.html) ? [GEN_UI_CHART_VENDOR_FILE] : []),
            ]
                .map((file) => vendors.find((entry) => entry.file === file))
                .filter((entry) => entry !== undefined),
            vendors,
            readVendor,
        });
        return built.html;
    }
    async function saveAs(host, title, extension, body) {
        const window = options.windowOf(host);
        const dialogOptions = {
            defaultPath: path.join(os.homedir(), 'Downloads', exportFileName(title, extension)),
            filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
        };
        const picked = window
            ? await dialog.showSaveDialog(window, dialogOptions)
            : await dialog.showSaveDialog(dialogOptions);
        if (picked.canceled || !picked.filePath)
            return { ok: false, reason: 'cancelled' };
        await writeFile(picked.filePath, body);
        return { ok: true, path: picked.filePath };
    }
    async function handle(host, request) {
        try {
            if (request.kind === 'html') {
                return await saveAs(host, request.title, 'html', await standalone(request));
            }
            if (request.kind === 'html-file') {
                const html = await standalone(request);
                const dir = path.join(os.tmpdir(), 'minimax-gen-ui-publish', sha256Hex(html).slice(0, 16));
                await mkdir(dir, { recursive: true });
                const file = path.join(dir, 'index.html');
                await writeFile(file, html, 'utf8');
                return {
                    ok: true,
                    path: file,
                    bytes: Buffer.byteLength(html, 'utf8'),
                    sha256: sha256Hex(html),
                };
            }
            if (request.kind === 'svg') {
                return await saveAs(host, request.title, 'svg', sanitizeExportedSvg(request.svg));
            }
            const baseCss = (await read(path.join(options.assetRoot, 'visualize.css'))).toString('utf8');
            const documentHtml = buildSnapshotDocument(request.snapshot, request.appearance, baseCss);
            const image = await captureSnapshotImage({
                html: documentHtml,
                width: Math.min(request.snapshot.width + SNAPSHOT_EXPORT_PADDING_PX * 2, MAX_CAPTURE_WIDTH),
                height: Math.min(request.snapshot.height + SNAPSHOT_EXPORT_PADDING_PX * 2, MAX_CAPTURE_HEIGHT),
                theme: request.appearance.theme,
            });
            if (request.kind === 'copy-image') {
                clipboard.writeImage(image);
                return { ok: true };
            }
            return await saveAs(host, request.title, 'png', image.toPNG());
        }
        catch (error) {
            log.warn(`[gen-ui-export] ${request.kind} failed`, error);
            return { ok: false, reason: 'failed' };
        }
    }
    return { handle };
}
