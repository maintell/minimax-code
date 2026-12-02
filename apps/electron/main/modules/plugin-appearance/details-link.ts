export class PluginDetailsLinkQueue {
    constructor(log = () => undefined) {
        this.pending = null;
        this.host = null;
        this.disposeHost = null;
        this.log = log;
    }
    setLogger(log) {
        this.log = log;
    }
    get pendingName() {
        return this.pending;
    }
    /** The latest link wins; it is delivered at once when the main interface is up. */
    request(pluginName) {
        this.pending = pluginName;
        this.log('[PluginAppearance] details-link queued');
        this.flush();
    }
    connect(host) {
        this.disposeHost?.();
        this.host = host;
        this.disposeHost = host.onMainInterfaceShown(() => this.flush());
        this.flush();
        return () => {
            if (this.host !== host)
                return;
            this.disposeHost?.();
            this.disposeHost = null;
            this.host = null;
        };
    }
    flush() {
        const name = this.pending;
        const host = this.host;
        if (!name || !host || !host.isMainInterfaceShown())
            return;
        // The renderer resolves the plugin by name; an unknown name only leaves the window in front
        // (spec 8.2: no error), unlike the pet, whose own plugin always exists.
        if (!host.main.openPluginSettings({ pluginKey: '', pluginName: name, onlyIfInstalled: true }))
            return;
        this.pending = null;
        this.log('[PluginAppearance] details-link delivered');
    }
}

/** The one queue of this app: the deep link writes, the page-slot setup connects. */
export let pluginDetailsLinks = new PluginDetailsLinkQueue();
