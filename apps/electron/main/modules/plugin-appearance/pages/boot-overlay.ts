import { BootSequence } from "./boot-sequence";
import { PAGE_CHANNELS, PageBridgeError } from "./contract";
import { observeDisposableRendererExit } from "../../../lifecycle/renderer-incident-controller";
import { hardenPageContents, createFirstFrameWatch } from "./page-contents";
/** Spec 4.1, 4.7, verify B5: main window, first load after launch, nothing else. */
export function shouldCreateBootOverlay(kind, alreadyAttempted) {
    return kind === 'main' && !alreadyAttempted;
}
/**
 * The boot screen layer has no colour of its own (spec 4.8): where the page draws nothing or is
 * translucent, the main window shows through as it is at that moment.
 */
export let BOOT_OVERLAY_BACKGROUND = '#00000000';
function isEscape(input) {
    return input.type === 'keyDown' && input.key === 'Escape';
}
/**
 * The plugin boot screen: a transparent WebContentsView laid over the whole content area of the
 * main window on its first load. The renderer's own startup screen (the default animation, or the
 * main interface once that is done) stays underneath and shows through wherever the page is
 * transparent, so a page that fades itself out dissolves into the main interface. Removing the
 * overlay is immediate, with no transition of its own, and always reveals whatever the renderer
 * shows at that moment: the same picture as without the plugin (spec 4.4.4, 4.8).
 */
