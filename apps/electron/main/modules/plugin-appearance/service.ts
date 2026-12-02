import * as fs from "node:fs";
import * as path from "node:path";
import { PLUGIN_APPEARANCE_DECLARATION_PATH } from "@mavis/shared/plugin-appearance";
import { readPluginAppearanceIndexSync, verifyUnitSync, isUnitFileIntactSync, collectPluginAppearanceGarbage, createEmptyPluginAppearanceIndex, indexUnitRefs, removeUnit, normalizePackageRelativePath, materializeDirectoryUnit, verifyUnit, pluginAppearanceUrl, materializeFileUnit, writePluginAppearanceIndex, unitDirectory } from "./cache";
import { clampWallpaperAdjustment, DEFAULT_WALLPAPER_ADJUSTMENTS, hasPluginAppearanceSelections, normalizePluginAppearanceConfig, PLUGIN_APPEARANCE_SELECTION_KINDS, normalizePluginAppearanceRef, WALLPAPER_ADJUSTMENT_KEYS } from "./config";
import { pluginKeyHash, contentDigestKey, fontUnitName, sameRef, pluginThemeValue, pluginFontValue, isPluginAppearanceValue, isSafeItemId, wallpaperUnitName, pageUnitName } from "./ids";
import { resolvePluginSettingValues, validatePluginSettingsPatch } from "./settings";
/** Bundled default theme pack id (`DEFAULT_THEME_PACK_ID` in `@mavis/shared/desktop-appearance`). */
const DEFAULT_THEME_PACK_ID = 'mcode-default';
const DEFAULT_POLL_INTERVAL_MS = 3000;
const PAGE_SLOTS = ['boot', 'pet'];
function clone(value) {
    return JSON.parse(JSON.stringify(value));
}
function sameJson(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}
/**
 * Whether two lists describe the same plugins in the same state. The revision alone does not
 * tell: the runtime leaves a plugin out while its files cannot be read and lists it again under
 * the same revision, and skipping that second list would leave the plugin's selections off.
 */
function sameListing(left, right) {
    if (left.revision !== right.revision || left.entries.length !== right.entries.length)
        return false;
    if (!sameJson(left.installedPluginKeys ?? [], right.installedPluginKeys ?? []))
        return false;
    return left.entries.every((entry, index) => {
        const other = right.entries[index];
        return (other !== undefined &&
            other.pluginKey === entry.pluginKey &&
            other.contentDigest === entry.contentDigest &&
            other.enabled === entry.enabled);
    });
}
/**
 * Spec 7.5 "the latest one wins": several plugins enabled in the same list update have no enable
 * order, so the package directory's modification time decides, and a tie keeps the later entry.
 */
function newestPluginEntry(entries) {
    let chosen = entries[entries.length - 1];
    let chosenTime = -1;
    for (const entry of entries) {
        const time = packageModifiedTime(entry.rootPath);
        if (time >= chosenTime) {
            chosen = entry;
            chosenTime = time;
        }
    }
    return chosen;
}
function packageModifiedTime(rootPath) {
    try {
        return fs.statSync(rootPath).mtimeMs;
    }
    catch {
        return -1;
    }
}
function displayName(entry) {
    return entry.displayName?.trim() || entry.pluginName;
}
/** One `@font-face` format per accepted font extension; a new extension fails to compile here. */
const FONT_FORMATS = {
    '.woff2': 'woff2',
    '.ttf': 'truetype',
    '.otf': 'opentype',
};
function fontFormat(filePath) {
    const extension = path.extname(filePath).toLowerCase();
    return extension in FONT_FORMATS ? FONT_FORMATS[extension] : null;
}
function unitKey(unit) {
    return [unit.keyHash, unit.digestKey, unit.unit].join('/');
}
function fontUnitRef(entry, fontId) {
    return {
        keyHash: pluginKeyHash(entry.pluginKey),
        digestKey: contentDigestKey(entry.contentDigest),
        unit: fontUnitName(fontId),
    };
}
function wallpaperKind(wallpaper) {
    return 'image' in wallpaper ? 'image' : 'video';
}
/**
 * Effective adjustments of one plugin (spec 2.12): what the user changed, else the declared
 * defaults of the plugin's wallpaper in use (or of its first wallpaper), else the defaults of
 * the user's own wallpaper.
 */
