import { observeDisposableRendererExit } from "../../../lifecycle/renderer-incident-controller";
export let BOOT_WINDOW_CONTROLS_WIDTH = 138;
export let BOOT_WINDOW_CONTROLS_HEIGHT = 40;
export let BOOT_CONTROLS_ACTION_PREFIX = 'https://mcode-boot-controls.invalid/';
function resolveControlLabels(language) {
    const isEn = !(typeof language === 'string' && language.toLowerCase().startsWith('zh'));
    return {
        minimize: isEn ? 'Minimize' : '最小化',
        maximize: isEn ? 'Maximize' : '最大化',
        restore: isEn ? 'Restore' : '向下还原',
        close: isEn ? 'Close' : '关闭',
    };
}
const CHROMIUM_ZOOM_FACTORS = [
    0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5,
];
function resolveZoomDirection(input) {
    if (input.type !== 'keyDown')
        return null;
    if (!input.control || input.alt || input.meta)
        return null;
    const key = input.key ?? '';
    const code = input.code ?? '';
    if (key === '+' || key === '=' || key === 'Add' || code === 'Equal' || code === 'NumpadAdd') {
        return 'in';
    }
    if (key === '-' ||
        key === '_' ||
        key === 'Subtract' ||
        code === 'Minus' ||
        code === 'NumpadSubtract') {
        return 'out';
    }
    if (!input.shift && (key === '0' || code === 'Digit0' || code === 'Numpad0')) {
        return 'reset';
    }
    return null;
}
function applyHostWindowZoom(hostContents, direction) {
    if (hostContents.isDestroyed?.())
        return;
    if (direction === 'reset') {
        if (hostContents.setZoomFactor)
            hostContents.setZoomFactor(1);
        else
            hostContents.setZoomLevel?.(0);
        return;
    }
    const current = hostContents.getZoomFactor?.() ?? 1;
    if (direction === 'in') {
        const next = CHROMIUM_ZOOM_FACTORS.find((factor) => factor > current + 0.001) ?? 5;
        hostContents.setZoomFactor?.(next);
    }
    else {
        let prev = 0.25;
        for (const factor of CHROMIUM_ZOOM_FACTORS) {
            if (factor >= current - 0.001)
                break;
            prev = factor;
        }
        hostContents.setZoomFactor?.(prev);
    }
}
function isNavigationAborted(error) {
    if (!error || typeof error !== 'object')
        return false;
    const candidate = error;
    return (candidate.code === 'ERR_ABORTED' ||
        candidate.errno === -3 ||
        (typeof candidate.message === 'string' && candidate.message.includes('ERR_ABORTED')));
}
function buildControlsHtml(isDark, isMaximized, language) {
    const labels = resolveControlLabels(language);
    const maxLabel = isMaximized ? labels.restore : labels.maximize;
    const fg = isDark ? '#f4f4f5' : '#18181b';
    const hoverBg = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)';
    const pressBg = isDark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.14)';
    const scrimBg = isDark ? 'rgba(20,20,23,0.68)' : 'rgba(244,244,245,0.68)';
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;user-select:none;}
.bar{position:relative;display:flex;align-items:stretch;width:100%;height:100%;color:${fg};}
.bar::before{content:'';position:absolute;inset:0;z-index:-1;pointer-events:none;background:${scrimBg};-webkit-mask-image:linear-gradient(to right,transparent,#000 18px),linear-gradient(to bottom,#000 28px,transparent);-webkit-mask-composite:source-in;mask-image:linear-gradient(to right,transparent,#000 18px),linear-gradient(to bottom,#000 28px,transparent);mask-composite:intersect;}
button{display:inline-flex;align-items:center;justify-content:center;flex:1 1 0;min-width:0;height:100%;padding:0;border:0;background:transparent;color:inherit;cursor:pointer;transition:background-color .12s ease,color .12s ease;}
button svg{flex-shrink:0;}
button:hover,button:focus-visible{background:${hoverBg};outline:none;}
button:active{background:${pressBg};}
.close:hover,.close:focus-visible{background:#e81123;color:#fff;}
.close:active{background:#c50f1f;color:#fff;}
.icon-restore{display:none;}
body[data-max='1'] .icon-max{display:none;}
body[data-max='1'] .icon-restore{display:block;}
</style></head><body data-max="${isMaximized ? '1' : '0'}"><div class="bar" role="group">
<button type="button" onmousedown="event.preventDefault()" aria-label="${labels.minimize}" title="${labels.minimize}" onclick="location.assign('${BOOT_CONTROLS_ACTION_PREFIX}minimize')"><svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5H10" stroke="currentColor" stroke-width="1" shape-rendering="crispEdges"/></svg></button>
<button id="max" type="button" onmousedown="event.preventDefault()" data-max-label="${labels.maximize}" data-restore-label="${labels.restore}" aria-label="${maxLabel}" title="${maxLabel}" onclick="location.assign('${BOOT_CONTROLS_ACTION_PREFIX}maximize')"><svg class="icon-max" width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1" shape-rendering="crispEdges"/></svg><svg class="icon-restore" width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1" shape-rendering="crispEdges"/><path d="M2.5 2.5V0.5H9.5V7.5H7.5" fill="none" stroke="currentColor" stroke-width="1" shape-rendering="crispEdges"/></svg></button>
<button type="button" class="close" onmousedown="event.preventDefault()" aria-label="${labels.close}" title="${labels.close}" onclick="location.assign('${BOOT_CONTROLS_ACTION_PREFIX}close')"><svg width="10" height="10" viewBox="0 0 10 10"><path d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" stroke="currentColor" stroke-width="1.1"/></svg></button>
</div><script>const sync=()=>{const m=location.hash==='#1';document.body.dataset.max=m?'1':'0';const b=document.getElementById('max');if(b){const l=m?b.dataset.restoreLabel:b.dataset.maxLabel;if(l){b.setAttribute('aria-label',l);b.title=l;}}};sync();window.addEventListener('hashchange',sync);</script></body></html>`;
    return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
/**
 * Host-owned top-right window controls (`138x40`) placed above the Windows plugin boot
 * `WebContentsView` while a boot screen is active. Exposes no capabilities to the plugin
 * page and is torn down together with the boot overlay.
 */
export function attachWindowsBootWindowControls(window, createView, appearance, handlers = {}) {
    const view = createView();
    const contents = view.webContents;
    const zoomContents = contents;
    const hostZoomContents = window.webContents;
    const lockControlsZoom = () => {
        if (contents.isDestroyed())
            return;
        zoomContents.setZoomLevel?.(0);
        zoomContents.setZoomFactor?.(1);
    };
    view.setBackgroundColor('#00000000');
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    void zoomContents.setVisualZoomLevelLimits?.(1, 1);
    lockControlsZoom();
    window.contentView.addChildView(view);
    const resolvedAppearance = appearance();
    const isDark = typeof resolvedAppearance === 'boolean' ? resolvedAppearance : resolvedAppearance.isDark;
    const language = typeof resolvedAppearance === 'boolean' ? undefined : resolvedAppearance.language;
    const initialMaximized = window.isMaximized?.() === true;
    const baseDataUrl = buildControlsHtml(isDark, initialMaximized, language);
    let disposed = false;
    const layout = () => {
        if (disposed || window.isDestroyed())
            return;
        if (window.isFullScreen?.() === true) {
            view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
            return;
        }
        const [width = 0, height = 0] = window.getContentSize();
        const w = Math.min(BOOT_WINDOW_CONTROLS_WIDTH, Math.max(0, width));
        const h = Math.min(BOOT_WINDOW_CONTROLS_HEIGHT, Math.max(0, height));
        view.setBounds({ x: Math.max(0, width - w), y: 0, width: w, height: h });
    };
    layout();
    const onWillNavigate = ((event, url) => {
        if (typeof url !== 'string' || !url.startsWith(BOOT_CONTROLS_ACTION_PREFIX)) {
            event.preventDefault();
            return;
        }
        event.preventDefault();
        if (disposed || window.isDestroyed())
            return;
        const action = url.slice(BOOT_CONTROLS_ACTION_PREFIX.length);
        if (action === 'minimize') {
            window.minimize?.();
        }
        else if (action === 'maximize') {
            if (window.isMaximized?.())
                window.unmaximize?.();
            else
                window.maximize?.();
        }
        else if (action === 'close') {
            window.close?.();
        }
    });
    contents.on('will-navigate', onWillNavigate);
    const failControls = () => {
        if (disposed)
            return;
        handlers.onFail?.();
    };
    let loadGeneration = 0;
    let initialLoadDone = false;
    let latestMaximized = initialMaximized;
    let pendingMaximizedSync = false;
    const loadControlsHash = (maximized, failOnError) => {
        if (disposed || contents.isDestroyed())
            return;
        const generation = ++loadGeneration;
        void contents
            .loadURL(`${baseDataUrl}#${maximized ? '1' : '0'}`)
            .then(() => {
            if (disposed || contents.isDestroyed())
                return;
            lockControlsZoom();
            if (!initialLoadDone) {
                initialLoadDone = true;
                if (pendingMaximizedSync && latestMaximized !== maximized) {
                    pendingMaximizedSync = false;
                    loadControlsHash(latestMaximized, false);
                }
                else {
                    pendingMaximizedSync = false;
                }
            }
        })
            .catch((error) => {
            if (disposed || generation !== loadGeneration || isNavigationAborted(error))
                return;
            if (failOnError)
                failControls();
        });
    };
    const syncMaximized = (maximized) => {
        latestMaximized = maximized;
        if (disposed || contents.isDestroyed())
            return;
        if (!initialLoadDone) {
            pendingMaximizedSync = true;
            return;
        }
        loadControlsHash(maximized, false);
    };
    const onMaximize = () => syncMaximized(true);
    const onUnmaximize = () => syncMaximized(false);
    const onFullScreenChange = () => layout();
    const onBeforeInput = ((event, input) => {
        handlers.onBeforeInputEvent?.(event, input);
        if (disposed || window.isDestroyed())
            return;
        const zoomDirection = resolveZoomDirection(input);
        if (!zoomDirection)
            return;
        event.preventDefault();
        lockControlsZoom();
        applyHostWindowZoom(hostZoomContents, zoomDirection);
    });
    contents.on('before-input-event', onBeforeInput);
    const onZoomChanged = ((event, zoomDirection) => {
        event.preventDefault();
        lockControlsZoom();
        if (!disposed && !window.isDestroyed()) {
            applyHostWindowZoom(hostZoomContents, zoomDirection === 'out' ? 'out' : 'in');
        }
    });
    contents.on('zoom-changed', onZoomChanged);
    const onDidFailLoad = ((_event, errorCode, _description, _url, isMainFrame) => {
        if (isMainFrame && errorCode !== -3)
            failControls();
    });
    contents.on('did-fail-load', onDidFailLoad);
    window.on('maximize', onMaximize);
    window.on('unmaximize', onUnmaximize);
    window.on('enter-full-screen', onFullScreenChange);
    window.on('leave-full-screen', onFullScreenChange);
    const stopCrashWatch = observeDisposableRendererExit(contents, failControls);
    loadControlsHash(initialMaximized, true);
    return {
        layout,
        dispose: () => {
            if (disposed)
                return;
            disposed = true;
            stopCrashWatch();
            contents.removeListener('before-input-event', onBeforeInput);
            contents.removeListener('zoom-changed', onZoomChanged);
            contents.removeListener('did-fail-load', onDidFailLoad);
            contents.removeListener('will-navigate', onWillNavigate);
            window.removeListener('maximize', onMaximize);
            window.removeListener('unmaximize', onUnmaximize);
            window.removeListener('enter-full-screen', onFullScreenChange);
            window.removeListener('leave-full-screen', onFullScreenChange);
            try {
                if (!window.isDestroyed())
                    window.contentView.removeChildView(view);
            }
            catch {
                // Window may already be closing.
            }
            try {
                if (!contents.isDestroyed())
                    contents.close();
            }
            catch {
                // Already closed.
            }
        },
    };
}
