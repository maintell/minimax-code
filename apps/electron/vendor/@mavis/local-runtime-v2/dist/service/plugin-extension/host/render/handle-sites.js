import { isHandle, jsonEqual } from '@mavis/shared/plugin-extension';
import { callbackProps, handleKey, treeRoots } from './tree-guard.js';
/**
 * Returns a stateful matcher that maps each node to the first unconsumed matching `RowAnchor`
 * (by reference or `jsonEqual`), consuming each anchor at most once.
 */
export function createRowAnchorMatcher(anchors) {
    if (!anchors || anchors.length === 0)
        return () => undefined;
    const consumed = new Set();
    return (node) => {
        for (let index = 0; index < anchors.length; index += 1) {
            if (consumed.has(index))
                continue;
            const candidate = anchors[index];
            if (candidate && (candidate.node === node || jsonEqual(candidate.node, node))) {
                consumed.add(index);
                return candidate;
            }
        }
        return undefined;
    };
}
/**
 * Every handle of a tree on a callback prop, keyed `plugin\0handle`, with the control it is bound
 * to: the drawing a gesture was aimed at, matched against a later one by control.
 */
export function handleSites(tree, options = {}) {
    const sites = new Map();
    const controls = new Map();
    const matchAnchor = createRowAnchorMatcher(options.rowAnchors);
    const visit = (node, chain, keyed, inRow) => {
        if (typeof node === 'string' || node.type === 'host')
            return;
        for (const prop of callbackProps(node.type)) {
            const value = node.props[prop];
            if (!isHandle(value))
                continue;
            const key = handleKey(value.plugin, value.handle);
            const control = keyed && !sites.has(key) ? `${node.type}\u0000${prop}\u0000${chain}` : undefined;
            if (control !== undefined)
                controls.set(control, (controls.get(control) ?? 0) + 1);
            const breakerKey = options.breakerKeys?.get(key);
            sites.set(key, {
                plugin: value.plugin,
                handle: value.handle,
                control,
                ...(breakerKey === undefined ? {} : { breakerKey }),
            });
        }
        node.children?.forEach((child, index) => {
            const own = keyOf(child);
            const anchor = inRow ? undefined : matchAnchor(child);
            const next = anchor ? anchorSegment(anchor, own) : segment(own, index);
            visit(child, `${chain}/${next}`, keyed || own !== undefined, inRow || anchor !== undefined);
        });
    };
    treeRoots(tree).forEach((root, index) => {
        const own = keyOf(root);
        const anchor = matchAnchor(root);
        if (anchor) {
            visit(root, anchorSegment(anchor, own), own !== undefined, true);
            return;
        }
        visit(root, segment(own, index), own !== undefined, false);
    });
    for (const [key, site] of sites) {
        if (site.control !== undefined && (controls.get(site.control) ?? 0) > 1) {
            sites.set(key, { ...site, control: undefined });
        }
    }
    return sites;
}
function anchorSegment(anchor, own) {
    const place = own === undefined ? `:${anchor.within}` : segment(own, anchor.within);
    return `@row:${JSON.stringify(anchor.plugin)}${place}`;
}
function keyOf(node) {
    return typeof node === 'string' || node.type === 'host' ? undefined : node.key;
}
/** A keyed level is named by its key, an unkeyed one by its child index. */
function segment(key, index) {
    return key === undefined ? String(index) : `#${JSON.stringify(key)}`;
}
//# sourceMappingURL=handle-sites.js.map