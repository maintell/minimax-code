import { checkRenderTreeLimits, createRenderTreeValidator, isHandle, isRowSite, rowListSlotOf, TREE_PROFILE_SPECS, validateAbovePromptRows, } from '@mavis/shared/plugin-extension';
import { isPlainObject } from '../../contracts.js';
import { createExtensionDiagnostic } from '../../sdk/diagnostics.js';
import { dispatchRender, LayerError } from '../dispatcher.js';
import { createRowAnchorMatcher } from './handle-sites.js';
import { isSettledOutcome, liveActivationsOf, pausedLayersOf, recordSettledLayers, resolveLayersOf, } from './site-hooks.js';
import { collectHandles, deepFreeze, handleKey, hasIsland, treeRoots } from './tree-guard.js';
const NO_ROWS = Object.freeze([]);
const BOUND_ROWS = new WeakMap();
/** Resolves a site (or two-step `above-prompt` band) into its layers, sites and cache key. */
export function prepareRenderTarget(input) {
    const { site, claim, activations, ledger } = input;
    const live = liveActivationsOf(activations, ledger);
    const resolveLayers = (candidate) => resolveLayersOf(live, candidate, claim, ledger);
    const pausedLayers = (candidate) => pausedLayersOf(activations, candidate, claim, ledger);
    const listSlot = rowListSlotOf(site.slot);
    if (!listSlot) {
        const layers = resolveLayers(site);
        return { layers, sites: [site], composite: realmKeysOf(layers) };
    }
    const listSite = input.sites.get(listSlot);
    const listLayers = listSite ? resolveLayers(listSite) : [];
    const band = isRowSite(site.slot)
        ? buildRowBand(site, listSite, listLayers, { resolveLayers, pausedLayers })
        : {
            rowSite: site,
            rowLayers: [],
            pausedRowPlugins: [],
            rows: requestedRows(input.props, site),
            listSite: site,
            listLayers,
        };
    return {
        layers: [...band.rowLayers, ...band.listLayers],
        sites: bandSites(band),
        composite: `rows:${realmKeysOf(band.rowLayers)}|list:${realmKeysOf(band.listLayers)}`,
        band,
    };
}
/** Paused row layers to surface when a band drew nothing of its own and no live row hook ran. */
export function pausedBandRows(band, coreOnly) {
    if (!coreOnly || !band || band.rowLayers.length > 0 || band.pausedRowPlugins.length === 0) {
        return undefined;
    }
    return band.pausedRowPlugins;
}
function buildRowBand(rowSite, listSite, listLayers, input) {
    const rowLayers = input.resolveLayers(rowSite);
    const pausedRowPlugins = rowLayers.length === 0 ? input.pausedLayers(rowSite) : [];
    return { rowSite, rowLayers, pausedRowPlugins, listSite, listLayers };
}
function bandSites(band) {
    return band.listSite && band.listSite !== band.rowSite
        ? [band.rowSite, band.listSite]
        : [band.rowSite];
}
function realmKeysOf(layers) {
    return layers.map((layer) => layer.activation.realmKey).join(',');
}
export async function dispatchBand(band) {
    const breakerKeys = new Map();
    const issued = (layer, out) => {
        for (const handle of out.own)
            breakerKeys.set(handleKey(layer.plugin, handle), layer.breakerKey);
        return out;
    };
    const traces = [];
    const handles = { breakerKeys };
    let rows = band.rows;
    if (rows === undefined) {
        const drawn = await drawRows(band, traces, issued);
        if (typeof drawn === 'string')
            return aborted(drawn, traces, handles);
        rows = drawn;
    }
    let reached = rows;
    let tree = stack(rows);
    if (band.listSite && band.listLayers.length > 0) {
        const listed = await arrangeRows({
            band,
            listSite: band.listSite,
            rows,
            issued,
            onReached: (seen) => {
                reached = seen;
            },
        });
        traces.push(...listed.layers);
        if (listed.abortReason)
            return aborted(listed.abortReason, traces, handles);
        tree = listed.tree;
    }
    const rowAnchors = rowAnchorsOf(reached);
    const rowPlugins = isRowSite(band.event.slot) ? rowPluginsOf(tree, rowAnchors) : [];
    return {
        result: { tree, layers: traces, core: withRowProps(band, rowPlugins) },
        handles: { breakerKeys, rowAnchors },
    };
}
/**
 * The core envelope with each published root's owning plugin and the render options its row
 * hook declared, index-aligned with the tree's roots (a list wrapper root is `null` / `false`).
 * A plugin's multi-root row repeats its id, so its options cover every root it drew.
 */