export class BootOverlayController {
    constructor(deps) {
        this.deps = deps;
        this.attempted = false;
        this.active = null;
        this.runtimeResult = null;
    }
    get isShowing() {
        return this.active !== null;
    }
    attach(window, kind) {
        if (!shouldCreateBootOverlay(kind, this.attempted))
            return false;
        this.attempted = true;
        const page = this.deps.service.peekPageSlot('boot');
        if (!page)
            return false;
        try {
            this.show(window, page);
            return true;
        }
        catch (error) {
            this.deps.log(`[PluginBoot] fallback reason=load-failed error=${String(error)}`);
            this.active = null;
            return false;
        }
    }
    /** Main learned the local runtime start result (`waitForLocalRuntime`). */
    notifyRuntimeResult(healthy) {
        this.runtimeResult = healthy;
        const sequence = this.active?.sequence;
        if (!sequence)
            return;
        if (healthy)
            sequence.runtimeReady();
        else
            sequence.runtimeFailed();
    }
    /** Sends an event to the boot page, if one is showing. */
    sendEvent(name, payload) {
        const contents = this.active?.view.webContents;
        if (!contents || contents.isDestroyed())
            return;
        try {
            contents.send(PAGE_CHANNELS.event, name, payload);
        }
        catch {
            // The page may be going away; the overlay cleanup handles it.
        }
    }
    show(window, page) {
        const view = this.deps.createView();
        const contents = view.webContents;
        view.setBackgroundColor(BOOT_OVERLAY_BACKGROUND);
        window.contentView.addChildView(view);
        const cleanup = [];
        const sequence = new BootSequence({
            setTimeout: this.deps.setTimeout,
            clearTimeout: this.deps.clearTimeout,
            now: this.deps.now,
            log: this.deps.log,
            onProgress: (progress) => this.sendEvent('progress', progress),
            onReady: () => this.sendEvent('ready'),
            onEnd: (reason, detail) => this.remove(reason, detail),
        });
        // Esc belongs to the host: handled before the page, host window controls, or main renderer sees it.
        const onInput = (event, input) => {
            if (!isEscape(input))
                return;
            event.preventDefault();
            sequence.escape();
        };
        const windowControls = this.deps.createWindowControls?.(window, {
            onBeforeInputEvent: onInput,
            onFail: () => sequence.fail('crash'),
        }) ?? null;
        if (windowControls)
            cleanup.push(() => windowControls.dispose());
        const layout = () => {
            if (window.isDestroyed())
                return;
            const [width = 0, height = 0] = window.getContentSize();
            view.setBounds({ x: 0, y: 0, width, height });
            windowControls?.layout();
        };
        layout();
        const active = { window, view, page, sequence, cleanup };
        this.active = active;
        this.deps.log(`[PluginBoot] shown plugin=${page.pluginKey} url=${page.url}`);
        window.on('resize', layout);
        cleanup.push(() => window.removeListener('resize', layout));
        const onWindowClosed = () => this.remove('fallback', 'load-failed');
        window.on('closed', onWindowClosed);
        cleanup.push(() => window.removeListener('closed', onWindowClosed));
        contents.on('before-input-event', onInput);
        window.webContents.on('before-input-event', onInput);
        cleanup.push(() => window.webContents.removeListener('before-input-event', onInput));
        hardenPageContents(contents);
        const watch = createFirstFrameWatch({
            capture: () => this.deps.capture(contents),
            onPainted: () => {
                this.deps.log('[PluginBoot] first-frame');
            },
            onMissing: () => sequence.fail('no-first-frame'),
            timeoutMs: this.deps.firstFrameTimeoutMs,
            setTimeout: this.deps.setTimeout,
            clearTimeout: this.deps.clearTimeout,
            now: this.deps.now,
        });
        cleanup.push(() => watch.dispose());
        contents.on('dom-ready', (() => {
            watch.start();
            contents.focus();
        }));
        // A dead page renderer only falls back to the default boot animation; it is never reloaded.
        cleanup.push(observeDisposableRendererExit(contents, () => sequence.fail('crash')));
        contents.on('did-fail-load', ((_event, errorCode, _description, _url, isMainFrame) => {
            if (isMainFrame && errorCode !== -3)
                sequence.fail('load-failed');
        }));
        cleanup.push(this.deps.router.register(contents.id, {
            slot: 'boot',
            pluginKey: page.pluginKey,
            init: () => ({
                slot: 'boot',
                appearance: this.deps.appearance(),
                progress: sequence.progress,
                ready: sequence.ready,
            }),
            call: (method) => {
                switch (method) {
                    case 'getSettings':
                        return this.deps.service.getPluginSettings(page.pluginKey);
                    case 'getAppearance':
                        return this.deps.appearance();
                    case 'dismiss':
                        sequence.dismiss();
                        return undefined;
                    default:
                        throw new PageBridgeError('unknown_method');
                }
            },
        }));
        const applyLifecycle = (state) => {
            if (state.authFailed)
                sequence.authFailed();
            else if (state.mainRendererFirstRendered)
                sequence.firstRender();
        };
        cleanup.push(this.deps.service.onLifecycleChanged(applyLifecycle));
        applyLifecycle(this.deps.service.getLifecycleState());
        if (this.runtimeResult !== null)
            this.notifyRuntimeResult(this.runtimeResult);
        if (sequence.ended)
            return;
        void this.deps.service
            .getPageSlot('boot')
            .then((launch) => {
            if (this.active !== active || sequence.ended)
                return;
            if (!launch) {
                sequence.fail('cache');
                return;
            }
            this.deps.setScope(launch.unit);
            return contents.loadURL(launch.url);
        })
            .catch(() => {
            if (this.active === active)
                sequence.fail('load-failed');
        });
    }
    remove(reason, detail) {
        const active = this.active;
        if (!active)
            return;
        this.active = null;
        active.sequence.dispose();
        for (const dispose of active.cleanup.splice(0)) {
            try {
                dispose();
            }
            catch {
                // Keep removing the rest.
            }
        }
        try {
            if (!active.window.isDestroyed())
                active.window.contentView.removeChildView(active.view);
        }
        catch {
            // The window may already be gone.
        }
        try {
            if (!active.view.webContents.isDestroyed())
                active.view.webContents.close();
        }
        catch {
            // Already closed.
        }
        this.deps.setScope(null);
        this.deps.log(`[PluginBoot] removed reason=${reason}${detail ? ` detail=${detail}` : ''}`);
    }
}

