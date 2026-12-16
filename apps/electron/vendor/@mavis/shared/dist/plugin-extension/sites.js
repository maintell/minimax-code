/**
 * Site table. Every consumer looks sites up here instead of hard-coding slot names, matcher
 * fields or tree constraints, so the phase-one site list can change without touching logic.
 */
import { jsonEqual, TREE_LIMITS } from './tree.js';
export const TREE_PROFILE_SPECS = Object.freeze({
    page: { limits: TREE_LIMITS, singleLine: false },
    card: { limits: TREE_LIMITS, singleLine: false },
});
/** The event that draws plugin bands and panes: `on('ui.render', { site, ... }, hook)`. */
export const UI_RENDER_EVENT = 'ui.render';
/** `ui.render` matcher: the site name only. */
export const UI_RENDER_MATCHER_FIELDS = Object.freeze([
    { name: 'site', required: true },
]);
/** The backdrop site's slot and its instance key; one instance per session, drawn behind the app. */
export const BACKDROP_SITE = 'backdrop';
/**
 * The bounds of `BackdropAppearance.blur` (a glass blur too) and `.dim`, and the appearance of a backdrop that names
 * none. One definition for the runtime validator, the site props it answers with and the renderer
 * that styles the layer: a widened bound can never be accepted on one side and clamped on the other.
 */
export const BACKDROP_BLUR_MAX = 30;
export const BACKDROP_DIM_MAX = 100;
/** The longest `scene` a theme may name, in characters. */
export const BACKDROP_SCENE_MAX = 64;
/**
 * What a backdrop looks like when nothing said otherwise: no blur, and the wallpaper's own dim, so
 * a theme that names neither reads like the wallpaper it replaced.
 */
export const BACKDROP_DEFAULT_APPEARANCE = Object.freeze({ blur: 0, dim: 22 });
/**
 * The theme site's slot and its instance key: one instance per session that carries the palette
 * the session's plugin theme derived. Host-only (`SiteSpec.hostOnly`): the runtime answers it.
 */
export const THEME_SITE = 'theme';
/**
 * The `kind: 'error'` code the runtime answers the `theme` and `backdrop` instances with while a
 * `session.start` that may set the session's theme has neither set nor cleared it (a session
 * opened for the first time, or a plugin activated mid-session), for at most the host's
 * `themeStartHoldMs`. The theme is not decided yet: the window keeps what it shows, and the runtime
 * invalidates both instances once it is.
 */
export const THEME_STARTING_CODE = 'EXTENSION_THEME_STARTING';
/**
 * The status band above the main composer, drawn in two steps under one instance
 * (`slot = key = 'above-prompt'`): every plugin's `above-prompt` hook draws its own row, then the
 * `above-prompt-list` chain filters or reorders those rows (`AbovePromptListSiteProps`).
 */
export const ABOVE_PROMPT_SITE = 'above-prompt';
export const ABOVE_PROMPT_LIST_SITE = 'above-prompt-list';
/** True for either slot of the two-step above-prompt band (`above-prompt` or `above-prompt-list`). */
export function isAbovePromptSlot(slot) {
    return slot === ABOVE_PROMPT_SITE || slot === ABOVE_PROMPT_LIST_SITE;
}
/**
 * Checks the rows an `above-prompt-list` layer passes to `next(e)` against the rows it received:
 * an array whose every item equals (`jsonEqual`) one received row, each received row used at most
 * once. Filtering and reordering pass; a changed, made-up or repeated row fails. On success the
 * answer holds the received rows themselves, never the layer's copies.
 */
export function validateAbovePromptRows(received, candidate) {
    if (!Array.isArray(candidate))
        return { ok: false, message: 'props.rows must be an array' };
    const used = new Set();
    const rows = [];
    for (let index = 0; index < candidate.length; index += 1) {
        const match = received.findIndex((row, at) => !used.has(at) && jsonEqual(candidate[index], row));
        if (match < 0) {
            return {
                ok: false,
                message: `props.rows[${index}] is not an unchanged, unrepeated row this layer received`,
            };
        }
        used.add(match);
        rows.push(received[match]);
    }
    return { ok: true, rows };
}
/** Render option keys an `above-prompt` drawing may carry alongside its `site`. */
export const ABOVE_PROMPT_RENDER_OPTION_FIELDS = Object.freeze(['frameless', 'overlay']);
export function isAbovePromptRenderOptionField(value) {
    return value === 'frameless' || value === 'overlay';
}
/**
 * A status band: text, tags, form controls (`Input`, `Select`, `Switch`), spinners, progress,
 * links, buttons and inline drawings; no `Markdown` or `Code` blocks.
 */
const ABOVE_PROMPT_ELEMENTS = Object.freeze([
    'Box',
    'Text',
    'Button',
    'Tag',
    'Input',
    'Select',
    'Switch',
    'Spinner',
    'Progress',
    'Link',
    'Svg',
]);
/**
 * What a plugin may draw behind the app: artwork and its caption, nothing the user can operate.
 * The layer sits under every interactive surface with `pointer-events: none`.
 */
