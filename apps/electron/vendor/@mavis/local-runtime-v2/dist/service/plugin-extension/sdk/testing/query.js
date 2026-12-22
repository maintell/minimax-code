const locations = new WeakMap();
export function islandLocation(found) {
    return locations.get(found);
}
export function relocateIslandNode(found, tree) {
    const location = locations.get(found);
    if (location === undefined || found.node.type === 'host')
        return undefined;
    const { type, key } = found.node;
    const candidates = findNodes(tree, { type, ...(key === undefined ? {} : { key }) });
    const samePath = candidates.find((candidate) => Array.isArray(candidate.path) &&
        candidate.path.length === location.innerPath.length &&
        candidate.path.every((part, index) => part === location.innerPath[index]));
    return samePath ?? (key === undefined ? undefined : candidates[0]);
}
/** Depth-first, document order. */
export function findNodes(tree, query, islandTree) {
    const found = [];
    const visit = (node, path, island) => {
        if (typeof node === 'string')
            return;
        if (matches(node, query)) {
            const result = { node, path: island ? `${island.prefix}${pathString(path)}` : path };
            if (island)
                locations.set(result, { island: island.node, innerPath: path });
            found.push(result);
        }
        if (node.type === 'host')
            return;
        if (node.type === 'Island' && islandTree && !island) {
            visitTree(islandTree(node), (child, innerPath) => visit(child, innerPath, { node, prefix: `${pathString(path)}/@island` }));
        }
        (node.children ?? []).forEach((child, index) => visit(child, [...path, index], island));
    };
    visitTree(tree, visit);
    return found;
}
function pathString(path) {
    return path.length === 0 ? '' : `/${path.join('/')}`;
}
function visitTree(tree, visit) {
    if (isNodeList(tree))
        tree.forEach((node, index) => visit(node, [index]));
    else
        visit(tree, []);
}
function isNodeList(tree) {
    return Array.isArray(tree);
}
function matches(node, query) {
    if (query.type !== undefined && node.type !== query.type)
        return false;
    if (node.type === 'host') {
        return matchesHost(query);
    }
    if (query.key !== undefined && node.key !== query.key)
        return false;
    if (query.label !== undefined && stringProp(node, 'label') !== query.label)
        return false;
    if (!matchesText(node, query.text)) {
        return false;
    }
    return true;
}
function matchesHost(query) {
    return query.key === undefined && query.label === undefined && query.text === undefined;
}
function matchesText(node, query) {
    return query === undefined || ownTexts(node).some((text) => textMatches(text, query));
}
function ownTexts(node) {
    const texts = ['label', 'text', 'source']
        .map((prop) => stringProp(node, prop))
        .filter((value) => value !== undefined);
    const children = node.children ?? [];
    if (children.length > 0 && children.every((child) => typeof child === 'string')) {
        texts.push(children.join(''));
    }
    return texts;
}
function stringProp(node, name) {
    const value = node.props[name];
    return typeof value === 'string' ? value : undefined;
}
function textMatches(text, expected) {
    if (expected === undefined)
        return true;
    return typeof expected === 'string' ? text === expected : new RegExp(expected).test(text);
}
//# sourceMappingURL=query.js.map