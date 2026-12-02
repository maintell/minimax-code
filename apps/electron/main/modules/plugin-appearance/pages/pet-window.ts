import { parsePluginSelector } from "@mavis/shared/plugin-id";
import { sameRef } from "../ids";
import { observeDisposableRendererExit } from "../../../lifecycle/renderer-incident-controller";
import { PAGE_CHANNELS, PageBridgeError } from "./contract";
import { pageWebPreferences, hardenPageContents, createFirstFrameWatch } from "./page-contents";
import { defaultPetBounds, clampPetBounds, clampPetSize } from "./pet-geometry";
/** A user gesture on the pet counts for this long (Chromium's transient activation window). */
export let PET_USER_ACTIVATION_MS = 5000;
const PERSIST_DELAY_MS = 300;
const MAX_SESSIONS = 200;
const MAX_MENU_ITEMS = 30;
const MAX_DRAFT_LENGTH = 10000;
const SESSION_STATUSES = [
    'awaiting',
    'running',
    'completed',
    'error',
    'idle',
];
/** Spec 5.1: transparent, frameless, on top, not in the taskbar; sandboxed page preferences. */
export function petBrowserWindowOptions(bounds, preloadPath) {
    return {
        ...bounds,
        show: false,
        transparent: true,
        frame: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        hasShadow: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        backgroundColor: '#00000000',
        title: 'MCode Pet',
        webPreferences: pageWebPreferences('pet', preloadPath),
    };
}
/** Keeps only `sessionId`, `title` and `status` of well-formed summaries (spec 5.3). */
export function sanitizePetSessions(raw) {
    if (!Array.isArray(raw))
        return [];
    const sessions = [];
    for (const item of raw.slice(0, MAX_SESSIONS)) {
        if (!item || typeof item !== 'object')
            continue;
        const { sessionId, title, status } = item;
        if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256)
            continue;
        if (typeof title !== 'string')
            continue;
        if (!SESSION_STATUSES.includes(status))
            continue;
        sessions.push({ sessionId, title: title.slice(0, 500), status: status });
    }
    return sessions;
}
function parseMenuItems(raw) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MENU_ITEMS)
        return null;
    const items = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object')
            return null;
        const { id, label, enabled } = item;
        if (typeof id !== 'string' || id.length === 0 || id.length > 64)
            return null;
        if (typeof label !== 'string' || label.length === 0 || label.length > 100)
            return null;
        if (enabled !== undefined && typeof enabled !== 'boolean')
            return null;
        items.push(enabled === undefined ? { id, label } : { id, label, enabled });
    }
    return items;
}
function finiteNumbers(...values) {
    return values.every((value) => typeof value === 'number' && Number.isFinite(value));
}
/**
 * The manifest name inside an appearance key (`<name>@<marketplace>`); the main window finds the
 * plugin by that name. A MiniMax manifest name is lowercase and has no `@`, so the name part of
 * the key is the manifest name itself.
 */
function pluginNameOf(pluginKey) {
    return parsePluginSelector(pluginKey).name;
}
/**
 * The single pet window (spec 5): follows the `pet` selection, survives plugin updates until it
 * is reopened, and falls back to "no pet" on crash, blank page or a damaged cache.
 */
