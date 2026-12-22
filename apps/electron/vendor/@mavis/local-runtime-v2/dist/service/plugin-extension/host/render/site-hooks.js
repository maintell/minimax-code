import { BACKDROP_SITE, isHostOnlySite, isRowListSite, isRowSite, parseOwnedSiteKey, pickBestSiteMatcher, sanitizeSitePropsRewrite, SITE_CORE_REWRITABLE, TOOL_GROUP_SITE, UI_RENDER_EVENT, } from '@mavis/shared/plugin-extension';
import { breakerKeyOf, entryLabel } from '../breaker.js';
import { EXTENSION_TIER_ORDER } from '../contracts.js';
import { CLOSED, CRASHED, DEADLINE } from '../dispatcher.js';
import { siteKeyOf } from './render-registry.js';
import { handleKey, hasHostNode } from './tree-guard.js';
export function siteOwnerKindOf(site) {
    if (site.ownerKind)
        return site.ownerKind;
    return site.drawnBy === UI_RENDER_EVENT ? 'plugin' : 'singleton';
}
/** Extracts only the site's declared matcher fields, omitting `site` and render options. */
export function filterMatcherOf(site, matcher) {
    if (!matcher)
        return undefined;
    const filtered = {};
    for (const field of site.matcherFields) {
        const value = matcher[field.name];
        if (value !== undefined)
            filtered[field.name] = value;
    }
    return Object.keys(filtered).length > 0 ? filtered : undefined;
}
function findSiteHook(hooks, site, fields) {
    if (isHostOnlySite(site))
        return undefined;
    const candidates = hooks
        .filter((hook) => hook.slot === UI_RENDER_EVENT && hook.matcher?.site === site.slot)
        .map((hook) => ({ hook, matcher: filterMatcherOf(site, hook.matcher) }));
    return pickBestSiteMatcher(site, candidates, fields)?.hook;
}
function siteClaimOf(site, request) {
    const ownerKind = siteOwnerKindOf(site);
    if (ownerKind === 'plugin') {
        const owned = parseOwnedSiteKey(request.key);
        return owned ? { fields: { id: owned.id }, owner: owned.pluginId } : undefined;
    }
    if (ownerKind === 'host') {
        if (request.key.length === 0)
            return undefined;
        return { fields: { ...request.match } };
    }
    if (site.matcherFields.length === 0 ? request.key !== site.slot : request.key.length === 0) {
        return undefined;
    }
    return { fields: { id: request.key, ...request.match } };
}
function backdropEventOf(props) {
    const { plugin, scene, revision } = (props ?? {});
    return {
        site: BACKDROP_SITE,
        props: {
            plugin: typeof plugin === 'string' ? plugin : '',
            scene: typeof scene === 'string' ? scene : '',
            revision: typeof revision === 'number' ? revision : 0,
        },
    };
}
function uiRenderEventOf(site, key, props) {
    if (site.slot === BACKDROP_SITE)
        return backdropEventOf(props);
    // Row-list sites (`above-prompt-list`, `floating-list`) see the rows the band drew, or the ones
    // the layer before them let through.
    if (isRowListSite(site.slot)) {
        return { site: site.slot, props: { rows: Array.isArray(props?.rows) ? props.rows : [] } };
    }
    const ownerKind = siteOwnerKindOf(site);
    if (ownerKind === 'plugin') {
        return { site: site.slot, id: parseOwnedSiteKey(key)?.id ?? '' };
    }
    if (ownerKind === 'host') {
        return { site: site.slot, key, props: props ?? {} };
    }
    return { site: site.slot };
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
function keepsSitePropKinds(original, props) {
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
            paused.push({
                pluginId: record.input.pluginId,
                breakerKey: layer.breakerKey,
                realmKey: record.realmKey,
                artifactDigest: record.input.artifact.digest,
                tier: record.input.tier,
            });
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
function dedupePausedLayers(layers) {
    const byKey = new Map();
    for (const layer of layers)
        byKey.set(layer.breakerKey, layer);
    return [...byKey.values()];
}
/** The row metadata `dispatchBand` adds to the `above-prompt` core props, on top of the site's own. */
function isAbovePromptCoreProps(original, props) {
    if (!Object.hasOwn(props, 'rowPlugins'))
        return false;
    const { rowPlugins, rowFrameless, rowOverlay, ...rest } = props;
    return (Array.isArray(rowPlugins) &&
        rowPlugins.every((entry) => typeof entry === 'string' || entry === null) &&
        isOptionalRowFlags(rowFrameless, rowPlugins.length) &&
        isOptionalRowFlags(rowOverlay, rowPlugins.length) &&
        keepsSitePropKinds(original, rest));
}
function isOptionalRowFlags(value, length) {
    return (value === undefined ||
        (Array.isArray(value) &&
            value.length === length &&
            value.every((entry) => typeof entry === 'boolean')));
}
/**
 * Validates `next(e')` props against `request.props`, diagnosing `EXTENSION_CORE_PROPS_INVALID`
 * and returning `currentProps` unchanged when out of schema.
 */
export function sanitizeLayerSiteProps(input) {
    const result = sanitizeNextSiteProps(input.request.slot, input.request.props, input.candidateProps);
    if (result.ok)
        return result.props;
    input.diagnose({
        code: 'EXTENSION_CORE_PROPS_INVALID',
        message: 'next(e) rewrote site props outside the site schema',
        ...(input.pluginId ? { pluginId: input.pluginId } : {}),
        sessionId: input.request.sessionId,
        slot: input.request.slot,
        key: input.request.key,
    });
    return input.currentProps;
}
function sanitizeNextSiteProps(slot, currentProps, candidateProps) {
    if (isRowSite(slot) && isAbovePromptCoreProps(currentProps, candidateProps)) {
        return { ok: true, props: candidateProps };
    }
    if (Object.prototype.hasOwnProperty.call(SITE_CORE_REWRITABLE, slot)) {
        return sanitizeSitePropsRewrite(slot, currentProps, candidateProps);
    }
    return keepsSitePropKinds(currentProps, candidateProps)
        ? { ok: true, props: candidateProps }
        : { ok: false };
}
function jsonKind(value) {
    return Array.isArray(value) ? 'array' : typeof value;
}
function siteKeyExpectation(site) {
    const ownerKind = siteOwnerKindOf(site);
    if (ownerKind === 'plugin')
        return '<plugin>/<id>';
    if (ownerKind === 'host')
        return 'a non-empty key';
    return `"${site.slot}"`;
}
/**
 * Why a site instance answers `EXTENSION_DISABLED`, if it does: every layer it has is paused, or
 * the plugin a pane belongs to is not active (the tab is its; other plugins' layers do not keep
 * it drawing).
 */
export function resolveDisabledSite(input) {
    if (input.target.layers.length > 0 && !input.ownerGone)
        return undefined;
    const paused = input.target.layers.length === 0
        ? dedupePausedLayers(input.sites.flatMap((site) => pausedLayersOf(input.target.activations, site, input.target, input.ledger)))
        : [];
    if (paused.length > 0)
        return { kind: 'paused', layers: paused };
    if (input.ownerGone && input.target.owner !== undefined) {
        return { kind: 'ownerGone', owner: input.target.owner };
    }
    return undefined;
}
export function stateDepsChanged(deps, snapshotVersions) {
    const versions = new Map();
    return deps.some((dep) => {
        let current = versions.get(dep.pluginId);
        if (!current) {
            current = snapshotVersions(dep.pluginId);
            if (!current)
                return true;
            versions.set(dep.pluginId, current);
        }
        return current[dep.key] !== dep.version;
    });
}
export function isEvaluationReusable(cached, request, composite, snapshotVersions) {
    if (cached.propsVersion !== request.propsVersion || cached.composite !== composite)
        return false;
    return !stateDepsChanged(cached.deps, snapshotVersions);
}
/**
 * The bound handle a gesture reaches. Its own while that render's handles are bound; once a newer
 * render replaced it, the handle of the same keyed control in the site's current render: the
 * same element type, callback prop and key chain (`HandleSite.control`), found exactly once and
 * drawn by the same plugin revision. A control without a key of its own or on an ancestor is
 * never matched, nor one the current render no longer has: both answer stale. A handle the named
 * render never issued is refused either way.
 */
export function resolveGestureTarget(registry, request) {
    const found = registry.lookup(request.renderSeq);
    if (!found)
        return { stale: true };
    const invalid = gestureTargetError(found.record, request);
    if (invalid)
        return invalid;
    if (found.bound) {
        return { renderSeq: request.renderSeq, handle: request.handle, record: found.record };
    }
    return registry.sameControl(found.record, request.plugin, request.handle) ?? { stale: true };
}
function gestureTargetError(record, request) {
    if (record.sessionId !== request.sessionId ||
        record.slot !== request.slot ||
        record.key !== request.key) {
        return {
            kind: 'error',
            code: 'EXTENSION_REQUEST_INVALID',
            message: 'renderSeq does not belong to this site',
        };
    }
    if (!record.handles.has(handleKey(request.plugin, request.handle))) {
        return {
            kind: 'error',
            code: 'EXTENSION_REQUEST_INVALID',
            message: 'handle was not issued by this render',
        };
    }
    return undefined;
}
export function isGestureTarget(value) {
    return 'record' in value;
}
export function issuedUses(record, realmKey) {
    return [...record.layers.values()].some((layer) => layer.realmKey === realmKey);
}
/** `on(slot, …)` event slots; sites drawn by `ui.render` and host-only sites are not events. */
export function siteEventSlots(_sites) {
    return [];
}
export function checkMixedToolGroupHost(request, tree, diagnose) {
    const missing = request.slot === TOOL_GROUP_SITE && request.props.isCallsOnly === false && !hasHostNode(tree);
    if (missing) {
        diagnose({
            code: 'EXTENSION_HOST_REQUIRED',
            message: 'mixed tool-group must keep { type: "host" } from next()',
            sessionId: request.sessionId,
            slot: request.slot,
            key: request.key,
        });
    }
    return missing;
}
export function claimRenderSite(input) {
    if (input.closed) {
        return { kind: 'error', code: 'EXTENSION_HOST_CLOSED', message: 'host closed' };
    }
    const { sites, registry, request } = input;
    const site = sites.get(request.slot);
    if (!site) {
        return {
            kind: 'error',
            code: 'EXTENSION_REQUEST_INVALID',
            message: `${request.slot} is not a render site`,
        };
    }
    const target = siteClaimOf(site, request);
    if (!target) {
        return {
            kind: 'error',
            code: 'EXTENSION_REQUEST_INVALID',
            message: `${request.key} is not ${siteKeyExpectation(site)}`,
        };
    }
    const siteKey = siteKeyOf(request.sessionId, request.slot, request.key);
    const claim = registry.claim(siteKey, request.sessionId, request.viewLease);
    if (claim === 'invalid') {
        return { kind: 'error', code: 'EXTENSION_REQUEST_INVALID', message: 'unknown view lease' };
    }
    if (claim === 'held') {
        return { kind: 'error', code: 'VIEW_LEASE_HELD', message: 'site is mounted in another view' };
    }
    return { site, target, siteKey, claimId: claim };
}
export function renderTraceOf(request, composite, renderSeq, layers) {
    return {
        sessionId: request.sessionId,
        renderSeq,
        slot: request.slot,
        key: request.key,
        artifactDigest: composite,
        layers,
    };
}
export function abortedRenderResponse(reason, renderSeq, props) {
    if (reason === DEADLINE)
        return { kind: 'hostDefault', renderSeq, coreProps: props };
    if (reason === CRASHED) {
        return {
            kind: 'error',
            code: 'EXTENSION_WORKER_CRASHED',
            message: 'extension worker restarted',
        };
    }
    if (reason === CLOSED) {
        return { kind: 'error', code: 'EXTENSION_HOST_CLOSED', message: 'host closed' };
    }
    return {
        kind: 'error',
        code: 'EXTENSION_RENDER_SUPERSEDED',
        message: 'a newer render replaced this one',
    };
}
//# sourceMappingURL=site-hooks.js.map