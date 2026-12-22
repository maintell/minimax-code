/**
 * Element factory shared by `/ui` element functions and the JSX runtime, so
 * `Box({ children: [Text({ children: 'hi' })] })` and `<Box><Text>hi</Text></Box>` produce the
 * same plain tree. No React, no DOM, no zod: this code runs inside the extension realm.
 */
import { cloneIslandPlainJson, ELEMENT_CATALOG, isElementName, ISLAND_LIMITS, } from '@mavis/shared/plugin-extension';
const RESERVED_PORTAL_ANCHOR_SCOPE = '@portal-anchor';
/**
 * Builds an isolated set of element functions and JSX factories bound to one registrar. The host
 * creates one per realm and serves `/ui` and `/jsx-runtime` from the same instance.
 */
export function createElementRuntime(registrar, islands) {
    const createElement = (name, props, explicitKey) => {
        if (name === 'Island')
            return createIsland(props, explicitKey, islands);
        const wireProps = {};
        let key = explicitKey;
        let children;
        for (const [prop, value] of Object.entries(props ?? {})) {
            if (prop === 'children') {
                children = value;
            }
            else if (prop === 'key') {
                if (key === undefined || key === null)
                    key = value;
            }
            else if (value !== undefined) {
                wireProps[prop] = serializeProp(name, prop, value, registrar);
            }
        }
        const nodes = normalizeChildren(children);
        validateChildren(name, nodes);
        return {
            type: name,
            ...elementKey(key),
            props: wireProps,
            ...(nodes.length > 0 ? { children: nodes } : {}),
        };
    };
    const element = (name) => (props) => createElement(name, props);
    const portalWrap = (nodes, target, preserveContainer = false) => {
        if (nodes.length === 0)
            return null;
        if (!preserveContainer && nodes.length === 1) {
            const [only] = nodes;
            if (typeof only === 'object' &&
                only !== null &&
                only.type !== 'host' &&
                // Island ownership is tied to the original node, and its holder has no portal prop.
                only.type !== 'Island' &&
                isElementName(only.type) &&
                only.props.portal === undefined) {
                return { ...only, props: { ...only.props, portal: target } };
            }
        }
        return createElement('Box', { portal: target, children: nodes });
    };
    const createPortal = (children, anchor) => {
        const preserveContainer = Array.isArray(children);
        const normalizedChildren = normalizeChildren(children);
        if (anchor === undefined || anchor === 'site') {
            return portalWrap(normalizedChildren, anchor === 'site' ? 'site' : true, preserveContainer);
        }
        const normalizedAnchor = normalizeChildren(anchor);
        if (normalizedAnchor.length === 0) {
            return portalWrap(normalizedChildren, true, preserveContainer);
        }
        const portalled = portalWrap(normalizedChildren, true, preserveContainer);
        return {
            type: 'Box',
            props: {
                direction: 'row',
                align: 'center',
                scope: RESERVED_PORTAL_ANCHOR_SCOPE,
            },
            children: portalled ? [...normalizedAnchor, portalled] : normalizedAnchor,
        };
    };
    const ui = Object.freeze({
        Box: element('Box'),
        Text: element('Text'),
        Markdown: element('Markdown'),
        Code: element('Code'),
        Tag: element('Tag'),
        Button: element('Button'),
        Input: element('Input'),
        Select: element('Select'),
        Switch: element('Switch'),
        Spinner: element('Spinner'),
        Progress: element('Progress'),
        Link: element('Link'),
        Svg: element('Svg'),
        Island: element('Island'),
        createPortal,
    });
    const Fragment = (props) => normalizeChildren(props.children);
    const jsx = (type, props, key) => {
        if (typeof type === 'string') {
            if (!isElementName(type))
                throw new TypeError(`Unknown element <${type}>`);
            return createElement(type, props, key);
        }
        if (typeof type !== 'function')
            throw new TypeError('JSX element type must be a function');
        const merged = key === undefined ? (props ?? {}) : { ...props, key };
        return type(merged);
    };
    return Object.freeze({ ui, jsx, jsxs: jsx, Fragment });
}
/**
 * An `<Island>` node: its `key` is checked before any coercion (a string of 1..256 characters), its
 * `props` copied as plain JSON within the Island budget, and the frozen node stamped as this
 * realm's own. The host adds `plugin` at the Worker exit and `incarnation` when it publishes.
 */