function withRowProps(band, rowPlugins) {
    if (!rowPlugins.some((plugin) => plugin !== null))
        return band.event;
    const pluginsWith = (option) => new Set(band.rowLayers
        .filter((layer) => layer.hook.matcher?.[option] === 'true')
        .map((layer) => layer.plugin));
    const framelessPlugins = pluginsWith('frameless');
    const overlayPlugins = pluginsWith('overlay');
    const rowFrameless = rowPlugins.map((plugin) => plugin !== null && framelessPlugins.has(plugin));
    const rowOverlay = rowPlugins.map((plugin) => plugin !== null && overlayPlugins.has(plugin));
    return {
        ...band.event,
        props: {
            ...band.event.props,
            rowPlugins,
            ...(rowFrameless.some(Boolean) ? { rowFrameless } : {}),
            ...(rowOverlay.some(Boolean) ? { rowOverlay } : {}),
        },
    };
}
/**
 * The rows of a direct `above-prompt-list` render: each a plugin and a tree the list accepts with no
 * handle and no Island (neither can be vouched for when the caller made it).
 */
function requestedRows(props, listSite) {
    const validator = siteValidator(listSite);
    const rows = Array.isArray(props.rows) ? props.rows : [];
    return rows.flatMap((row) => {
        if (!isPlainObject(row))
            return [];
        const { plugin, tree } = row;
        if (typeof plugin !== 'string' || plugin === '' || !validator.tree(tree).ok)
            return [];
        if (collectHandles(tree).size > 0 || hasIsland(tree))
            return [];
        return [deepFreeze({ plugin, tree: tree })];
    });
}
/** Step 1: each row hook alone, in chain order; the reason the render aborted, if it did. */
async function drawRows(band, traces, issued) {
    const { limits } = TREE_PROFILE_SPECS[band.rowSite.treeProfile];
    const validator = siteValidator(band.rowSite);
    const rows = [];
    const roots = [];
    for (const layer of band.rowLayers) {
        const drawn = await dispatchRender({
            layers: [layer],
            event: band.event,
            core: NO_ROWS,
            signal: band.signal,
            budgetMs: band.budgetMs,
            clock: band.clock,
            run: async (input) => {
                const out = issued(layer, await band.run(input, band.rowSite));
                if (out.limitExceeded) {
                    throw new LayerError('TREE_INVALID', out.limitExceeded, false, true);
                }
                return out;
            },
            onFailure: band.onFailure,
            onUncountedFailure: band.onUncountedFailure,
        });
        if (drawn.abortReason) {
            traces.push(...drawn.layers);
            return drawn.abortReason;
        }
        const [trace] = drawn.layers;
        const refusal = rowRefusal(validator, drawn.tree, roots, limits);
        if (refusal)
            band.onUncountedFailure(layer, { code: 'TREE_INVALID', message: refusal });
        const outcome = refusal ? 'skipped' : settledOutcome(trace, drawn.tree);
        if (trace)
            traces.push({ ...trace, outcome });
        if (!isSettledOutcome(outcome))
            continue;
        band.onSuccess(layer);
        if (outcome === 'passthrough')
            continue;
        rows.push(deepFreeze({ plugin: layer.plugin, tree: drawn.tree }));
        roots.push(...treeRoots(drawn.tree));
    }
    return rows;
}
/** A row that draws nothing passes through: it adds no row. */
function settledOutcome(trace, tree) {
    const outcome = trace?.outcome ?? 'rejected';
    return outcome === 'returned' && treeRoots(tree).length === 0 ? 'passthrough' : outcome;
}
/** Why the band does not take this row: a tree off the site's schema, or past the band's limits. */
function rowRefusal(validator, tree, accepted, limits) {
    if (treeRoots(tree).length === 0)
        return undefined;
    const validated = validator.tree(tree);
    if (!validated.ok)
        return invalidMessage(validated);
    const violation = checkRenderTreeLimits([...accepted, ...treeRoots(tree)], limits);
    return violation ? `Render tree exceeds limits: ${violation.kind}` : undefined;
}
/** Step 2: the `above-prompt-list` chain over `rows`; `onReached` gets the rows its core stacked. */
async function arrangeRows(input) {
    const { band, listSite, rows, issued, onReached } = input;
    const validator = siteValidator(listSite);
    const result = await dispatchRender({
        layers: band.listLayers,
        event: { ...band.event, props: rowsProps(rows) },
        core: (event) => {
            const seen = rowsOf(event.props);
            onReached(seen);
            return stack(seen);
        },
        consumeForeignOncePerCount: true,
        signal: band.signal,
        budgetMs: band.budgetMs,
        clock: band.clock,
        run: async (layerRun) => {
            const received = rowsOf(layerRun.event.props);
            const out = issued(layerRun.layer, await band.run({ ...layerRun, next: async (raw) => layerRun.next(checkedRows(received, raw)) }, listSite));
            // After `next`: the inner rows stay, only this layer's wrapping is refused.
            if (out.limitExceeded) {
                throw new LayerError('TREE_INVALID', out.limitExceeded, false, true);
            }
            const validated = validator.tree(out.tree);
            if (!validated.ok)
                throw new LayerError('TREE_INVALID', invalidMessage(validated), false, true);
            return out;
        },
        onFailure: band.onFailure,
        onUncountedFailure: band.onUncountedFailure,
    });
    recordSettledLayers(result.layers, band.listLayers, (layer) => band.onSuccess(layer));
    return result;
}
/**
 * What `next(raw)` of a list layer passes on: the received rows it named, as the host holds them.
 * Throwing before the inner layers run skips this layer, and the next one gets what it received.
 */
