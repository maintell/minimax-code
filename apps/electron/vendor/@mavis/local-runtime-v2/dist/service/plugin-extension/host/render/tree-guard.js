import { ELEMENT_CATALOG, isElementName, isHandle, jsonEqual, } from '@mavis/shared/plugin-extension';
/**
 * Tree checks shared by the Worker exit and the main-thread fold (two.md §5). Handles only live on
 * catalog callback props; anything wrong with one subtree replaces only that subtree.
 */
export function errorPlaceholder(pluginId, reason) {
    const owner = pluginId ? `${pluginId}: ` : '';
    return {
        type: 'Text',
        props: { tone: 'danger', size: 'sm' },
        children: [`${owner}${reason}`.slice(0, 500)],
    };
}
export function handleKey(plugin, handle) {
    return `${plugin}\u0000${handle}`;
}
export function callbackProps(type) {
    return isElementName(type) ? ELEMENT_CATALOG[type].callbacks : [];
}
export function treeRoots(tree) {
    if (tree === undefined)
        return [];
    return Array.isArray(tree) ? tree : [tree];
}
function elementHandles(node) {
    const handles = [];
    for (const prop of callbackProps(node.type)) {
        const value = node.props[prop];
        if (isHandle(value))
            handles.push(value);
    }
    return handles;
}
/** `plugin\0handle` occurrence counts of every handle on a callback prop. */
export function collectHandles(tree) {
    const counts = new Map();
    const stack = [...treeRoots(tree)];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
        if (typeof node === 'string' || node.type === 'host')
            continue;
        for (const handle of elementHandles(node)) {
            const key = handleKey(handle.plugin, handle.handle);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        if (node.children)
            stack.push(...node.children);
    }
    return counts;
}
function isOwnHandle(handle, scope) {
    return handle.plugin === scope.plugin && scope.own.has(handle.handle);
}
/**
 * A handle this layer issued in this call (which it may reference more than once), or one that
 * came unchanged from its `next` result (which may be its own plugin's too, such as its
 * `above-prompt` row under its `above-prompt-list` layer). When `consumeForeignOncePerCount` is
 * enabled (`above-prompt-list`), each `next` handle may appear at most as many times as it
 * appeared in `next`.
 */
function claimHandles(handles, scope) {
    if (!scope.consumeForeignOncePerCount) {
        return handles.every((handle) => isOwnHandle(handle, scope) ||
            (scope.remainingForeign.get(handleKey(handle.plugin, handle.handle)) ?? 0) > 0);
    }
    return consumeForeignHandles(handles, scope);
}
function consumeForeignHandles(handles, scope) {
    const claimedForeign = new Map();
    for (const handle of handles) {
        if (isOwnHandle(handle, scope))
            continue;
        const key = handleKey(handle.plugin, handle.handle);
        const needed = (claimedForeign.get(key) ?? 0) + 1;
        if ((scope.remainingForeign.get(key) ?? 0) < needed)
            return false;
        claimedForeign.set(key, needed);
    }
    for (const [key, count] of claimedForeign) {
        const left = (scope.remainingForeign.get(key) ?? 0) - count;
        if (left <= 0)
            scope.remainingForeign.delete(key);
        else
            scope.remainingForeign.set(key, left);
    }
    return true;
}
function guardNode(node, scope) {
    if (typeof node === 'string' || node.type === 'host')
        return node;
    if (!claimHandles(elementHandles(node), scope)) {
        scope.forged += 1;
        return errorPlaceholder(scope.plugin, 'forged handle');
    }
    if (!node.children)
        return node;
    return { ...node, children: node.children.map((child) => guardNode(child, scope)) };
}
/**
 * Stamps a layer's output: a handle must be one the realm registered in this call (`own`), or come
 * unchanged from this layer's `next` result (`foreign.allowed`). Violations fall back per subtree.
 */
export function guardLayerTree(tree, plugin, own, foreign = {}) {
    const scope = {
        plugin,
        own,
        remainingForeign: new Map(foreign.allowed),
        consumeForeignOncePerCount: foreign.consumeOncePerCount ?? false,
        forged: 0,
    };
    const guarded = Array.isArray(tree)
        ? tree.map((node) => guardNode(node, scope))
        : guardNode(tree, scope);
    return { tree: guarded, forged: scope.forged };
}
const HOST_CORE = Object.freeze({ type: 'host' });
const NO_CORE = Object.freeze([]);
/**
 * What the chain end (the last layer's `next()`) yields on a site: the host view node where the
 * host has a default view (`coreKind: 'hostDefault'`), nothing (an empty fragment) where it has
 * none, so a drawing that keeps `await next()` never carries a host node the site cannot show.
 */
export function siteCore(site) {
    return site.coreKind === 'hostDefault' ? HOST_CORE : NO_CORE;
}
/** True when every layer passed through to the chain end: the tree is exactly the site's core. */
export function isCoreOnly(tree, core) {
    return jsonEqual(treeRoots(tree), treeRoots(core));
}
export function deepFreeze(value) {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value))
            deepFreeze(child);
    }
    return value;
}
//# sourceMappingURL=tree-guard.js.map