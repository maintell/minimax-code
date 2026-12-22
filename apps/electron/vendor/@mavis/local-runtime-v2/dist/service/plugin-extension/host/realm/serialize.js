import { checkRenderTreeLimits, checkSvgContract, isHandle, ISLAND_LIMITS, svgSourcePropFault, } from '@mavis/shared/plugin-extension';
import { createExtensionDiagnostic } from '../../sdk/diagnostics.js';
import { callbackProps, errorPlaceholder, forgedIsland, } from '../render/tree-guard.js';
/** The hook's whole answer is refused; `wire` is the failure its layer reports. */
export class AnswerRefused extends Error {
    wire;
    constructor(wire) {
        super(wire.message);
        this.wire = wire;
    }
}
class InvalidSubtree extends Error {
}
class TreeTooLarge extends Error {
}
export function serializeOutput(value, scope) {
    const state = { scope, own: new Set(), ownIslands: [], nodes: 0 };
    let tree;
    try {
        tree = Array.isArray(value) ? childNodes(value, 1, state) : rootNode(value, state);
    }
    catch (error) {
        if (!(error instanceof TreeTooLarge))
            throw error;
        return {
            tree: errorPlaceholder(scope.pluginId, error.message),
            own: [],
            ownIslands: [],
            limitExceeded: error.message,
        };
    }
    const violation = checkRenderTreeLimits(tree, scope.limits);
    if (violation) {
        const message = `tree exceeds ${violation.kind} limit`;
        return {
            tree: errorPlaceholder(scope.pluginId, message),
            own: [],
            ownIslands: [],
            limitExceeded: message,
        };
    }
    return { tree, own: [...state.own], ownIslands: state.ownIslands };
}
function rootNode(value, state) {
    const nodes = childNodes([value], 1, state);
    if (nodes.length === 1 && nodes[0] !== undefined)
        return nodes[0];
    return nodes;
}
function childNodes(values, depth, state) {
    const out = [];
    for (const value of values) {
        if (Array.isArray(value)) {
            out.push(...childNodes(value, depth, state));
            continue;
        }
        const node = childNode(value, depth, state);
        if (node !== undefined)
            out.push(node);
    }
    return out;
}
function childNode(value, depth, state) {
    if (value === null || value === undefined || typeof value === 'boolean' || value === '') {
        return undefined;
    }
    countNode(state);
    if (typeof value === 'string')
        return value;
    if (typeof value === 'number')
        return String(value);
    if (typeof value !== 'object') {
        return errorPlaceholder(state.scope.pluginId, `unsupported ${typeof value} child`);
    }
    return elementNode(value, depth, state);
}
function countNode(state) {
    state.nodes += 1;
    if (state.nodes > state.scope.limits.maxNodes)
        throw new TreeTooLarge('tree exceeds nodes limit');
}
function elementNode(value, depth, state) {
    if (depth > state.scope.limits.maxDepth)
        throw new TreeTooLarge('tree exceeds depth limit');
    if (value.type === 'host')
        return { type: 'host' };
    if (value.type === 'Island')
        return islandNode(value, state);
    return catalogNode(value, depth, state);
}
function catalogNode(value, depth, state) {
    const type = value.type;
    try {
        if (typeof type !== 'string')
            throw new InvalidSubtree('element without a type');
        const props = elementProps(type, value.props, state);
        checkDrawing(type, props.source, state.scope.svgScene);
        const children = Array.isArray(value.children)
            ? childNodes(value.children, depth + 1, state)
            : [];
        const key = value.key;
        return {
            type,
            ...(typeof key === 'string' || typeof key === 'number' ? { key: String(key) } : {}),
            props,
            ...(children.length > 0 ? { children } : {}),
        };
    }
    catch (error) {
        if (!(error instanceof InvalidSubtree))
            throw error;
        return errorPlaceholder(state.scope.pluginId, error.message);
    }
}
/**
 * On vector-scene sites (`svgScene === true`, i.e. `backdrop`), checks `Svg.source` against
 * `checkSvgContract` and refuses the hook's answer with `EXTENSION_SVG_REFUSED` on violation.
 * Non-scene sites (`above-prompt`, `above-prompt-list`, `pane`) skip markup scanning and rely on
 * the prop contract (`svgSourcePropFault` / `createRenderTreeValidator`) plus isolated `<img>`
 * rendering. A `source` that is no string or has an `svgSourcePropFault` breaks the prop contract,
 * which the tree validator answers (`TREE_INVALID` in a test, `invalid-svg` in the window); an
 * oversized one is not scanned either.
 */