function createIsland(props, explicitKey, islands) {
    const source = (props ?? {});
    const key = islandKey(explicitKey ?? source.key);
    const wireProps = {};
    for (const [prop, value] of Object.entries(source)) {
        if (prop === 'key' || value === undefined)
            continue;
        if (prop === 'children') {
            if (normalizeChildren(value).length > 0) {
                throw new TypeError('<Island> does not take children');
            }
            continue;
        }
        if (typeof value === 'function') {
            throw new TypeError(`<Island> does not accept a function for "${prop}"`);
        }
        wireProps[prop] = prop === 'props' ? islandSurfaceProps(key, value) : value;
    }
    const node = deepFreezeIsland({ type: 'Island', key, props: wireProps });
    islands?.stamp(node);
    return node;
}
function islandKey(key) {
    if (typeof key !== 'string' || key.length < 1 || key.length > ISLAND_LIMITS.maxKeyLength) {
        throw new TypeError('<Island> requires a non-empty string key');
    }
    return key;
}
/** `<Island props>`: a plain JSON object within the Island props budget, copied. */
function islandSurfaceProps(key, value) {
    const copy = cloneIslandPlainJson(value, ISLAND_LIMITS.maxPropsValues, ISLAND_LIMITS.maxPropsDepth, ISLAND_LIMITS.maxPropsChars);
    const copied = copy.ok ? copy.value : undefined;
    if (typeof copied !== 'object' || copied === null || Array.isArray(copied)) {
        throw new TypeError(`<Island key="${key}"> props must be a plain JSON object within ${ISLAND_LIMITS.maxPropsValues} values, depth ${ISLAND_LIMITS.maxPropsDepth} and ${ISLAND_LIMITS.maxPropsChars} characters`);
    }
    return copied;
}
function deepFreezeIsland(node) {
    const freeze = (value) => {
        if (typeof value !== 'object' || value === null || Object.isFrozen(value))
            return;
        Object.freeze(value);
        for (const child of Object.values(value))
            freeze(child);
    };
    freeze(node);
    return node;
}
/** Flattens arrays and fragments, drops `null / undefined / boolean / ''`, stringifies numbers. */
function normalizeChildren(value) {
    const out = [];
    const visit = (child) => {
        if (emptyChild(child))
            return;
        if (Array.isArray(child)) {
            for (const item of child)
                visit(item);
            return;
        }
        if (typeof child === 'string') {
            out.push(child);
        }
        else if (typeof child === 'number') {
            out.push(String(child));
        }
        else if (typeof child === 'object' &&
            typeof child.type === 'string') {
            out.push(child);
        }
        else {
            throw new TypeError(`Unsupported child of type ${typeof child}; render elements or text`);
        }
    };
    visit(value);
    return out;
}
/**
 * The author-facing `/ui` and `/jsx-runtime` values outside a realm: they build trees, and a
 * callback prop throws because only the host's realm runtime can register it.
 */
export const defaultElementRuntime = createElementRuntime();
function elementKey(key) {
    return key === undefined || key === null ? {} : { key: String(key) };
}
function validateChildren(name, nodes) {
    const spec = ELEMENT_CATALOG[name];
    if (nodes.length > 0 && spec.children === 'none')
        throw new TypeError(`<${name}> does not take children`);
    if (spec.children === 'text' && nodes.some((node) => typeof node !== 'string'))
        throw new TypeError(`<${name}> children must be text`);
}
function emptyChild(child) {
    return child === null || child === undefined || typeof child === 'boolean' || child === '';
}
function assertNotReservedScope(name, prop, value) {
    if ((name === 'Box' && prop === 'scope' && value === RESERVED_PORTAL_ANCHOR_SCOPE) ||
        (prop === 'hover' &&
            typeof value === 'object' &&
            value !== null &&
            value.scope === RESERVED_PORTAL_ANCHOR_SCOPE)) {
        throw new Error(`Scope "${RESERVED_PORTAL_ANCHOR_SCOPE}" is reserved for createPortal`);
    }
}
function serializeProp(name, prop, value, registrar) {
    assertNotReservedScope(name, prop, value);
    if (typeof value !== 'function')
        return value;
    if (!ELEMENT_CATALOG[name].callbacks.includes(prop)) {
        throw new TypeError(`<${name}> does not accept a function for "${prop}"`);
    }
    if (!registrar) {
        throw new Error(`Cannot serialize <${name} ${prop}>: no HandleRegistrar is installed; callbacks only work inside the extension host`);
    }
    return registrar.register(value, { element: name, prop });
}
//# sourceMappingURL=element-runtime.js.map