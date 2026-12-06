import { randomBytes } from "node:crypto";
import { BrowserWindow, app, session } from "electron";
import { ELECTRON_RUN_DIALOG_EVENT, ELECTRON_WILL_PREVENT_UNLOAD_EVENT } from "../browser/electron-dialog-events";
import { hasPaintedContent } from "../plugin-appearance/pages/page-contents";
import { createHtmlThumbnailAuthority } from "./authority";
import { HtmlThumbnailCache, buildHtmlThumbnailCacheKey } from "./cache";
import { configureHtmlThumbnailSession } from "./network-guard";
import { HTML_THUMBNAIL_PARTITION, HTML_THUMBNAIL_PROTOCOL, buildHtmlThumbnailEntryUrl } from "./protocol";
export let HTML_THUMBNAIL_VIEWPORT_WIDTH = 1280;
export let HTML_THUMBNAIL_VIEWPORT_HEIGHT = 960;
export let HTML_THUMBNAIL_OUTPUT_WIDTH = 640;
export let HTML_THUMBNAIL_OUTPUT_HEIGHT = 480;
export let HTML_THUMBNAIL_JPEG_QUALITY = 82;
// 64x48 = 3,072 box-averaged blocks (<= 4,096 so hasPaintedContent inspects every block).
const PAINT_PROBE_WIDTH = 64;
const PAINT_PROBE_HEIGHT = 48;
const DEFAULT_MAX_QUEUED_CAPTURES = 24;
const DEFAULT_DOM_READY_SOFT_TIMEOUT_MS = 2200;
const DEFAULT_LOAD_HARD_TIMEOUT_MS = 3200;
const DEFAULT_SETTLE_TIMEOUT_MS = 1200;
const DEFAULT_CAPTURE_CALL_TIMEOUT_MS = 800;
/**
 * Waits for web fonts, in-viewport images, and two animation frames, then checks whether
 * document.body actually rendered any visible content (non-whitespace text, loaded <img>,
 * non-empty <svg>, <canvas>/controls/tables, or styled child boxes). Empty SPA mount shells
 * such as <div id="root"></div> whose external CDN script was blocked resolve to false.
 */
