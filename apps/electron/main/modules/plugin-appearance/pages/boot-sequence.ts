/**
 * Timing rules of the plugin boot screen (spec 4.3–4.5), independent of Electron:
 *
 * - ready = local runtime ready AND the main renderer reported its first render;
 * - before ready the page stays as long as it likes; a `dismiss()` before ready is remembered
 *   and honoured at ready;
 * - after ready `dismiss()` ends it at once; without one, it is forced off after 30 s;
 * - Esc ends it at any time (before ready the renderer's default animation shows beneath);
 * - runtime start failure, account initialization failure or a page failure end it at once.
 */
export let BOOT_FORCE_ENTER_AFTER_READY_MS = 30000;
const STAGE_VALUES = { starting: 0.1 };
export class BootSequence {
    constructor(deps) {
        this.deps = deps;
        this.runtimeIsReady = false;
        this.firstRendered = false;
        this.readySent = false;
        this.dismissRequested = false;
        this.endedWith = null;
        this.forceTimer = null;
        this.lastProgress = { stage: 'starting', value: STAGE_VALUES.starting };
        this.startedAt = deps.now();
    }
    get ended() {
        return this.endedWith !== null;
    }
    get ready() {
        return this.readySent;
    }
    get progress() {
        return { ...this.lastProgress };
    }
    runtimeReady() {
        if (this.ended || this.runtimeIsReady)
            return;
        this.runtimeIsReady = true;
        this.update();
    }
    firstRender() {
        if (this.ended || this.firstRendered)
            return;
        this.firstRendered = true;
        this.update();
    }
    runtimeFailed() {
        this.end('runtime-failed');
    }
    authFailed() {
        this.end('auth-failed');
    }
    dismiss() {
        if (this.ended)
            return;
        if (this.readySent) {
            this.end('dismiss');
            return;
        }
        if (!this.dismissRequested) {
            this.dismissRequested = true;
            this.deps.log(`[PluginBoot] dismiss-before-ready elapsedMs=${this.elapsed()}`);
        }
    }
    escape() {
        if (this.ended)
            return;
        this.end(this.readySent ? 'escape-after-ready' : 'escape-before-ready');
    }
    fail(reason) {
        if (this.ended)
            return;
        this.deps.log(`[PluginBoot] fallback reason=${reason} elapsedMs=${this.elapsed()}`);
        this.end('fallback', reason);
    }
    dispose() {
        this.clearForceTimer();
    }
    update() {
        const stage = this.runtimeIsReady && this.firstRendered
            ? 'ready'
            : this.firstRendered
                ? 'interface-rendered'
                : this.runtimeIsReady
                    ? 'runtime-ready'
                    : 'starting';
        const value = stage === 'ready'
            ? 1
            : Math.round((STAGE_VALUES.starting +
                (this.runtimeIsReady ? 0.45 : 0) +
                (this.firstRendered ? 0.35 : 0)) *
                100) / 100;
        this.lastProgress = { stage, value };
        this.deps.log(`[PluginBoot] progress stage=${stage} value=${value}`);
        this.deps.onProgress({ ...this.lastProgress });
        if (stage !== 'ready' || this.readySent)
            return;
        this.readySent = true;
        this.deps.log(`[PluginBoot] ready elapsedMs=${this.elapsed()}`);
        this.deps.onReady();
        if (this.ended)
            return;
        if (this.dismissRequested) {
            this.end('dismiss-before-ready');
            return;
        }
        this.forceTimer = this.deps.setTimeout(() => {
            this.forceTimer = null;
            this.end('forced');
        }, this.deps.forceEnterAfterReadyMs ?? BOOT_FORCE_ENTER_AFTER_READY_MS);
    }
    end(reason, detail) {
        if (this.ended)
            return;
        this.endedWith = reason;
        this.clearForceTimer();
        this.deps.log(`[PluginBoot] end reason=${reason}${detail ? ` detail=${detail}` : ''} ready=${this.readySent} elapsedMs=${this.elapsed()}`);
        this.deps.onEnd(reason, detail);
    }
    clearForceTimer() {
        if (this.forceTimer !== null)
            this.deps.clearTimeout(this.forceTimer);
        this.forceTimer = null;
    }
    elapsed() {
        return Math.max(0, this.deps.now() - this.startedAt);
    }
}

