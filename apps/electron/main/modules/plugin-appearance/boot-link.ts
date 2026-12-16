export let PLUGIN_BOOT_LINK_RETRY_WINDOW_MS = 10000;
export let PLUGIN_BOOT_LINK_RETRY_INTERVAL_MS = 1000;
/** How long a link waits for the runtime before it is dropped (cold start, slow machines). */
export let PLUGIN_BOOT_LINK_RUNTIME_WAIT_MS = 5 * 60000;
const systemClock = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle),
};
function decide(view, name) {
    const named = view.plugins.filter((plugin) => plugin.pluginName === name);
    if (named.length === 0)
        return { kind: 'retry' };
    const withBoot = named.filter((plugin) => plugin.pages.some((page) => page.slot === 'boot'));
    if (withBoot.length === 0)
        return { kind: 'done', outcome: 'no-boot-page' };
    const enabled = withBoot.filter((plugin) => plugin.enabled);
    if (enabled.length === 0)
        return { kind: 'done', outcome: 'plugin-disabled' };
    if (enabled.some((plugin) => plugin.pages.some((page) => page.slot === 'boot' && page.selected))) {
        return { kind: 'done', outcome: 'already-selected' };
    }
    // A converted plugin is a local one; prefer it when an official copy has the same name.
    const chosen = enabled.find((plugin) => !/official/i.test(plugin.source)) ?? enabled[0];
    return { kind: 'done', outcome: 'selected', ref: { pluginKey: chosen.pluginKey, itemId: 'boot' } };
}
export class PluginBootLinkQueue {
    constructor(clock = systemClock, log = () => undefined) {
        this.clock = clock;
        this.pending = null;
        this.host = null;
        this.timer = null;
        this.running = false;
        this.settledListeners = new Set();
        this.log = log;
    }
    setLogger(log) {
        this.log = log;
    }
    get pendingName() {
        return this.pending?.name ?? null;
    }
    /** Called with each link's final outcome (tests and logs). */
    onSettled(listener) {
        this.settledListeners.add(listener);
        return () => this.settledListeners.delete(listener);
    }
    /** The latest link wins. */
    request(pluginName) {
        this.pending = { name: pluginName, requestedAt: this.clock.now(), deadline: null };
        this.log('[PluginAppearance] boot-link queued');
        this.schedule(0);
    }
    connect(host) {
        this.host = host;
        this.schedule(0);
        return () => {
            if (this.host !== host)
                return;
            this.host = null;
            this.cancelTimer();
        };
    }
    cancelTimer() {
        if (this.timer !== null)
            this.clock.clearTimeout(this.timer);
        this.timer = null;
    }
    schedule(ms) {
        this.cancelTimer();
        if (!this.pending || !this.host)
            return;
        this.timer = this.clock.setTimeout(() => {
            this.timer = null;
            void this.attempt();
        }, ms);
    }
    settle(request, outcome) {
        if (this.pending === request)
            this.pending = null;
        this.log(`[PluginAppearance] boot-link ${outcome}`);
        for (const listener of this.settledListeners)
            listener(outcome);
    }
    async attempt() {
        const request = this.pending;
        const host = this.host;
        if (!request || !host || this.running)
            return;
        const now = this.clock.now();
        if (!host.isRuntimeReady()) {
            if (now - request.requestedAt >= PLUGIN_BOOT_LINK_RUNTIME_WAIT_MS) {
                this.settle(request, 'runtime-not-ready');
            }
            else {
                this.schedule(PLUGIN_BOOT_LINK_RETRY_INTERVAL_MS);
            }
            return;
        }
        request.deadline ?? (request.deadline = now + PLUGIN_BOOT_LINK_RETRY_WINDOW_MS);
        this.running = true;
        try {
            const view = await host.refresh();
            if (this.pending !== request)
                return;
            const decision = decide(view, request.name);
            if (decision.kind === 'retry') {
                if (this.clock.now() >= request.deadline)
                    this.settle(request, 'not-found');
                else
                    this.schedule(PLUGIN_BOOT_LINK_RETRY_INTERVAL_MS);
                return;
            }
            if (decision.outcome !== 'selected' || !decision.ref) {
                this.settle(request, decision.outcome);
                return;
            }
            const result = await host.selectBoot(decision.ref);
            if (!result.ok)
                this.log(`[PluginAppearance] boot-link select failed: ${result.code}`);
            this.settle(request, result.ok ? 'selected' : 'failed');
        }
        catch (error) {
            this.log(`[PluginAppearance] boot-link failed: ${String(error)}`);
            this.settle(request, 'failed');
        }
        finally {
            this.running = false;
            // A newer link that arrived while this one was running.
            if (this.pending && this.pending !== request)
                this.schedule(0);
        }
    }
}

/** The one queue of this app: the deep link writes, the page-slot setup connects. */
export let pluginBootLinks = new PluginBootLinkQueue();