export class PetWindowController {
    constructor(deps) {
        this.deps = deps;
        this.active = null;
        this.opening = 0;
        this.sessions = [];
        this.wanted = false;
        /** A page that failed; not reopened until the selection or its content changes. */
        this.failed = null;
    }
    get window() {
        return this.active?.window ?? null;
    }
    /** A pet page is selected and enabled: session summaries have a reader. */
    get sessionsWanted() {
        return this.wanted;
    }
    /** Follows the effective pet page (selection, enable state, content). */
    sync(page) {
        this.setSessionsWanted(page !== null);
        if (!page) {
            this.failed = null;
            this.opening += 1;
            if (this.active)
                this.close('deselected');
            return;
        }
        if (this.active) {
            // Same plugin page: an update or a settings change applies on the next open (spec 3.2).
            if (sameRef(this.active.page.ref, page.ref))
                return;
            this.close('replaced');
        }
        if (this.failed &&
            sameRef(this.failed.ref, page.ref) &&
            this.failed.contentDigest === page.contentDigest) {
            return;
        }
        this.failed = null;
        void this.open();
    }
    setSessionsWanted(wanted) {
        if (this.wanted === wanted)
            return;
        this.wanted = wanted;
        // Nothing is kept from the main window while no pet reads it.
        if (!wanted)
            this.sessions = [];
        this.deps.main.setSessionsWanted(wanted);
    }
    reportSessions(raw) {
        if (!this.wanted)
            return;
        this.sessions = sanitizePetSessions(raw);
        this.sendEvent('sessions', this.sessions);
    }
    /** "Reset pet position": back to the primary display's default position (spec 5.2). */
    resetPosition() {
        const active = this.active;
        if (!active || active.window.isDestroyed())
            return;
        // A move made just before the reset still has its position waiting to be saved; saved after
        // the reset, it would bring the old position back the next time the pet opens.
        if (active.persistTimer !== null) {
            this.deps.clearTimeout(active.persistTimer);
            active.persistTimer = null;
        }
        const current = active.window.getBounds();
        const bounds = defaultPetBounds(this.deps.screen.getPrimaryDisplay(), current.width);
        active.window.setBounds(bounds);
    }
    sendEvent(name, payload) {
        const contents = this.active?.window.webContents;
        if (!contents || contents.isDestroyed())
            return;
        try {
            contents.send(PAGE_CHANNELS.event, name, payload);
        }
        catch {
            // Closing; cleanup follows.
        }
    }
    close(reason) {
        const active = this.active;
        if (!active)
            return;
        this.active = null;
        this.flushBounds(active);
        for (const dispose of active.cleanup.splice(0)) {
            try {
                dispose();
            }
            catch {
                // Keep closing.
            }
        }
        this.deps.setScope(null);
        try {
            if (!active.window.isDestroyed())
                active.window.close();
        }
        catch {
            // Already closed.
        }
        this.deps.log(`[PluginPet] closed reason=${reason} plugin=${active.page.pluginKey}`);
    }
    dispose() {
        this.opening += 1;
        this.close('quit');
    }
    async open() {
        const token = ++this.opening;
        const launch = await this.deps.service.getPageSlot('pet').catch(() => null);
        if (token !== this.opening || this.active)
            return;
        if (!launch) {
            this.deps.log('[PluginPet] fallback reason=cache');
            return;
        }
        const displays = this.deps.screen.getAllDisplays();
        const primary = this.deps.screen.getPrimaryDisplay();
        const stored = this.deps.service.getPetBounds();
        const bounds = clampPetBounds(stored ?? defaultPetBounds(primary), displays, primary);
        const window = this.deps.createWindow(bounds);
        const contents = window.webContents;
        const active = {
            window,
            page: launch,
            cleanup: [],
            lastInputAt: -Infinity,
            menuSelectedAt: -Infinity,
            persistTimer: null,
        };
        this.active = active;
        this.deps.setScope(launch.unit);
        hardenPageContents(contents);
        const fail = (reason) => {
            if (this.active !== active)
                return;
            this.deps.log(`[PluginPet] fallback reason=${reason} plugin=${launch.pluginKey}`);
            this.failed = launch;
            this.close('fallback');
        };
        const watch = createFirstFrameWatch({
            capture: () => this.deps.capture(contents),
            onPainted: () => this.deps.log('[PluginPet] first-frame'),
            onMissing: () => fail('no-first-frame'),
            timeoutMs: this.deps.firstFrameTimeoutMs,
            setTimeout: this.deps.setTimeout,
            clearTimeout: this.deps.clearTimeout,
            now: this.deps.now,
        });
        active.cleanup.push(() => watch.dispose());
        contents.on('dom-ready', (() => watch.start()));
        // A dead page renderer only closes the pet (fallback); it is never reloaded.
        active.cleanup.push(observeDisposableRendererExit(contents, () => fail('crash')));
        contents.on('did-fail-load', ((_event, errorCode, _description, _url, isMainFrame) => {
            if (isMainFrame && errorCode !== -3)
                fail('load-failed');
        }));
        contents.on('input-event', ((_event, input) => {
            if (input.type === 'mouseDown' ||
                input.type === 'mouseUp' ||
                input.type === 'keyDown' ||
                input.type === 'rawKeyDown' ||
                input.type === 'char') {
                active.lastInputAt = this.deps.now();
            }
        }));
        // Quitting the app closes every window, the pet included; save a pending drag before the
        // window is destroyed.
        window.on('close', () => {
            if (this.active === active)
                this.flushBounds(active);
        });
        window.on('closed', () => {
            if (this.active === active)
                this.close('window-closed');
        });
        active.cleanup.push(this.deps.router.register(contents.id, {
            slot: 'pet',
            pluginKey: launch.pluginKey,
            init: () => ({ slot: 'pet', appearance: this.deps.appearance(), sessions: this.sessions }),
            call: (method, args, context) => this.handleCall(active, method, args, context),
        }));
        window.showInactive();
        this.deps.log(`[PluginPet] shown plugin=${launch.pluginKey} url=${launch.url}`);
        contents.loadURL(launch.url).catch(() => fail('load-failed'));
    }
    requireUserAction(active, context) {
        const now = this.deps.now();
        const fromInput = context.userActivated && now - active.lastInputAt <= PET_USER_ACTIVATION_MS;
        const fromMenu = now - active.menuSelectedAt <= PET_USER_ACTIVATION_MS;
        if (!fromInput && !fromMenu)
            throw new PageBridgeError('not_user_activated');
    }
    moveWindow(active, next) {
        const bounds = clampPetBounds(next, this.deps.screen.getAllDisplays(), this.deps.screen.getPrimaryDisplay());
        active.window.setBounds(bounds);
        this.scheduleBoundsPersist(active, bounds);
        return { ...bounds };
    }
    async handleCall(active, method, args, context) {
        if (this.active !== active || active.window.isDestroyed()) {
            throw new PageBridgeError('unavailable');
        }
        const pluginKey = active.page.pluginKey;
        switch (method) {
            case 'getSettings':
                return this.deps.service.getPluginSettings(pluginKey);
            case 'getAppearance':
                return this.deps.appearance();
            case 'getSessions':
                return this.sessions.map((session) => ({ ...session }));
            case 'setClickThrough': {
                const [enabled] = args;
                if (typeof enabled !== 'boolean')
                    throw new PageBridgeError('invalid_argument');
                if (enabled)
                    active.window.setIgnoreMouseEvents(true, { forward: true });
                else
                    active.window.setIgnoreMouseEvents(false);
                return undefined;
            }
            case 'moveTo': {
                const [x, y] = args;
                if (!finiteNumbers(x, y))
                    throw new PageBridgeError('invalid_argument');
                const current = active.window.getBounds();
                return this.moveWindow(active, {
                    x: x,
                    y: y,
                    width: current.width,
                    height: current.height,
                });
            }
            case 'resize': {
                const [width, height] = args;
                if (!finiteNumbers(width, height))
                    throw new PageBridgeError('invalid_argument');
                const current = active.window.getBounds();
                return this.moveWindow(active, {
                    x: current.x,
                    y: current.y,
                    ...clampPetSize(width, height),
                });
            }
            case 'showMenu': {
                const items = parseMenuItems(args[0]);
                if (!items)
                    throw new PageBridgeError('invalid_argument');
                const selected = await this.deps.popupMenu(active.window, items);
                if (selected === null || !items.some((item) => item.id === selected))
                    return null;
                // Choosing a menu item is a user gesture for the action the page takes next.
                active.menuSelectedAt = this.deps.now();
                return selected;
            }
            case 'openMainWindow':
                this.requireUserAction(active, context);
                if (!this.deps.main.focus())
                    throw new PageBridgeError('unavailable');
                return undefined;
            case 'openSession': {
                this.requireUserAction(active, context);
                const [sessionId] = args;
                if (typeof sessionId !== 'string' ||
                    !this.sessions.some((session) => session.sessionId === sessionId)) {
                    throw new PageBridgeError('invalid_argument');
                }
                if (!this.deps.main.openSession(sessionId))
                    throw new PageBridgeError('unavailable');
                return undefined;
            }
            case 'openSettings':
                this.requireUserAction(active, context);
                if (!this.deps.main.openPluginSettings({ pluginKey, pluginName: pluginNameOf(pluginKey) })) {
                    throw new PageBridgeError('unavailable');
                }
                return undefined;
            case 'fillDraft': {
                this.requireUserAction(active, context);
                const [text] = args;
                if (typeof text !== 'string' || text.length === 0 || text.length > MAX_DRAFT_LENGTH) {
                    throw new PageBridgeError('invalid_argument');
                }
                if (!this.deps.main.fillDraft({ pluginKey, pluginName: pluginNameOf(pluginKey), text })) {
                    throw new PageBridgeError('unavailable');
                }
                return undefined;
            }
            default:
                throw new PageBridgeError('unknown_method');
        }
    }
    scheduleBoundsPersist(active, bounds) {
        if (active.persistTimer !== null)
            this.deps.clearTimeout(active.persistTimer);
        active.persistTimer = this.deps.setTimeout(() => {
            active.persistTimer = null;
            this.deps.service.setPetBounds({ ...bounds });
        }, PERSIST_DELAY_MS);
    }
    flushBounds(active) {
        if (active.persistTimer === null)
            return;
        this.deps.clearTimeout(active.persistTimer);
        active.persistTimer = null;
        if (!active.window.isDestroyed())
            this.deps.service.setPetBounds(active.window.getBounds());
    }
}