const SETTLE_AND_DETECT_VISIBLE_CONTENT_SCRIPT = `new Promise((resolve) => {
  const hasVisibleDomContent = () => {
    const body = document.body;
    if (!body) return false;
    if (body.tagName === 'FRAMESET') return true;
    const text = String(body.innerText || '').replace(/\\s+/g, '');
    if (text.length > 0) return true;

    const inViewport = (el) => {
      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity || '1') <= 0.01
      ) {
        return null;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      if (
        rect.bottom <= 0 ||
        rect.right <= 0 ||
        rect.top >= window.innerHeight ||
        rect.left >= window.innerWidth
      ) {
        return null;
      }
      return { rect, style };
    };

    for (const img of Array.from(body.querySelectorAll('img'))) {
      if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 && inViewport(img)) {
        return true;
      }
    }

    for (const svg of Array.from(body.querySelectorAll('svg'))) {
      if (
        svg.querySelector('path,rect,circle,ellipse,line,polyline,polygon,text,image,use') &&
        inViewport(svg)
      ) {
        return true;
      }
    }

    for (const media of Array.from(
      body.querySelectorAll('canvas,input,button,select,textarea,table,hr,progress,meter'),
    )) {
      if (inViewport(media)) return true;
    }

    const isTransparent = (color) =>
      !color ||
      color === 'transparent' ||
      /^rgba\\(\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*0(?:\\.0+)?\\s*\\)$/i.test(color);

    const nodes = body.querySelectorAll('*');
    const limit = Math.min(nodes.length, 500);
    for (let i = 0; i < limit; i += 1) {
      const el = nodes[i];
      const box = inViewport(el);
      if (!box || box.rect.width < 2 || box.rect.height < 2) continue;
      const { style } = box;
      const hasBg =
        !isTransparent(style.backgroundColor) ||
        Boolean(style.backgroundImage && style.backgroundImage !== 'none');
      const hasBorder =
        (parseFloat(style.borderTopWidth) > 0 && !isTransparent(style.borderTopColor)) ||
        (parseFloat(style.borderRightWidth) > 0 && !isTransparent(style.borderRightColor)) ||
        (parseFloat(style.borderBottomWidth) > 0 && !isTransparent(style.borderBottomColor)) ||
        (parseFloat(style.borderLeftWidth) > 0 && !isTransparent(style.borderLeftColor));
      const hasShadow = Boolean(style.boxShadow && style.boxShadow !== 'none');
      if (hasBg || hasBorder || hasShadow) return true;
    }
    return false;
  };

  const waitFonts = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
  waitFonts
    .catch(() => undefined)
    .then(() => {
      const pendingImages = Array.from(document.images)
        .filter((img) => {
          if (img.complete) return false;
          const rect = img.getBoundingClientRect();
          return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
        })
        .slice(0, 12)
        .map((img) => new Promise((done) => {
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        }));
      return Promise.all(pendingImages);
    })
    .catch(() => undefined)
    .then(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(hasVisibleDomContent()))));
})`;
function installSilentDialogGuards(contents) {
    contents.removeAllListeners?.(ELECTRON_RUN_DIALOG_EVENT);
    contents.on(ELECTRON_RUN_DIALOG_EVENT, (_info, callback) => {
        if (typeof callback === 'function')
            callback(false, '');
    });
    contents.on(ELECTRON_WILL_PREVENT_UNLOAD_EVENT, (event) => {
        event?.preventDefault?.();
    });
    contents.on('will-attach-webview', (event) => {
        event?.preventDefault?.();
    });
}
function defaultCreateOffscreenWindow() {
    const win = new BrowserWindow({
        show: false,
        width: HTML_THUMBNAIL_VIEWPORT_WIDTH,
        height: HTML_THUMBNAIL_VIEWPORT_HEIGHT,
        backgroundColor: '#ffffff',
        paintWhenInitiallyHidden: true,
        webPreferences: {
            offscreen: true,
            partition: HTML_THUMBNAIL_PARTITION,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            backgroundThrottling: false,
        },
    });
    return win;
}
function imageHasPaintedContent(image) {
    const size = image.getSize();
    if (size.width <= 0 || size.height <= 0)
        return false;
    const probe = size.width > PAINT_PROBE_WIDTH || size.height > PAINT_PROBE_HEIGHT
        ? image.resize({
            width: PAINT_PROBE_WIDTH,
            height: PAINT_PROBE_HEIGHT,
            quality: 'better',
        })
        : image;
    const probeSize = probe.getSize();
    return hasPaintedContent(probe.toBitmap(), probeSize.width, probeSize.height);
}
export class HtmlThumbnailService {
    constructor(options = {}) {
        this.options = options;
        this.queue = [];
        this.inFlightByCacheKey = new Map();
        this.activeContext = null;
        this.sessionConfigured = false;
        this.offscreenWindow = null;
        this.pendingAdmissions = 0;
        this.processingQueue = false;
        this.activeJobController = null;
        this.disposed = false;
        const getUserDataDir = options.getUserDataDir ?? (() => app.getPath('userData'));
        this.authorize = options.authorize ?? createHtmlThumbnailAuthority();
        this.cache = options.cache ?? new HtmlThumbnailCache(getUserDataDir);
        this.getSession =
            options.getSession ??
                (() => session.fromPartition(HTML_THUMBNAIL_PARTITION, {
                    cache: false,
                }));
        this.createWindow = options.createWindow ?? defaultCreateOffscreenWindow;
    }
    async capture(input, signal) {
        if (this.disposed || signal?.aborted)
            return null;
        this.pendingAdmissions += 1;
        let enqueuedPromise = null;
        try {
            const authorized = await this.authorize(input);
            if (!authorized || this.disposed || signal?.aborted)
                return null;
            const cacheKey = buildHtmlThumbnailCacheKey({
                canonicalFilePath: authorized.canonicalFilePath,
                sizeBytes: authorized.sizeBytes,
                mtimeMs: authorized.mtimeMs,
                scope: authorized.scope,
            });
            const cached = await this.cache.read(cacheKey);
            if (cached)
                return { mimeType: 'image/jpeg', bytes: cached };
            if (this.disposed || signal?.aborted)
                return null;
            enqueuedPromise = this.joinOrEnqueueCapture(cacheKey, authorized, signal);
        }
        finally {
            this.pendingAdmissions = Math.max(0, this.pendingAdmissions - 1);
            if (!this.processingQueue && this.queue.length === 0 && this.pendingAdmissions === 0) {
                this.destroyOffscreenWindow();
            }
        }
        return enqueuedPromise;
    }
    async shutdown() {
        if (this.disposed)
            return;
        this.disposed = true;
        while (this.queue.length > 0) {
            const job = this.queue.shift();
            if (!job)
                break;
            if (job.onAbort)
                job.signal.removeEventListener('abort', job.onAbort);
            job.resolve(null);
        }
        this.activeJobController?.abort();
        for (const shared of this.inFlightByCacheKey.values()) {
            shared.controller.abort();
        }
        this.inFlightByCacheKey.clear();
        this.destroyOffscreenWindow();
    }
    joinOrEnqueueCapture(cacheKey, target, callerSignal) {
        let shared = this.inFlightByCacheKey.get(cacheKey);
        if (!shared) {
            const controller = new AbortController();
            const promise = this.enqueueRender(target, controller.signal)
                .then(async (output) => {
                if (output) {
                    await this.cache.write(cacheKey, output.bytes);
                }
                return output;
            })
                .finally(() => {
                if (this.inFlightByCacheKey.get(cacheKey)?.controller === controller) {
                    this.inFlightByCacheKey.delete(cacheKey);
                }
            });
            shared = { controller, promise, subscribers: 0 };
            this.inFlightByCacheKey.set(cacheKey, shared);
        }
        const entry = shared;
        entry.subscribers += 1;
        if (!callerSignal) {
            return entry.promise;
        }
        return new Promise((resolve) => {
            let settled = false;
            const onCallerAbort = () => {
                if (settled)
                    return;
                settled = true;
                entry.subscribers = Math.max(0, entry.subscribers - 1);
                if (entry.subscribers === 0) {
                    entry.controller.abort();
                }
                resolve(null);
            };
            if (callerSignal.aborted) {
                onCallerAbort();
                return;
            }
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
            void entry.promise.then((result) => {
                callerSignal.removeEventListener('abort', onCallerAbort);
                if (settled)
                    return;
                settled = true;
                resolve(result);
            }, () => {
                callerSignal.removeEventListener('abort', onCallerAbort);
                if (settled)
                    return;
                settled = true;
                resolve(null);
            });
        });
    }
    enqueueRender(target, signal) {
        if (this.disposed || signal.aborted)
            return Promise.resolve(null);
        const maxQueued = this.options.maxQueuedCaptures ?? DEFAULT_MAX_QUEUED_CAPTURES;
        if (this.queue.length >= maxQueued)
            return Promise.resolve(null);
        return new Promise((resolve) => {
            const job = { target, signal, resolve };
            const onAbort = () => {
                const idx = this.queue.indexOf(job);
                if (idx >= 0) {
                    this.queue.splice(idx, 1);
                    resolve(null);
                }
            };
            job.onAbort = onAbort;
            signal.addEventListener('abort', onAbort, { once: true });
            this.queue.push(job);
            void this.drainQueue();
        });
    }
    async drainQueue() {
        if (this.processingQueue || this.disposed)
            return;
        this.processingQueue = true;
        try {
            while (!this.disposed && this.queue.length > 0) {
                const job = this.queue.shift();
                if (!job)
                    break;
                if (job.onAbort)
                    job.signal.removeEventListener('abort', job.onAbort);
                if (job.signal.aborted) {
                    job.resolve(null);
                    continue;
                }
                const jobController = new AbortController();
                this.activeJobController = jobController;
                const forwardAbort = () => jobController.abort();
                job.signal.addEventListener('abort', forwardAbort, { once: true });
                try {
                    const result = await this.renderSingleTarget(job.target, jobController.signal);
                    job.resolve(jobController.signal.aborted ? null : result);
                }
                catch {
                    job.resolve(null);
                }
                finally {
                    job.signal.removeEventListener('abort', forwardAbort);
                    this.activeJobController = null;
                    this.activeContext = null;
                }
            }
        }
        finally {
            this.processingQueue = false;
            if (this.queue.length === 0 && this.pendingAdmissions === 0) {
                this.destroyOffscreenWindow();
            }
        }
    }
    ensureWindow() {
        if (!this.sessionConfigured) {
            configureHtmlThumbnailSession(this.getSession(), () => this.activeContext);
            this.sessionConfigured = true;
        }
        if (this.offscreenWindow &&
            !this.offscreenWindow.isDestroyed() &&
            !this.offscreenWindow.webContents.isDestroyed()) {
            return this.offscreenWindow;
        }
        const win = this.createWindow();
        const { webContents } = win;
        webContents.setAudioMuted(true);
        webContents.setFrameRate?.(30);
        webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        installSilentDialogGuards(webContents);
        webContents.on('will-navigate', (event, url) => {
            if (url === 'about:blank')
                return;
            const activeToken = this.activeContext?.lease.token;
            if (!activeToken || !url.startsWith(`${HTML_THUMBNAIL_PROTOCOL}://${activeToken}/`)) {
                event.preventDefault();
            }
        });
        this.offscreenWindow = win;
        return win;
    }
    destroyOffscreenWindow() {
        const win = this.offscreenWindow;
        this.offscreenWindow = null;
        if (win && !win.isDestroyed()) {
            try {
                win.destroy();
            }
            catch {
                // Ignore teardown race.
            }
        }
    }
    async renderSingleTarget(target, signal) {
        if (signal.aborted || this.disposed)
            return null;
        const token = randomBytes(16).toString('hex');
        this.activeContext = {
            lease: { token, scope: target.scope, requestsServed: 0, bytesServed: 0 },
        };
        const win = this.ensureWindow();
        const { webContents } = win;
        const entryUrl = buildHtmlThumbnailEntryUrl(token, target.entryRoutePath);
        let poisonWindow = false;
        try {
            const loadedState = await this.navigateAndWaitForRenderableDom(webContents, entryUrl, signal);
            if (loadedState === 'failed') {
                poisonWindow = true;
                return null;
            }
            if (loadedState === 'dom-ready-partial') {
                try {
                    webContents.stop();
                }
                catch {
                    // Ignore stop race.
                }
            }
            const settleBudgetMs = this.options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
            const settleOutcome = await this.runValueWithTimeout(webContents.executeJavaScript(SETTLE_AND_DETECT_VISIBLE_CONTENT_SCRIPT, false), loadedState === 'dom-ready-partial' ? Math.min(350, settleBudgetMs) : settleBudgetMs, signal);
            if (settleOutcome.status === 'timed_out') {
                poisonWindow = true;
            }
            else if (settleOutcome.status === 'resolved' && settleOutcome.value === false) {
                // Layer 1 (DOM): empty mount shell / no visible text, media, graphics, or styled boxes.
                return null;
            }
            if (signal.aborted || this.disposed || webContents.isDestroyed())
                return null;
            const captureTimeoutMs = this.options.captureCallTimeoutMs ?? DEFAULT_CAPTURE_CALL_TIMEOUT_MS;
            const captured = await this.captureWithTimeout(webContents, captureTimeoutMs, signal);
            if (!captured) {
                poisonWindow = true;
                return null;
            }
            if (captured.isEmpty())
                return null;
            const size = captured.getSize();
            if (!size.width || !size.height)
                return null;
            // Layer 2 (Pixels, shared with plugin-appearance): reject blank / single-color frames
            // (such as an un-drawn <canvas> or solid white/dark page when CDN scripts were blocked).
            if (!imageHasPaintedContent(captured)) {
                return null;
            }
            const resized = size.width === HTML_THUMBNAIL_OUTPUT_WIDTH && size.height === HTML_THUMBNAIL_OUTPUT_HEIGHT
                ? captured
                : captured.resize({
                    width: HTML_THUMBNAIL_OUTPUT_WIDTH,
                    height: HTML_THUMBNAIL_OUTPUT_HEIGHT,
                    quality: 'better',
                });
            const jpeg = resized.toJPEG(HTML_THUMBNAIL_JPEG_QUALITY);
            if (!jpeg || jpeg.byteLength === 0)
                return null;
            return {
                mimeType: 'image/jpeg',
                bytes: new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength),
            };
        }
        finally {
            this.activeContext = null;
            if (poisonWindow || this.disposed || signal.aborted) {
                this.destroyOffscreenWindow();
            }
            else if ((this.queue.length > 0 || this.pendingAdmissions > 0) &&
                !win.isDestroyed() &&
                !webContents.isDestroyed()) {
                await this.resetToBlank(webContents);
            }
        }
    }
    navigateAndWaitForRenderableDom(webContents, entryUrl, signal) {
        const softMs = this.options.domReadySoftTimeoutMs ?? DEFAULT_DOM_READY_SOFT_TIMEOUT_MS;
        const hardMs = this.options.loadHardTimeoutMs ?? DEFAULT_LOAD_HARD_TIMEOUT_MS;
        return new Promise((resolve) => {
            let finished = false;
            let domReady = false;
            let softTimer = null;
            let hardTimer = null;
            const finish = (state) => {
                if (finished)
                    return;
                finished = true;
                if (softTimer)
                    clearTimeout(softTimer);
                if (hardTimer)
                    clearTimeout(hardTimer);
                signal.removeEventListener('abort', onAbort);
                webContents.removeListener('dom-ready', onDomReady);
                webContents.removeListener('did-finish-load', onDidFinishLoad);
                webContents.removeListener('did-fail-load', onDidFailLoad);
                webContents.removeListener('destroyed', onDestroyed);
                resolve(state);
            };
            const onAbort = () => finish('failed');
            const onDomReady = () => {
                domReady = true;
                if (!softTimer) {
                    softTimer = setTimeout(() => finish('dom-ready-partial'), softMs);
                }
            };
            const onDidFinishLoad = () => finish('loaded');
            const onDidFailLoad = (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
                if (isMainFrame !== false && errorCode !== -3) {
                    finish('failed');
                }
            };
            const onDestroyed = () => finish('failed');
            if (signal.aborted || webContents.isDestroyed()) {
                finish('failed');
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            webContents.on('dom-ready', onDomReady);
            webContents.on('did-finish-load', onDidFinishLoad);
            webContents.on('did-fail-load', onDidFailLoad);
            webContents.on('destroyed', onDestroyed);
            hardTimer = setTimeout(() => finish(domReady ? 'dom-ready-partial' : 'failed'), hardMs);
            void webContents.loadURL(entryUrl).catch(() => {
                if (!domReady)
                    finish('failed');
            });
        });
    }
    runValueWithTimeout(promise, timeoutMs, signal) {
        return new Promise((resolve) => {
            let settled = false;
            const done = (outcome) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                resolve(outcome);
            };
            const onAbort = () => done({ status: 'aborted' });
            const timer = setTimeout(() => done({ status: 'timed_out' }), timeoutMs);
            signal.addEventListener('abort', onAbort, { once: true });
            void promise.then((value) => done({ status: 'resolved', value }), () => done({ status: 'failed' }));
        });
    }
    captureWithTimeout(webContents, timeoutMs, signal) {
        return new Promise((resolve) => {
            let settled = false;
            const done = (image) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                resolve(image);
            };
            const onAbort = () => done(null);
            const timer = setTimeout(() => done(null), timeoutMs);
            signal.addEventListener('abort', onAbort, { once: true });
            void webContents
                .capturePage({
                x: 0,
                y: 0,
                width: HTML_THUMBNAIL_VIEWPORT_WIDTH,
                height: HTML_THUMBNAIL_VIEWPORT_HEIGHT,
            })
                .then((img) => done(img), () => done(null));
        });
    }
    async resetToBlank(webContents) {
        const outcome = await this.runValueWithTimeout(webContents.loadURL('about:blank'), 500, new AbortController().signal);
        if (outcome.status !== 'resolved') {
            this.destroyOffscreenWindow();
        }
    }
}