function wallpaperAdjustmentsOf(entry, config) {
    const wallpapers = entry.contribution.wallpapers;
    const selected = config.selections.wallpaper;
    const declared = (selected?.pluginKey === entry.pluginKey
        ? wallpapers.find((wallpaper) => wallpaper.id === selected.itemId)
        : undefined) ?? wallpapers[0];
    const stored = config.wallpaperAdjustments[entry.pluginKey] ?? {};
    const value = (key) => clampWallpaperAdjustment(key, stored[key]) ??
        clampWallpaperAdjustment(key, declared?.defaults?.[key]) ??
        DEFAULT_WALLPAPER_ADJUSTMENTS[key];
    return {
        blur: value('blur'),
        dim: value('dim'),
        readingSurfaceOpacity: value('readingSurfaceOpacity'),
    };
}
function themeModes(theme) {
    return ['light', 'dark'].filter((mode) => theme.modes[mode] !== undefined);
}
function failure(code, message) {
    return message === undefined ? { ok: false, code } : { ok: false, code, message };
}
export class PluginAppearanceService {
    constructor(deps) {
        this.deps = deps;
        this.config = null;
        this.index = null;
        this.cacheRoot = null;
        this.pluginList = null;
        this.queue = Promise.resolve();
        this.quietRefreshInFlight = null;
        /**
         * Wallpaper units found damaged at cold start (`<keyHash>/<digestKey>/<unit>` -> what was
         * damaged). Spec 2.16: they count as not chosen instead of being copied again behind the
         * user's back; choosing the wallpaper again, or new plugin content, repairs them.
         */
        this.damagedWallpaperUnits = new Map();
        /**
         * Font units copied only so the font menus can draw unselected plugin fonts in their own glyphs
         * (spec 2.5c), by `<keyHash>/<digestKey>/<unit>`. Kept by cache cleanup; removed when the plugin
         * list no longer needs them (plugin disabled, removed or updated).
         */
        this.previewUnits = new Map();
        /** Font previews built for one plugin list; a new list builds them again on request. */
        this.fontPreviews = null;
        this.timer = null;
        this.unsubscribeListChanged = null;
        this.lifecycle = {
            mainRendererFirstRendered: false,
            authFailed: false,
        };
        this.pageSlotListeners = new Set();
        this.petResetListeners = new Set();
        this.lifecycleListeners = new Set();
        this.lastReducedMotion = null;
    }
    // ─── Lifecycle ────────────────────────────────────────────────────────────
    /** Starts list tracking: one refresh once the runtime is ready, then push or revision polling. */
    start() {
        if (this.timer !== null)
            return;
        const setIntervalFn = this.deps.setInterval ?? ((callback, ms) => setInterval(callback, ms));
        this.timer = setIntervalFn(() => {
            void this.tick();
        }, this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
        this.timer?.unref?.();
        if (this.deps.subscribeListChanged && !this.unsubscribeListChanged) {
            this.unsubscribeListChanged = this.deps.subscribeListChanged(() => {
                void this.quietRefresh(false);
            });
        }
    }
    dispose() {
        if (this.timer !== null) {
            (this.deps.clearInterval ?? ((handle) => clearInterval(handle)))(this.timer);
            this.timer = null;
        }
        this.unsubscribeListChanged?.();
        this.unsubscribeListChanged = null;
    }
    /** Resolves once queued cache and index work has settled (tests, shutdown). */
    async whenIdle() {
        await this.queue;
    }
    async tick() {
        if (!this.deps.isRuntimeReady())
            return;
        if (!this.pluginList) {
            await this.quietRefresh(false);
            return;
        }
        if (this.unsubscribeListChanged)
            return;
        if (!hasPluginAppearanceSelections(this.loadConfig()))
            return;
        await this.quietRefresh(true);
    }
    quietRefresh(skipUnchanged) {
        if (this.quietRefreshInFlight)
            return this.quietRefreshInFlight;
        const run = (async () => {
            try {
                const list = await this.deps.requestList();
                if (skipUnchanged && this.pluginList && sameListing(this.pluginList, list))
                    return;
                await this.enqueue(() => this.applyList(list));
            }
            catch (error) {
                this.deps.logger.warn(`[PluginAppearance] list refresh failed: ${String(error)}`);
            }
        })();
        this.quietRefreshInFlight = run.finally(() => {
            this.quietRefreshInFlight = null;
        });
        return this.quietRefreshInFlight;
    }
    enqueue(work) {
        const run = this.queue.then(work);
        this.queue = run.catch(() => undefined);
        return run;
    }
    // ─── State ────────────────────────────────────────────────────────────────
    loadConfig() {
        if (!this.config)
            this.config = normalizePluginAppearanceConfig(this.deps.readConfig());
        return this.config;
    }
    saveConfig(next) {
        this.config = next;
        this.deps.writeConfig(clone(next));
    }
    getCacheRoot() {
        if (!this.cacheRoot)
            this.cacheRoot = this.deps.getCacheRoot();
        return this.cacheRoot;
    }
    /**
     * Cold-start view of the cache: index.json plus a synchronous integrity check of the theme and
     * font units. Never waits for the runtime (spec 2.8). Damaged entries resolve to the default.
     */
    ensureIndex() {
        if (this.index)
            return this.index;
        let index;
        try {
            const root = this.getCacheRoot();
            index = readPluginAppearanceIndexSync(root);
            const intact = (units) => units.every((unit) => verifyUnitSync(root, unit));
            if (index.theme && !intact(index.theme.units))
                delete index.theme;
            if (index.uiFont && !intact(index.uiFont.units))
                delete index.uiFont;
            if (index.codeFont && !intact(index.codeFont.units))
                delete index.codeFont;
            // A damaged image or poster drops the wallpaper (spec 2.16); a damaged video alone leaves
            // the poster in place (spec 2.14).
            if (index.wallpaper &&
                !isUnitFileIntactSync(root, index.wallpaper.unit, index.wallpaper.still)) {
                this.damagedWallpaperUnits.set(unitKey(index.wallpaper.unit), 'still');
                delete index.wallpaper;
            }
            else if (index.wallpaper?.video &&
                !isUnitFileIntactSync(root, index.wallpaper.unit, index.wallpaper.video)) {
                this.damagedWallpaperUnits.set(unitKey(index.wallpaper.unit), 'video');
                delete index.wallpaper.video;
                delete index.wallpaper.wallpaper.videoUrl;
            }
            const loaded = clone(index);
            // Runs as its own queued job against the index effective at that moment, so units written
            // by an earlier job are kept once that job has published them.
            void this.enqueue(() => collectPluginAppearanceGarbage(root, this.index ?? loaded, [...this.previewUnits.values()])).catch((error) => this.deps.logger.warn(`[PluginAppearance] cache cleanup failed: ${String(error)}`));
        }
        catch (error) {
            this.deps.logger.warn(`[PluginAppearance] cache unavailable: ${String(error)}`);
            index = createEmptyPluginAppearanceIndex();
        }
        this.index = index;
        return index;
    }
    // ─── Appearance snapshot ──────────────────────────────────────────────────
    /** The snapshot's `plugin` section; only items matching the stored appearance are included. */
    getSnapshotSection(state) {
        const index = this.ensureIndex();
        const theme = index.theme?.theme.id === state.themePackId ? index.theme.theme : undefined;
        const uiFont = index.uiFont?.font.value === state.preferences.uiFontFamily ? index.uiFont.font : undefined;
        const codeFont = index.codeFont?.font.value === state.preferences.codeFontFamily
            ? index.codeFont.font
            : undefined;
        const wallpaper = sameRef(index.wallpaper?.ref, this.loadConfig().selections.wallpaper)
            ? index.wallpaper?.wallpaper
            : undefined;
        if (!theme &&
            !uiFont &&
            !codeFont &&
            !wallpaper &&
            index.themes.length === 0 &&
            index.fonts.length === 0) {
            return undefined;
        }
        return clone({
            ...(theme ? { theme } : {}),
            ...(uiFont ? { uiFont } : {}),
            ...(codeFont ? { codeFont } : {}),
            ...(wallpaper
                ? { wallpaper: { ...wallpaper, reducedMotion: this.snapshotReducedMotion() } }
                : {}),
            themes: index.themes,
            fonts: index.fonts,
        });
    }
    readReducedMotion() {
        try {
            return this.deps.readReducedMotion?.() === true;
        }
        catch {
            return false;
        }
    }
    snapshotReducedMotion() {
        this.lastReducedMotion = this.readReducedMotion();
        return this.lastReducedMotion;
    }
    /**
     * The system reduced motion setting may have changed: rebroadcast the appearance only when a
     * plugin wallpaper is shown and the value differs, so nothing happens without one.
     */
    notifyReducedMotionChanged() {
        if (!this.config?.selections.wallpaper || !this.index?.wallpaper)
            return;
        const value = this.readReducedMotion();
        if (value === this.lastReducedMotion)
            return;
        this.lastReducedMotion = value;
        try {
            this.deps.broadcastAppearance();
        }
        catch (error) {
            this.deps.logger.warn(`[PluginAppearance] broadcast failed: ${String(error)}`);
        }
    }
    /**
     * Called synchronously by the desktop config writer after an appearance commit. A plugin value
     * points the matching selection at that item; any other value clears it (choosing a bundled
     * theme or font in Settings → Appearance replaces the plugin selection).
     */
    reconcileAppearance(previous, next) {
        const config = this.loadConfig();
        const selections = { ...config.selections };
        let changed = false;
        const fields = [
            ['theme', previous.themePackId, next.themePackId, 'theme'],
            ['uiFont', previous.preferences.uiFontFamily, next.preferences.uiFontFamily, 'font'],
            ['codeFont', previous.preferences.codeFontFamily, next.preferences.codeFontFamily, 'font'],
        ];
        for (const [kind, before, after, type] of fields) {
            if (before === after)
                continue;
            const current = selections[kind];
            const valueOf = type === 'theme' ? pluginThemeValue : pluginFontValue;
            if (current && isPluginAppearanceValue(after) && valueOf(current) === after)
                continue;
            const ref = isPluginAppearanceValue(after) ? this.findRefByValue(type, after) : null;
            if (ref)
                selections[kind] = ref;
            else if (current)
                delete selections[kind];
            else
                continue;
            changed = true;
        }
        // Uploading (or switching to) the user's own wallpaper replaces a plugin wallpaper; removing
        // the user's wallpaper leaves the plugin wallpaper in place (spec 2.10, 2.13).
        const nextAsset = next.wallpaperProfile?.assetId;
        if (selections.wallpaper &&
            nextAsset !== undefined &&
            nextAsset !== previous.wallpaperProfile?.assetId) {
            delete selections.wallpaper;
            changed = true;
        }
        if (!changed)
            return;
        this.saveConfig({ ...config, selections });
        void this.enqueue(() => this.resolveAndPublish()).catch((error) => this.deps.logger.warn(`[PluginAppearance] resolve failed: ${String(error)}`));
    }
    findRefByValue(type, value) {
        if (this.pluginList) {
            for (const entry of this.pluginList.entries) {
                const items = type === 'theme' ? entry.contribution.themes : entry.contribution.fonts;
                for (const item of items) {
                    const ref = { pluginKey: entry.pluginKey, itemId: item.id };
                    const candidate = type === 'theme' ? pluginThemeValue(ref) : pluginFontValue(ref);
                    if (candidate === value)
                        return ref;
                }
            }
            return null;
        }
        const index = this.ensureIndex();
        const option = type === 'theme'
            ? index.themes.find((item) => item.id === value)
            : index.fonts.find((item) => item.value === value);
        return option ? { pluginKey: option.pluginKey, itemId: option.itemId } : null;
    }
    // ─── Resolution ───────────────────────────────────────────────────────────
    async applyList(list) {
        const previous = this.pluginList;
        this.pluginList = list;
        this.reconcileBootDeclined(list);
        this.autoSelectBootPage(previous, list);
        this.reconcileStoredSettings(list);
        await this.publish(await this.buildIndex(list, this.loadConfig()));
        await this.pruneFontPreviews(list);
    }
    /**
     * Every font of the enabled plugins, ready to draw its own name in the font menus (spec 2.5c).
     * Bundled files are copied into the cache when the menus first ask for the current list, never
     * at startup; renderers register them for the option labels only.
     */
    async listFontPreviews() {
        // Cold-start cleanup is queued first, so it never removes the units copied below.
        this.ensureIndex();
        if (this.deps.isRuntimeReady())
            await this.quietRefresh(this.pluginList !== null);
        if (!(await this.ensureList()))
            return [];
        return this.enqueue(async () => {
            const list = this.pluginList;
            if (!list)
                return [];
            if (this.fontPreviews?.list !== list) {
                this.fontPreviews = { list, previews: await this.buildFontPreviews(list) };
            }
            return clone(this.fontPreviews.previews);
        });
    }
    async buildFontPreviews(list) {
        const root = this.getCacheRoot();
        const previews = [];
        for (const entry of list.entries) {
            if (!entry.enabled)
                continue;
            for (const declaration of entry.contribution.fonts) {
                if (!isSafeItemId(declaration.id))
                    continue;
                const value = pluginFontValue({ pluginKey: entry.pluginKey, itemId: declaration.id });
                let face;
                try {
                    const resolved = await this.materializeFontFace(root, entry, declaration);
                    for (const unit of resolved.units)
                        this.previewUnits.set(unitKey(unit), unit);
                    face = resolved.face;
                }
                catch (error) {
                    this.deps.logger.warn(`[PluginAppearance] font preview ${declaration.id} of ${entry.pluginKey} shows by name: ${String(error)}`);
                    face = {
                        family: declaration.family,
                        fallback: [...(declaration.fallback ?? [])],
                        files: [],
                    };
                }
                previews.push({ value, ...face });
            }
        }
        return previews;
    }
    /** Removes preview units that `list` no longer needs and the effective index does not use. */
    async pruneFontPreviews(list) {
        if (this.previewUnits.size === 0)
            return;
        const wanted = new Set(indexUnitRefs(this.ensureIndex()).map(unitKey));
        for (const entry of list.entries) {
            if (!entry.enabled)
                continue;
            for (const declaration of entry.contribution.fonts) {
                if (isSafeItemId(declaration.id) && (declaration.files?.length ?? 0) > 0) {
                    wanted.add(unitKey(fontUnitRef(entry, declaration.id)));
                }
            }
        }
        const root = this.getCacheRoot();
        for (const [key, unit] of [...this.previewUnits]) {
            if (wanted.has(key))
                continue;
            this.previewUnits.delete(key);
            try {
                await removeUnit(root, unit);
            }
            catch (error) {
                this.deps.logger.warn(`[PluginAppearance] font preview cleanup failed: ${String(error)}`);
            }
        }
    }
    /**
     * Spec 6.4: settings of an uninstalled plugin are cleared; selections are kept (spec 7.2).
     *
     * A plugin missing from a list is NOT enough: the runtime leaves an entry out while its
     * appearance declaration or one of its files cannot be read (a half-written edit, a wallpaper
     * being replaced, a page directory with a special file), and clearing then would destroy the
     * user's settings for a plugin that is still installed. Settings are cleared only when the
     * recorded package root no longer holds the declaration, which is what an uninstall left
     * behind; an unreadable root counts as installed, so a transient failure never clears them.
     *
     * The recorded root alone is not enough either: an official package lives in a directory named
     * after its content, so an update replaces the root, and a new version whose appearance cannot
     * be read yet would look like an uninstall. A plugin the runtime names as installed
     * (`installedPluginKeys`) therefore always keeps its settings.
     */
    reconcileStoredSettings(list) {
        const entries = new Map(list.entries.map((entry) => [entry.pluginKey, entry]));
        const installed = new Set(list.installedPluginKeys ?? []);
        const config = this.loadConfig();
        const settings = { ...config.settings };
        const wallpaperAdjustments = { ...config.wallpaperAdjustments };
        const roots = { ...config.settingsPackageRoots };
        let removed = 0;
        for (const key of new Set([...Object.keys(settings), ...Object.keys(wallpaperAdjustments)])) {
            const entry = entries.get(key);
            if (entry) {
                roots[key] = entry.rootPath;
                continue;
            }
            if (installed.has(key))
                continue;
            const root = roots[key];
            if (root !== undefined && !this.packageHolds(root)) {
                delete settings[key];
                delete wallpaperAdjustments[key];
                delete roots[key];
                removed += 1;
            }
        }
        if (removed === 0 && sameJson(roots, config.settingsPackageRoots))
            return;
        this.saveConfig({ ...config, settings, wallpaperAdjustments, settingsPackageRoots: roots });
        if (removed > 0) {
            this.deps.logger.info(`[PluginAppearance] cleared settings of ${removed} plugin(s)`);
        }
    }
    /**
     * Spec 7.5: enabling a plugin that carries a boot page makes it the startup screen by itself,
     * so a plugin that only adds an opening animation needs no second step. Only a plugin that just
     * became enabled qualifies: a plain refresh never fills the slot, and a page the user switched
     * off stays off. A page picked here is replaced by the next plugin enabled with one (the latest
     * one wins); a page the user picked by hand is not.
     */
    autoSelectBootPage(previous, list) {
        // The first list of a run reports no change: those plugins were enabled before it arrived.
        if (!previous)
            return;
        const config = this.loadConfig();
        const wasInstalled = new Set(previous.installedPluginKeys ?? []);
        const wasEnabled = new Map(previous.entries.map((entry) => [entry.pluginKey, entry.enabled]));
        const declined = new Set(config.bootDeclinedPluginKeys);
        const justEnabled = list.entries.filter((entry) => {
            if (!entry.enabled || declined.has(entry.pluginKey))
                return false;
            if (!entry.contribution.pages.some((page) => page.slot === 'boot'))
                return false;
            const before = wasEnabled.get(entry.pluginKey);
            // Disabled before, or newly put into the plugin folder. An installed plugin missing from a
            // list it was in before is a read failure (`sameListing`), not a plugin just added.
            return before === false || (before === undefined && !wasInstalled.has(entry.pluginKey));
        });
        if (justEnabled.length === 0)
            return;
        const occupant = config.selections.boot;
        // A page the user picked belongs to the user; only a page picked here can be replaced.
        if (occupant && config.bootAutoSelectedPluginKey !== occupant.pluginKey)
            return;
        const candidates = justEnabled.filter((entry) => entry.pluginKey !== occupant?.pluginKey);
        if (candidates.length === 0)
            return;
        const chosen = newestPluginEntry(candidates);
        this.saveConfig({
            ...config,
            selections: { ...config.selections, boot: { pluginKey: chosen.pluginKey, itemId: 'boot' } },
            bootAutoSelectedPluginKey: chosen.pluginKey,
        });
        this.deps.logger.info(`[PluginAppearance] boot page of ${chosen.pluginKey} selected on enable`);
    }
    /**
     * Spec 7.5: a boot page the user switched off stays off. The record goes away with the plugin
     * (uninstalled, or no longer reported as installed), so installing it again starts over.
     */
    reconcileBootDeclined(list) {
        const config = this.loadConfig();
        if (config.bootDeclinedPluginKeys.length === 0)
            return;
        const installed = list.installedPluginKeys;
        // Without the installed set a missing entry cannot be told from an uninstall.
        if (!installed)
            return;
        const known = new Set([...installed, ...list.entries.map((entry) => entry.pluginKey)]);
        const kept = config.bootDeclinedPluginKeys.filter((key) => known.has(key));
        if (kept.length === config.bootDeclinedPluginKeys.length)
            return;
        this.saveConfig({ ...config, bootDeclinedPluginKeys: kept });
    }
    packageHolds(rootPath) {
        try {
            return this.deps.hasAppearanceDeclaration
                ? this.deps.hasAppearanceDeclaration(rootPath)
                : fs.existsSync(path.join(rootPath, ...PLUGIN_APPEARANCE_DECLARATION_PATH.split('/')));
        }
        catch {
            // Unknown means installed: never clear settings on a failed check.
            return true;
        }
    }
    async resolveAndPublish() {
        const config = this.loadConfig();
        const next = this.pluginList
            ? await this.buildIndex(this.pluginList, config)
            : this.filterIndexBySelections(this.ensureIndex(), config);
        await this.publish(next);
    }
    filterIndexBySelections(index, config) {
        const next = clone(index);
        if (next.theme && !sameRef(next.theme.ref, config.selections.theme))
            delete next.theme;
        if (next.uiFont && !sameRef(next.uiFont.ref, config.selections.uiFont))
            delete next.uiFont;
        if (next.codeFont && !sameRef(next.codeFont.ref, config.selections.codeFont)) {
            delete next.codeFont;
        }
        if (next.wallpaper && !sameRef(next.wallpaper.ref, config.selections.wallpaper)) {
            delete next.wallpaper;
        }
        for (const slot of PAGE_SLOTS) {
            if (next.pages[slot] && !sameRef(next.pages[slot]?.ref, config.selections[slot])) {
                delete next.pages[slot];
            }
        }
        return next;
    }
    /** Resolves the selections against the plugin list and materializes what they need. */
    async buildIndex(list, config) {
        // The cold-start cache check runs first, so units it found damaged stay unrepaired.
        this.ensureIndex();
        const root = this.getCacheRoot();
        const index = createEmptyPluginAppearanceIndex();
        index.revision = list.revision;
        const entries = new Map(list.entries.map((entry) => [entry.pluginKey, entry]));
        const enabledEntry = (ref) => {
            const entry = ref ? entries.get(ref.pluginKey) : undefined;
            return entry?.enabled ? entry : undefined;
        };
        const unitRef = (entry, unit) => ({
            keyHash: pluginKeyHash(entry.pluginKey),
            digestKey: contentDigestKey(entry.contentDigest),
            unit,
        });
        const warn = (what, entry, error) => this.deps.logger.warn(`[PluginAppearance] ${what} of ${entry.pluginKey} falls back to default: ${String(error)}`);
        for (const entry of list.entries) {
            if (!entry.enabled)
                continue;
            for (const theme of entry.contribution.themes) {
                if (!isSafeItemId(theme.id))
                    continue;
                const ref = { pluginKey: entry.pluginKey, itemId: theme.id };
                const option = {
                    id: pluginThemeValue(ref),
                    pluginKey: entry.pluginKey,
                    itemId: theme.id,
                    label: theme.label,
                    pluginDisplayName: displayName(entry),
                    modes: themeModes(theme),
                };
                if (theme.description !== undefined)
                    option.description = theme.description;
                if (theme.preview !== undefined)
                    option.preview = { ...theme.preview };
                index.themes.push(option);
            }
            for (const font of entry.contribution.fonts) {
                if (!isSafeItemId(font.id))
                    continue;
                const option = {
                    value: pluginFontValue({ pluginKey: entry.pluginKey, itemId: font.id }),
                    pluginKey: entry.pluginKey,
                    itemId: font.id,
                    label: font.label ?? font.family,
                    family: font.family,
                    pluginDisplayName: displayName(entry),
                };
                index.fonts.push(option);
            }
        }
        const faces = new Map();
        const resolveFace = async (entry, declaration) => {
            const key = `${entry.pluginKey}\u0000${declaration.id}`;
            const cached = faces.get(key);
            if (cached)
                return cached;
            const resolved = await this.materializeFontFace(root, entry, declaration);
            faces.set(key, resolved);
            return resolved;
        };
        // Theme.
        const themeRef = config.selections.theme;
        const themeEntry = enabledEntry(themeRef);
        const themeDeclaration = themeEntry?.contribution.themes.find((theme) => theme.id === themeRef?.itemId && isSafeItemId(theme.id));
        if (themeRef && themeEntry && themeDeclaration && themeModes(themeDeclaration).length > 0) {
            try {
                const units = [];
                const fonts = {};
                for (const role of ['ui', 'code']) {
                    const reference = themeDeclaration.fonts?.[role];
                    if (!reference)
                        continue;
                    if ('families' in reference) {
                        const [family, ...fallback] = reference.families;
                        if (family)
                            fonts[role] = { family, fallback, files: [] };
                        continue;
                    }
                    const declaration = themeEntry.contribution.fonts.find((font) => font.id === reference.font && isSafeItemId(font.id));
                    if (!declaration)
                        continue;
                    try {
                        const resolved = await resolveFace(themeEntry, declaration);
                        fonts[role] = resolved.face;
                        units.push(...resolved.units);
                    }
                    catch (error) {
                        warn(`theme font ${declaration.id}`, themeEntry, error);
                    }
                }
                const modes = themeModes(themeDeclaration);
                const theme = {
                    id: pluginThemeValue(themeRef),
                    pluginKey: themeEntry.pluginKey,
                    itemId: themeDeclaration.id,
                    label: themeDeclaration.label,
                    pluginDisplayName: displayName(themeEntry),
                    modes: clone(themeDeclaration.modes),
                };
                if (themeDeclaration.description !== undefined) {
                    theme.description = themeDeclaration.description;
                }
                if (themeDeclaration.preview !== undefined)
                    theme.preview = { ...themeDeclaration.preview };
                if (modes.length === 1)
                    theme.lockedMode = modes[0];
                if (themeDeclaration.recipe !== undefined)
                    theme.recipe = clone(themeDeclaration.recipe);
                if (fonts.ui || fonts.code)
                    theme.fonts = fonts;
                index.theme = { ref: { ...themeRef }, theme, units };
            }
            catch (error) {
                warn('theme', themeEntry, error);
            }
        }
        // UI and code fonts.
        for (const kind of ['uiFont', 'codeFont']) {
            const ref = config.selections[kind];
            const entry = enabledEntry(ref);
            const declaration = entry?.contribution.fonts.find((font) => font.id === ref?.itemId && isSafeItemId(font.id));
            if (!ref || !entry || !declaration)
                continue;
            try {
                const { face, units } = await resolveFace(entry, declaration);
                const font = {
                    ...clone(face),
                    value: pluginFontValue(ref),
                    pluginKey: entry.pluginKey,
                    itemId: declaration.id,
                    label: declaration.label ?? declaration.family,
                    pluginDisplayName: displayName(entry),
                };
                index[kind] = { ref: { ...ref }, font, units };
            }
            catch (error) {
                warn(kind, entry, error);
            }
        }
        // Wallpaper.
        const wallpaperRef = config.selections.wallpaper;
        const wallpaperEntry = enabledEntry(wallpaperRef);
        const wallpaperDeclaration = wallpaperEntry?.contribution.wallpapers.find((wallpaper) => wallpaper.id === wallpaperRef?.itemId && isSafeItemId(wallpaper.id));
        if (wallpaperRef && wallpaperEntry && wallpaperDeclaration) {
            try {
                index.wallpaper = await this.resolveWallpaper(root, wallpaperRef, wallpaperEntry, wallpaperDeclaration, unitRef(wallpaperEntry, wallpaperUnitName(wallpaperDeclaration.id)), config);
            }
            catch (error) {
                warn('wallpaper', wallpaperEntry, error);
            }
        }
        // Page slots.
        for (const slot of PAGE_SLOTS) {
            const ref = config.selections[slot];
            const entry = enabledEntry(ref);
            const page = entry?.contribution.pages.find((item) => item.slot === slot);
            if (!ref || ref.itemId !== slot || !entry || !page)
                continue;
            try {
                const entryPath = normalizePackageRelativePath(page.entry);
                const pageDirectory = entryPath ? path.posix.dirname(entryPath) : '.';
                if (!entryPath || pageDirectory === '.')
                    throw new Error('invalid page entry');
                const unit = unitRef(entry, pageUnitName(slot));
                await materializeDirectoryUnit(root, unit, entry.rootPath, pageDirectory);
                const entryInUnit = path.posix.relative(pageDirectory, entryPath);
                if (!(await verifyUnit(root, unit, [entryInUnit])))
                    throw new Error('page entry missing');
                const indexed = {
                    ref: { ...ref },
                    slot,
                    pluginKey: entry.pluginKey,
                    pluginDisplayName: displayName(entry),
                    contentDigest: entry.contentDigest,
                    unit,
                    entry: entryInUnit,
                    url: pluginAppearanceUrl(unit, entryInUnit),
                    settings: resolvePluginSettingValues(entry.contribution.settings, config.settings[entry.pluginKey]),
                };
                if (page.label !== undefined)
                    indexed.label = page.label;
                index.pages[slot] = indexed;
            }
            catch (error) {
                warn(`${slot} page`, entry, error);
            }
        }
        return index;
    }
    /**
     * Copies a font's bundled files into its cache unit (`font-<id>` of the plugin's current
     * content version) and returns the face to register. A font of family names only has no unit.
     */
    async materializeFontFace(root, entry, declaration) {
        const files = (declaration.files ?? []).map((file) => {
            const relative = normalizePackageRelativePath(file.path);
            const format = relative ? fontFormat(relative) : null;
            if (!relative || !format)
                throw new Error(`invalid font file: ${file.path}`);
            return { file, relative, format };
        });
        const unit = fontUnitRef(entry, declaration.id);
        if (files.length > 0) {
            await materializeFileUnit(root, unit, entry.rootPath, files.map((item) => item.relative));
        }
        return {
            face: {
                family: declaration.family,
                fallback: [...(declaration.fallback ?? [])],
                files: files.map(({ file, relative, format }) => ({
                    url: pluginAppearanceUrl(unit, relative),
                    format,
                    ...(file.weight !== undefined ? { weight: file.weight } : {}),
                    ...(file.style !== undefined ? { style: file.style } : {}),
                })),
            },
            units: files.length > 0 ? [unit] : [],
        };
    }
    /** Copies the wallpaper's files into the cache (spec 7.3: a new content version, new URLs). */
    async resolveWallpaper(root, ref, entry, declaration, unit, config) {
        const still = normalizePackageRelativePath('image' in declaration ? declaration.image : declaration.poster);
        let video = 'video' in declaration ? normalizePackageRelativePath(declaration.video) : null;
        if (!still || ('video' in declaration && !video))
            throw new Error('invalid wallpaper file');
        const damaged = this.damagedWallpaperUnits.get(unitKey(unit));
        if (damaged === 'still')
            throw new Error('cached wallpaper is damaged');
        if (damaged === 'video') {
            if (!isUnitFileIntactSync(root, unit, still))
                throw new Error('cached wallpaper is damaged');
            video = null;
        }
        else {
            await materializeFileUnit(root, unit, entry.rootPath, video ? [still, video] : [still]);
        }
        const wallpaper = {
            pluginKey: entry.pluginKey,
            itemId: declaration.id,
            label: declaration.label,
            pluginDisplayName: displayName(entry),
            kind: wallpaperKind(declaration),
            imageUrl: pluginAppearanceUrl(unit, still),
            ...(video ? { videoUrl: pluginAppearanceUrl(unit, video) } : {}),
            appearance: wallpaperAdjustmentsOf(entry, config),
        };
        return { ref: { ...ref }, wallpaper, unit, still, ...(video ? { video } : {}) };
    }
    /** Makes `next` the effective index: persists it, rebroadcasts appearance, notifies slots. */
    async publish(next) {
        const previous = this.ensureIndex();
        if (sameJson(previous, next))
            return;
        this.index = next;
        try {
            await writePluginAppearanceIndex(this.getCacheRoot(), next);
        }
        catch (error) {
            this.deps.logger.warn(`[PluginAppearance] index write failed: ${String(error)}`);
        }
        const appearanceOf = (index) => ({
            theme: index.theme?.theme,
            uiFont: index.uiFont?.font,
            codeFont: index.codeFont?.font,
            wallpaper: index.wallpaper?.wallpaper,
            themes: index.themes,
            fonts: index.fonts,
        });
        if (!sameJson(appearanceOf(previous), appearanceOf(next))) {
            try {
                this.deps.broadcastAppearance();
            }
            catch (error) {
                this.deps.logger.warn(`[PluginAppearance] broadcast failed: ${String(error)}`);
            }
        }
        for (const slot of PAGE_SLOTS) {
            const page = next.pages[slot];
            if (!sameJson(previous.pages[slot], page)) {
                this.emit(this.pageSlotListeners, slot, page ? clone(page) : null);
            }
        }
    }
    // ─── Renderer API ─────────────────────────────────────────────────────────
    /**
     * Asks the runtime for the current list whenever it is ready, so plugins installed, changed or
     * removed through the local plugin folder show up when the renderer looks, without polling
     * while nothing is selected. An unchanged list (`sameListing`) keeps the current one.
     */
    async list() {
        if (this.deps.isRuntimeReady())
            await this.quietRefresh(this.pluginList !== null);
        return this.buildView();
    }
    async refresh() {
        try {
            const list = await this.deps.requestList();
            await this.enqueue(() => this.applyList(list));
        }
        catch (error) {
            this.deps.logger.warn(`[PluginAppearance] refresh failed: ${String(error)}`);
        }
        return this.buildView();
    }
    async ensureList() {
        if (this.pluginList)
            return this.pluginList;
        try {
            await this.applyList(await this.deps.requestList());
        }
        catch (error) {
            this.deps.logger.warn(`[PluginAppearance] list unavailable: ${String(error)}`);
        }
        return this.pluginList;
    }
    select(kind, rawRef) {
        if (!PLUGIN_APPEARANCE_SELECTION_KINDS.includes(kind)) {
            return Promise.resolve(failure('invalid_argument', 'unknown selection kind'));
        }
        const selectionKind = kind;
        const ref = rawRef === null ? null : normalizePluginAppearanceRef(rawRef);
        if (rawRef !== null && !ref) {
            return Promise.resolve(failure('invalid_argument', 'invalid reference'));
        }
        return this.enqueue(async () => {
            if (ref) {
                const list = await this.ensureList();
                if (!list)
                    return failure('not_ready');
                const entry = list.entries.find((item) => item.pluginKey === ref.pluginKey);
                if (!entry)
                    return failure('unknown_plugin');
                if (!entry.enabled)
                    return failure('plugin_disabled');
                const exists = selectionKind === 'theme'
                    ? entry.contribution.themes.some((theme) => theme.id === ref.itemId)
                    : selectionKind === 'uiFont' || selectionKind === 'codeFont'
                        ? entry.contribution.fonts.some((font) => font.id === ref.itemId)
                        : selectionKind === 'wallpaper'
                            ? entry.contribution.wallpapers.some((wallpaper) => wallpaper.id === ref.itemId)
                            : ref.itemId === selectionKind &&
                                entry.contribution.pages.some((page) => page.slot === selectionKind);
                if (!exists || !isSafeItemId(ref.itemId))
                    return failure('unknown_item');
            }
            // Choosing a wallpaper again repairs a cache found damaged at start (spec 2.16).
            if (selectionKind === 'wallpaper')
                this.damagedWallpaperUnits.clear();
            const previous = clone(this.loadConfig());
            const next = clone(previous);
            if (ref) {
                next.selections[selectionKind] = ref;
                if (selectionKind === 'pet' && !next.petNoticeShown.includes(ref.pluginKey)) {
                    next.petNoticeShown.push(ref.pluginKey);
                }
            }
            else {
                delete next.selections[selectionKind];
            }
            if (selectionKind === 'boot')
                this.markBootChoice(next, previous, ref);
            this.saveConfig(next);
            const index = this.pluginList
                ? await this.buildIndex(this.pluginList, next)
                : this.filterIndexBySelections(this.ensureIndex(), next);
            if (ref && !this.indexHas(index, selectionKind)) {
                this.saveConfig(previous);
                return failure('materialize_failed');
            }
            await this.publish(index);
            const patch = this.appearancePatchFor(selectionKind, ref, previous.selections[selectionKind]);
            if (patch)
                this.deps.commitAppearance(patch);
            return { ok: true, view: this.buildView() };
        });
    }
    /**
     * Spec 7.5: the boot page switch is also how the user answers "not this one". A page picked by
     * hand is never replaced by a later auto-selection, and one switched off by hand is not picked
     * again when its plugin is enabled.
     */
    markBootChoice(next, previous, ref) {
        const declined = new Set(next.bootDeclinedPluginKeys);
        if (ref) {
            declined.delete(ref.pluginKey);
        }
        else {
            const turnedOff = previous.selections.boot;
            if (turnedOff)
                declined.add(turnedOff.pluginKey);
        }
        next.bootDeclinedPluginKeys = [...declined];
        delete next.bootAutoSelectedPluginKey;
    }
    indexHas(index, kind) {
        if (kind === 'theme')
            return !!index.theme;
        if (kind === 'uiFont')
            return !!index.uiFont;
        if (kind === 'codeFont')
            return !!index.codeFont;
        if (kind === 'wallpaper')
            return !!index.wallpaper;
        return !!index.pages[kind];
    }
    /** Mirrors theme and font selections into the desktop appearance (one shared setting). */
    appearancePatchFor(kind, ref, previousRef) {
        // The wallpaper selection never writes the user's own wallpaper (`wallpaperProfile`).
        if (kind === 'boot' || kind === 'pet' || kind === 'wallpaper')
            return null;
        const state = this.deps.getAppearanceState();
        if (kind === 'theme') {
            if (ref)
                return { themePackId: pluginThemeValue(ref), visualThemeSource: 'pack' };
            return previousRef && state.themePackId === pluginThemeValue(previousRef)
                ? { themePackId: DEFAULT_THEME_PACK_ID }
                : null;
        }
        const field = kind === 'uiFont' ? 'uiFontFamily' : 'codeFontFamily';
        if (ref)
            return { preferences: { [field]: pluginFontValue(ref) } };
        return previousRef && state.preferences[field] === pluginFontValue(previousRef)
            ? { preferences: { [field]: 'theme' } }
            : null;
    }
    setSettings(pluginKey, values) {
        if (typeof pluginKey !== 'string' || pluginKey.length === 0) {
            return Promise.resolve(failure('invalid_argument', 'invalid plugin key'));
        }
        return this.enqueue(async () => {
            const list = await this.ensureList();
            if (!list)
                return failure('not_ready');
            const entry = list.entries.find((item) => item.pluginKey === pluginKey);
            if (!entry)
                return failure('unknown_plugin');
            const result = validatePluginSettingsPatch(entry.contribution.settings, values);
            if (!result.ok)
                return failure('invalid_settings', result.message);
            const config = this.loadConfig();
            this.saveConfig({
                ...config,
                settings: {
                    ...config.settings,
                    [pluginKey]: { ...(config.settings[pluginKey] ?? {}), ...result.values },
                },
                settingsPackageRoots: { ...config.settingsPackageRoots, [pluginKey]: entry.rootPath },
            });
            await this.publish(await this.buildIndex(list, this.loadConfig()));
            return { ok: true, view: this.buildView() };
        });
    }
    setWallpaperAdjustments(pluginKey, values) {
        if (typeof pluginKey !== 'string' || pluginKey.length === 0) {
            return Promise.resolve(failure('invalid_argument', 'invalid plugin key'));
        }
        if (typeof values !== 'object' || values === null || Array.isArray(values)) {
            return Promise.resolve(failure('invalid_settings', 'adjustments must be an object'));
        }
        const patch = {};
        for (const [key, raw] of Object.entries(values)) {
            const known = WALLPAPER_ADJUSTMENT_KEYS.find((item) => item === key);
            const value = known ? clampWallpaperAdjustment(known, raw) : undefined;
            if (!known || value === undefined) {
                return Promise.resolve(failure('invalid_settings', `invalid adjustment: ${key}`));
            }
            patch[known] = value;
        }
        return this.enqueue(async () => {
            const list = await this.ensureList();
            if (!list)
                return failure('not_ready');
            const entry = list.entries.find((item) => item.pluginKey === pluginKey);
            if (!entry)
                return failure('unknown_plugin');
            if (entry.contribution.wallpapers.length === 0)
                return failure('unknown_item');
            const config = this.loadConfig();
            this.saveConfig({
                ...config,
                wallpaperAdjustments: {
                    ...config.wallpaperAdjustments,
                    [pluginKey]: { ...(config.wallpaperAdjustments[pluginKey] ?? {}), ...patch },
                },
                settingsPackageRoots: { ...config.settingsPackageRoots, [pluginKey]: entry.rootPath },
            });
            await this.publish(await this.buildIndex(list, this.loadConfig()));
            return { ok: true, view: this.buildView() };
        });
    }
    resetPetPosition() {
        const config = this.loadConfig();
        if (config.petBounds) {
            const next = { ...config };
            delete next.petBounds;
            this.saveConfig(next);
        }
        this.emit(this.petResetListeners);
    }
    notifyFirstRender() {
        if (this.lifecycle.mainRendererFirstRendered)
            return;
        this.lifecycle.mainRendererFirstRendered = true;
        this.emit(this.lifecycleListeners, { ...this.lifecycle });
    }
    notifyAuthFailed() {
        this.lifecycle.authFailed = true;
        this.emit(this.lifecycleListeners, { ...this.lifecycle });
    }
    buildView() {
        const config = this.loadConfig();
        const list = this.pluginList;
        const plugins = (list?.entries ?? []).map((entry) => {
            const ref = (itemId) => ({ pluginKey: entry.pluginKey, itemId });
            const { contribution } = entry;
            return {
                pluginKey: entry.pluginKey,
                pluginName: entry.pluginName,
                displayName: displayName(entry),
                source: entry.source,
                enabled: entry.enabled,
                themes: contribution.themes.map((theme) => ({
                    itemId: theme.id,
                    id: pluginThemeValue(ref(theme.id)),
                    label: theme.label,
                    ...(theme.description !== undefined ? { description: theme.description } : {}),
                    ...(theme.preview !== undefined ? { preview: { ...theme.preview } } : {}),
                    modes: themeModes(theme),
                    selected: sameRef(config.selections.theme, ref(theme.id)),
                })),
                fonts: contribution.fonts.map((font) => ({
                    itemId: font.id,
                    value: pluginFontValue(ref(font.id)),
                    label: font.label ?? font.family,
                    family: font.family,
                    usedAsUiFont: sameRef(config.selections.uiFont, ref(font.id)),
                    usedAsCodeFont: sameRef(config.selections.codeFont, ref(font.id)),
                })),
                wallpapers: contribution.wallpapers.map((wallpaper) => ({
                    itemId: wallpaper.id,
                    label: wallpaper.label,
                    ...(wallpaper.description !== undefined ? { description: wallpaper.description } : {}),
                    kind: wallpaperKind(wallpaper),
                    // Spec 2.16: a selected wallpaper the host cannot show counts as not chosen, so it can
                    // be chosen again (which repairs its cache); a disabled plugin keeps its selection shown.
                    selected: sameRef(config.selections.wallpaper, ref(wallpaper.id)) &&
                        (!entry.enabled || sameRef(this.index?.wallpaper?.ref, ref(wallpaper.id))),
                })),
                wallpaperAdjustments: wallpaperAdjustmentsOf(entry, config),
                pages: contribution.pages.map((page) => ({
                    slot: page.slot,
                    ...(page.label !== undefined ? { label: page.label } : {}),
                    selected: sameRef(config.selections[page.slot], ref(page.slot)),
                })),
                settings: {
                    declarations: clone([...contribution.settings]),
                    values: resolvePluginSettingValues(contribution.settings, config.settings[entry.pluginKey]),
                },
                petNoticeShown: config.petNoticeShown.includes(entry.pluginKey),
            };
        });
        return {
            ready: !!list,
            revision: list?.revision ?? -1,
            plugins,
            selections: clone(config.selections),
        };
    }
    // ─── Next wave: page slots (boot overlay, pet window) ─────────────────────
    /** Current page for a slot from the effective index, without touching the disk. */
    peekPageSlot(slot) {
        const page = this.ensureIndex().pages[slot];
        if (!page || !sameRef(page.ref, this.loadConfig().selections[slot]))
            return null;
        return clone(page);
    }
    /**
     * The page to show now, after checking its cached files; null means "use the default"
     * (no selection, plugin disabled, or cache missing or damaged — spec 3.6.3).
     */
    async getPageSlot(slot) {
        const page = this.peekPageSlot(slot);
        if (!page)
            return null;
        const root = this.getCacheRoot();
        if (!(await verifyUnit(root, page.unit, [page.entry])))
            return null;
        return {
            ...page,
            settings: this.getPluginSettings(page.pluginKey),
            unitDirectory: unitDirectory(root, page.unit),
        };
    }
    /** Current settings values of a plugin (bridge `getSettings`, read-only for pages). */
    getPluginSettings(pluginKey) {
        const entry = this.pluginList?.entries.find((item) => item.pluginKey === pluginKey);
        if (entry) {
            return resolvePluginSettingValues(entry.contribution.settings, this.loadConfig().settings[pluginKey]);
        }
        const page = Object.values(this.ensureIndex().pages).find((item) => item?.pluginKey === pluginKey);
        return page ? clone(page.settings) : {};
    }
    getPetBounds() {
        const bounds = this.loadConfig().petBounds;
        return bounds ? { ...bounds } : null;
    }
    setPetBounds(bounds) {
        const config = this.loadConfig();
        const next = { ...config };
        if (bounds)
            next.petBounds = { ...bounds };
        else
            delete next.petBounds;
        this.saveConfig(next);
    }
    getLifecycleState() {
        return { ...this.lifecycle };
    }
    onPageSlotChanged(listener) {
        this.pageSlotListeners.add(listener);
        return () => this.pageSlotListeners.delete(listener);
    }
    onPetPositionReset(listener) {
        this.petResetListeners.add(listener);
        return () => this.petResetListeners.delete(listener);
    }
    onLifecycleChanged(listener) {
        this.lifecycleListeners.add(listener);
        return () => this.lifecycleListeners.delete(listener);
    }
    emit(listeners, ...args) {
        for (const listener of listeners) {
            try {
                listener(...args);
            }
            catch (error) {
                this.deps.logger.warn(`[PluginAppearance] listener failed: ${String(error)}`);
            }
        }
    }
}