const BACKDROP_ELEMENTS = Object.freeze(['Box', 'Text', 'Svg']);
/**
 * Sites every consumer looks up here. `backdrop` is the session's background: one instance per
 * session in place of the wallpaper, chained like `above-prompt` and filtered by each layer itself on
 * `e.props.plugin` and `e.props.scene`. `theme` is the session's derived palette, one host-only
 * instance per session that no plugin draws.
 *
 * `above-prompt` is one status band per session above the main composer: each plugin draws its own
 * row there and `above-prompt-list` arranges the rows (both evaluated for the `above-prompt`
 * instance; the list has no instance of its own). `pane` is a tab in the
 * session side panel that its owner plugin opens with `ctx.ui.open`; a pane hook without `id`
 * joins every pane. Both are drawn by `ui.render` through the render chain of every plugin's
 * matching hook.
 */
export const DEFAULT_SITE_TABLE = Object.freeze([
    {
        slot: BACKDROP_SITE,
        matcherFields: [],
        treeProfile: 'card',
        coreKind: 'none',
        elements: BACKDROP_ELEMENTS,
        svgScene: true,
    },
    {
        slot: THEME_SITE,
        matcherFields: [],
        treeProfile: 'card',
        coreKind: 'none',
        elements: [],
        hostOnly: true,
    },
    {
        slot: ABOVE_PROMPT_SITE,
        matcherFields: [],
        treeProfile: 'card',
        coreKind: 'none',
        elements: ABOVE_PROMPT_ELEMENTS,
    },
    {
        slot: ABOVE_PROMPT_LIST_SITE,
        matcherFields: [],
        treeProfile: 'card',
        coreKind: 'none',
        elements: ABOVE_PROMPT_ELEMENTS,
    },
    {
        slot: 'pane',
        matcherFields: [{ name: 'id', required: false }],
        treeProfile: 'page',
        coreKind: 'none',
        drawnBy: UI_RENDER_EVENT,
    },
]);
/** `specs` is a test seam (@internal): production always reads `DEFAULT_SITE_TABLE`. */
export function createSiteTable(specs = DEFAULT_SITE_TABLE) {
    const bySlot = new Map();
    for (const spec of specs) {
        if (bySlot.has(spec.slot))
            throw new Error(`Duplicate site "${spec.slot}" in site table`);
        const names = spec.matcherFields.map((field) => field.name);
        if (new Set(names).size !== names.length) {
            throw new Error(`Site "${spec.slot}" declares a matcher field twice`);
        }
        if (spec.drawnBy !== undefined && spec.coreKind !== 'none') {
            throw new Error(`Site "${spec.slot}" drawn by ui.render cannot have a host default core`);
        }
        if (spec.hostOnly && spec.drawnBy !== undefined) {
            throw new Error(`Site "${spec.slot}" is host-only and cannot be drawn by ui.render`);
        }
        bySlot.set(spec.slot, Object.freeze({ ...spec }));
    }
    const slots = Object.freeze([...bySlot.keys()]);
    return Object.freeze({
        slots,
        get: (slot) => bySlot.get(slot),
        has: (slot) => bySlot.has(slot),
    });
}
/**
 * Sites drawn by `on('ui.render', { site, ... }, hook)` instead of `on(slot, matcher, hook)`: tree
 * sites without matcher fields and sites marked `drawnBy` (the pane). Either way the layers of an
 * instance are every plugin's hook whose matcher hits it, in chain order. A site without matcher
 * fields (`above-prompt`) has one instance per session, keyed by the site name; a `drawnBy` site
 * one per opened id, keyed `<pluginId>/<id>` (`ownedSiteKey`) after the plugin that opened it.
 * A host-only site is never one: no plugin draws it.
 */
export function isUiRenderSite(spec) {
    if (isHostOnlySite(spec))
        return false;
    return spec.matcherFields.length === 0 || spec.drawnBy === UI_RENDER_EVENT;
}
/** A site the host answers itself (`SiteSpec.hostOnly`). */
export function isHostOnlySite(spec) {
    return spec.hostOnly === true;
}
/**
 * Instance key of a site drawn by `ui.render` as a tree: the owner plugin (URI-encoded, so it has
 * no `/`) and the plugin's own id, verbatim.
 */
export function ownedSiteKey(pluginId, id) {
    return `${encodeURIComponent(pluginId)}/${id}`;
}
/** Inverse of `ownedSiteKey`; `undefined` when either part is empty or the owner is malformed. */
export function parseOwnedSiteKey(key) {
    const slash = key.indexOf('/');
    if (slash <= 0 || slash === key.length - 1)
        return undefined;
    try {
        return { pluginId: decodeURIComponent(key.slice(0, slash)), id: key.slice(slash + 1) };
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=sites.js.map