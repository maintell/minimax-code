import { ABOVE_PROMPT_LIST_SITE, BACKDROP_SITE, isHostOnlySite, isUiRenderSite, parseOwnedSiteKey, UI_RENDER_EVENT, } from '@mavis/shared/plugin-extension';
import { breakerKeyOf, entryLabel } from '../breaker.js';
import { EXTENSION_TIER_ORDER } from '../contracts.js';
/** A hook's literal matcher claims a site instance when every field both sides name agrees. */
function matchesLayer(matcher, fields, site) {
    if (!matcher)
        return false;
    let compared = 0;
    for (const field of site.matcherFields) {
        const got = fields[field.name];
        const want = matcher[field.name];
        if (got === undefined || want === undefined)
            continue;
        if (got !== want)
            return false;
        compared += 1;
    }
    return compared > 0;
}
/**
 * The hook of one plugin that draws a tree site instance. An `on(slot, matcher, hook)` site takes
 * the hook whose literal matcher claims the instance. A `ui.render` site takes the plugin's
 * `on('ui.render', { site, ... }, hook)` whose fields all equal the instance's; a field the hook
 * leaves out matches every value, and one naming the field wins over one leaving it out. `id` is a
 * plain string: another plugin's `{ site: 'pane', id: 'board' }` joins the owner's `board`.
 */
function findSiteHook(hooks, site, fields) {
    // The host answers a host-only site itself; no plugin hook draws it.
    if (isHostOnlySite(site))
        return undefined;
    if (!isUiRenderSite(site)) {
        return hooks.find((hook) => hook.slot === site.slot && matchesLayer(hook.matcher, fields, site));
    }
    const drawings = hooks.filter((hook) => hook.slot === UI_RENDER_EVENT &&
        hook.matcher?.site === site.slot &&
        site.matcherFields.every((field) => hook.matcher?.[field.name] === undefined ||
            hook.matcher[field.name] === fields[field.name]));
    const named = (hook) => site.matcherFields.filter((field) => hook.matcher?.[field.name] !== undefined).length;
    return drawings.sort((a, b) => named(b) - named(a))[0];
}
/**
 * `undefined` when a site marked `drawnBy` gets a key that names no owner, or a chained `ui.render`
 * site (`above-prompt`) a key other than its own name.
 */
export function siteClaimOf(site, request) {
    if (site.drawnBy !== UI_RENDER_EVENT) {
        if (isUiRenderSite(site) && request.key !== site.slot)
            return undefined;
        return { fields: { id: request.key, ...request.match } };
    }
    const owned = parseOwnedSiteKey(request.key);
    return owned ? { fields: { id: owned.id }, owner: owned.pluginId } : undefined;
}
/**
 * The event a `ui.render` layer receives: `{ site }`, `{ site: 'pane', id }` with the id of the
 * pane drawn, on `above-prompt-list` the rows it arranges, or, on the backdrop, the theme the
 * instance draws — carried from the request props, which the surface fills from the session's
 * theme record.
 */
function uiRenderEventOf(site, key, props) {
    if (site.slot === BACKDROP_SITE) {
        const { plugin, scene, revision } = (props ?? {});
        return {
            site: site.slot,
            props: {
                plugin: typeof plugin === 'string' ? plugin : '',
                scene: typeof scene === 'string' ? scene : '',
                revision: typeof revision === 'number' ? revision : 0,
            },
        };
    }
    // `above-prompt-list` sees the rows the band drew, or the ones the layer before it let through.
    if (site.slot === ABOVE_PROMPT_LIST_SITE) {
        return { site: site.slot, props: { rows: Array.isArray(props?.rows) ? props.rows : [] } };
    }
    if (site.drawnBy !== UI_RENDER_EVENT)
        return { site: site.slot };
    return { site: site.slot, id: parseOwnedSiteKey(key)?.id ?? '' };
}
/** The activation's layer on the claimed instance. */
function layerOf(record, site, claim) {
    const { input } = record;
    const hook = findSiteHook(input.artifact.hooks, site, claim.fields);
    if (!hook)
        return undefined;
    return {
        plugin: input.pluginId,
        tier: input.tier,
        breakerKey: breakerKeyOf({
            pluginId: input.pluginId,
            slot: site.slot,
            entry: entryLabel(hook.matcher),
            tier: input.tier,
            artifactDigest: input.artifact.digest,
            sessionId: input.sessionId,
        }),
        activation: record,
        hook,
    };
}
/** `next(e')` may only rewrite site props the site has, each with a value of the same JSON kind (two.md §7). */
export function keepsSitePropKinds(original, props) {
    return Object.entries(props).every(([name, value]) => {
        const before = Object.hasOwn(original, name) ? original[name] : undefined;
        if (before === undefined)
            return false;
        return before === null || value === null || jsonKind(before) === jsonKind(value);
    });
}
/** The session's activations whose revision is not disabled, in chain order. */
export function liveActivationsOf(activations, ledger) {
    return [...activations]
        .filter((record) => !ledger.isRealmDisabled(record.realmKey))
        .sort((a, b) => EXTENSION_TIER_ORDER.indexOf(a.input.tier) - EXTENSION_TIER_ORDER.indexOf(b.input.tier) ||
        a.seq - b.seq);
}
/** The instance's live layers, in chain order. */
export function resolveLayersOf(records, site, claim, ledger) {
    const layers = [];
    for (const record of records) {
        const layer = layerOf(record, site, claim);
        if (layer && !ledger.isHookDisabled(layer.breakerKey))
            layers.push(layer);
    }
    return layers;
}
/** Plugins with a layer on this site that the breaker or a crash took out in this session. */
export function pausedLayersOf(activations, site, claim, ledger) {
    const paused = [];
    for (const record of activations) {
        const layer = layerOf(record, site, claim);
        if (!layer)
            continue;
        if (ledger.isRealmDisabled(record.realmKey) || ledger.isHookDisabled(layer.breakerKey)) {
            paused.push(record.input.pluginId);
        }
    }
    return paused;
}
/** The event a render layer receives: `ui.render` gets its site payload, others the slot envelope. */
export function renderLayerEvent(layer, site, event) {
    return layer.hook.slot === UI_RENDER_EVENT
        ? uiRenderEventOf(site, event.key, event.props)
        : { slot: event.slot, key: event.key, surface: event.surface, props: event.props };
}
export function issuedLayersOf(layers) {
    return new Map(layers.map((layer) => [
        layer.plugin,
        {
            realmKey: layer.activation.realmKey,
            pluginId: layer.plugin,
            tier: layer.tier,
            breakerKey: layer.breakerKey,
        },
    ]));
}
export function isSettledOutcome(outcome) {
    return outcome === 'returned' || outcome === 'passthrough';
}
export function recordSettledLayers(traces, layers, onSuccess) {
    for (const trace of traces) {
        if (!isSettledOutcome(trace.outcome))
            continue;
        const layer = layers.find((candidate) => candidate.plugin === trace.plugin);
        if (layer)
            onSuccess(layer);
    }
}
function jsonKind(value) {
    return Array.isArray(value) ? 'array' : typeof value;
}
//# sourceMappingURL=site-hooks.js.map