function checkDrawing(type, source, svgScene) {
    if (!svgScene || type !== 'Svg' || typeof source !== 'string')
        return;
    if (svgSourcePropFault(source) !== undefined)
        return;
    const result = checkSvgContract(source);
    if (result.ok)
        return;
    const code = 'EXTENSION_SVG_REFUSED';
    const detail = result.detail === undefined ? result.reason : `${result.reason} (${result.detail})`;
    throw new AnswerRefused({
        code,
        message: createExtensionDiagnostic(code, { detail }).message,
        refused: true,
    });
}
/**
 * An `<Island>`: one this realm built gets `plugin` (and enters `ownIslands`); one of another plugin
 * (or, on `above-prompt-list`, this plugin's Step 1 row Island) arriving through `next` keeps its
 * fields, which the main thread checks came from `next`. Anything else becomes a placeholder
 * Island with no `incarnation`, which the renderer draws as a fallback. No Island leaves the Worker
 * with an `incarnation`: only the host issues one.
 */
function islandNode(value, state) {
    const { pluginId } = state.scope;
    const key = typeof value.key === 'string' ? value.key : '';
    if (key.length < 1 || key.length > ISLAND_LIMITS.maxKeyLength)
        return forgedIsland(pluginId, key);
    const props = islandProps(value.props, state);
    if (!props)
        return forgedIsland(pluginId, key);
    const { module } = props;
    if (typeof module !== 'string' || module.length === 0)
        return forgedIsland(pluginId, key);
    if (state.scope.isOwnIsland(value)) {
        state.ownIslands.push({ plugin: pluginId, key, module });
        return { type: 'Island', key, props: { ...props, plugin: pluginId } };
    }
    return passesThrough(props.plugin, state.scope)
        ? { type: 'Island', key, props }
        : forgedIsland(pluginId, key);
}
/** An Island's props as JSON without an `incarnation`; `undefined` when they are no JSON object. */
function islandProps(props, state) {
    try {
        const out = elementProps('Island', props, state);
        delete out.incarnation;
        return out;
    }
    catch (error) {
        if (!(error instanceof InvalidSubtree))
            throw error;
        return undefined;
    }
}
/**
 * An Island this realm did not build keeps its fields only when it is another plugin's, or (on
 * `above-prompt-list`) this plugin's Step 1 row Island arriving through `next`.
 */
function passesThrough(plugin, scope) {
    if (typeof plugin !== 'string' || plugin === '')
        return false;
    return plugin !== scope.pluginId || scope.allowOwnWireHandles === true;
}
function elementProps(type, props, state) {
    if (props === undefined || props === null)
        return {};
    if (typeof props !== 'object')
        throw new InvalidSubtree(`<${type}> props must be an object`);
    const callbacks = callbackProps(type);
    const out = {};
    for (const [name, prop] of Object.entries(props)) {
        if (prop === undefined)
            continue;
        out[name] = callbacks.includes(name)
            ? handleProp(type, name, prop, state)
            : jsonProp(type, name, prop, state);
    }
    return out;
}
function handleProp(type, name, prop, state) {
    if (typeof prop === 'object' && prop !== null) {
        const own = state.scope.resolveHandle(prop);
        if (own !== undefined) {
            state.own.add(own);
            return { plugin: state.scope.pluginId, handle: own };
        }
        // Another plugin's handle, or (on `above-prompt-list`) this plugin's own Step 1 row handle
        // arriving through `next`. It is not this call's `own`: the main thread checks it came from
        // this layer's `next`.
        if (isHandle(prop) &&
            (prop.plugin !== state.scope.pluginId || state.scope.allowOwnWireHandles)) {
            return { plugin: prop.plugin, handle: prop.handle };
        }
    }
    throw new InvalidSubtree(`<${type} ${name}> is not a handle issued by this plugin`);
}
function jsonProp(type, name, prop, state) {
    if (typeof prop === 'object' && prop !== null && state.scope.resolveHandle(prop) !== undefined) {
        throw new InvalidSubtree(`<${type} ${name}> does not take a callback`);
    }
    try {
        const text = JSON.stringify(prop);
        if (text !== undefined)
            return JSON.parse(text);
    }
    catch {
        // Falls through to the subtree fallback below.
    }
    throw new InvalidSubtree(`<${type} ${name}> is not JSON`);
}
//# sourceMappingURL=serialize.js.map