function checkedRows(received, raw) {
    if (!isPlainObject(raw) || !isPlainObject(raw.props))
        return raw;
    const check = validateAbovePromptRows(received, raw.props.rows);
    if (check.ok)
        return { props: rowsProps(check.rows) };
    const { message } = createExtensionDiagnostic('EXTENSION_ROWS_INVALID', {
        detail: check.message,
    });
    throw new LayerError('EXTENSION_ROWS_INVALID', message);
}
/** Packages host-held rows as JSON `props` while associating the typed rows by identity. */
function rowsProps(rows) {
    const props = { rows: rowsToJson(rows) };
    BOUND_ROWS.set(props, rows);
    return props;
}
/** An envelope's rows, which the host only ever sets via `rowsProps`. */
function rowsOf(props) {
    return BOUND_ROWS.get(props) ?? [];
}
function rowsToJson(rows) {
    return rows.map((row) => ({ plugin: row.plugin, tree: treeToJson(row.tree) }));
}
function treeToJson(tree) {
    return Array.isArray(tree)
        ? tree.map(nodeToJson)
        : nodeToJson(tree);
}
function nodeToJson(node) {
    if (typeof node === 'string')
        return node;
    if (node.type === 'host')
        return { type: 'host' };
    const props = {};
    for (const [name, value] of Object.entries(node.props)) {
        props[name] = isHandle(value) ? { plugin: value.plugin, handle: value.handle } : value;
    }
    return {
        type: node.type,
        ...(node.key === undefined ? {} : { key: node.key }),
        props,
        ...(node.children ? { children: node.children.map(nodeToJson) } : {}),
    };
}
function stack(rows) {
    const roots = rows.flatMap((row) => treeRoots(row.tree));
    return roots.length === 1 && roots[0] !== undefined ? roots[0] : roots;
}
/**
 * Every root node of the rows that reached `above-prompt-list`'s core, tagged with its owning
 * plugin and its index within that plugin's row, so `handleSites` can anchor rows at any depth.
 */
function rowAnchorsOf(rows) {
    const counts = new Map();
    return rows.flatMap((row) => treeRoots(row.tree).map((node) => {
        const within = counts.get(row.plugin) ?? 0;
        counts.set(row.plugin, within + 1);
        return { plugin: row.plugin, within, node };
    }));
}
/**
 * Owning plugin for each root node of the published `above-prompt` tree, matching `rowAnchors` at
 * root level in order (consuming each anchor once), or `null` when a list wrapper or non-row node
 * sits at that root slot.
 */
function rowPluginsOf(tree, anchors) {
    if (anchors.length === 0)
        return [];
    const matchAnchor = createRowAnchorMatcher(anchors);
    return treeRoots(tree).map((root) => matchAnchor(root)?.plugin ?? null);
}
function aborted(reason, traces, handles) {
    return { result: { tree: NO_ROWS, layers: traces, abortReason: reason }, handles };
}
function siteValidator(site) {
    return createRenderTreeValidator(TREE_PROFILE_SPECS[site.treeProfile].limits, {
        coreKind: 'none',
        ...(site.elements ? { elements: site.elements } : {}),
    });
}
function invalidMessage(validated) {
    return `${validated.path.join('.') || '(root)'}: ${validated.message}`;
}
//# sourceMappingURL=above-prompt-band.js.map