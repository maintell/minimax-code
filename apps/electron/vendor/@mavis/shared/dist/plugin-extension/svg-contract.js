/**
 * The verdict on an `Svg.source`: one function over the characters of the markup, without a DOM, so
 * the runtime refuses a drawing at the Worker exit and the window refuses it before it draws with
 * the same rule, reason and detail. What it accepts the window draws.
 *
 * The rules are `svg-rules.ts`, the reader `svg-xml.ts`. They run in this order and the first one
 * broken is the answer:
 *
 * 1. words that load, embed or run something, over the whole text, comments included;
 * 2. characters and references that could hide one of those words;
 * 3. the markup left to right: well-formed XML, then elements, attributes and CSS off the lists;
 * 4. what takes the whole tree: how much the drawing instantiates.
 *
 * Each step is linear in the length of the source. The length itself is a prop rule, the tree
 * validator's (`invalid-svg`), like the other `Svg` props.
 */
import { SVG_MARKER_NODE_MAX, SVG_NODE_MAX } from './catalog.js';
import { ALLOWED_ELEMENTS, checkAnimation, checkAttribute, checkCss, dropsSvgElement, LOCAL_REFERENCES, refuse, REFUSED_CHARACTER, REFUSED_REFERENCE, REFUSED_WORDS, stripCssComments, SVG_DETAIL_MAX, SVG_NS, XLINK_NS, } from './svg-rules.js';
import { matchAt, SvgReader } from './svg-xml.js';
/** Checks `source` against every rule; the first one it breaks is the answer. */
export function checkSvgContract(source, options = {}) {
    if (source.trim() === '')
        return refuse('empty');
    const refused = checkWords(source) ?? checkCharacters(source);
    if (refused)
        return refused;
    const drawing = new Drawing(options.record === true);
    const verdict = new SvgReader(source, drawing).read() ?? drawing.checkInstances();
    if (verdict)
        return verdict;
    return drawing.tags ? { ok: true, tags: drawing.tags } : { ok: true };
}
/**
 * One element as `namespace|localName` (`''` for no namespace), then a space and each attribute's
 * qualified name as written, in sorted order; namespace declarations are attributes like any other
 * (`xmlns`, `xmlns:p`). A DOM reader writes its elements with this, its attributes from
 * `getAttributeNames()`, to compare them with the `tags` of `checkSvgContract`: reading `Attr`
 * nodes instead costs Chromium a linear search per attribute, quadratic on one element with
 * thousands.
 *
 * What it does not compare is the namespace an attribute's prefix resolves to, nor the URI a
 * declaration binds. Element namespaces are compared resolved, declarations by name, and the rules
 * allow a prefixed attribute on a drawn element only from a fixed set (`xlink:href`, `xml:space`,
 * `xml:lang`, declarations of the SVG and XLink namespaces); in a dropped subtree an attribute is
 * not drawn.
 *
 * `xmlns:xml` is left out: Chromium's parser leaves it out of the DOM. That hides nothing, because
 * any other binding of `xml`, and any other prefix bound to the XML namespace, is refused before.
 */
export function svgTagRecord(namespace, local, attributeNames) {
    const names = attributeNames.filter((name) => name !== 'xmlns:xml').sort();
    return [`${namespace}|${local}`, ...names].join(' ');
}
function checkWords(source) {
    for (const [reason, pattern] of REFUSED_WORDS) {
        const match = pattern.exec(source);
        if (match)
            return refuse(reason, match[0].replace(/^<(?!\?)/u, ''));
    }
    // A URL parser drops tabs and line breaks, so `da<newline>ta:` is the same scheme.
    if (/data:/iu.test(source.replace(/[\t\n\r]/gu, ''))) {
        return refuse('external-reference', 'data:');
    }
    for (const [word, local] of LOCAL_REFERENCES) {
        for (const match of source.matchAll(word)) {
            const after = match.index + match[0].length;
            if (matchAt(local, source, after))
                continue;
            const rest = source.slice(after, after + SVG_DETAIL_MAX).split(/[\s)>]|\/>/u, 1)[0] ?? '';
            return refuse('external-reference', `${match[0]}${rest}`);
        }
    }
    return undefined;
}
function checkCharacters(source) {
    const character = REFUSED_CHARACTER.exec(source);
    if (character) {
        const code = character[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
        return refuse('escape', `U+${code}`);
    }
    const reference = REFUSED_REFERENCE.exec(source);
    return reference ? refuse('escape', reference[0]) : undefined;
}
/** The whitelist over the tags as they are read, and the counts over the tree they make. */
class Drawing {
    /** Elements and non-blank text. */
    nodes = 0;
    rootId = null;
    /** Open elements the window draws, outermost first. */
    stack = [];
    /** How many tags are open in a subtree the window drops. */
    dropped = 0;
    /** The first element carrying each id, as the browser resolves a reference. */
    ids = new Map();
    uses = [];
    markers = [];
    /** Every element read, when the caller asked for them. */
    tags;
    constructor(record) {
        this.tags = record ? [] : undefined;
    }
    open(tag) {
        this.tags?.push(svgTagRecord(tag.namespace, tag.local, tag.attributes.map(({ name }) => name)));
        // The name the browser's XML parser reports a failure under.
        if (tag.name === 'parsererror')
            return refuse('element', tag.name);
        if (this.dropped > 0) {
            this.dropped += 1;
            return undefined;
        }
        const parent = this.stack.at(-1);
        if (!parent && (tag.namespace !== SVG_NS || tag.local !== 'svg')) {
            return refuse('root', tag.local);
        }
        if (!parent)
            this.rootId = attributeOf(tag, '', 'id');
        const facts = {
            name: tag.namespace === SVG_NS ? tag.local : '',
            attributeName: attributeOf(tag, '', 'attributeName'),
            href: attributeOf(tag, '', 'href') ?? attributeOf(tag, XLINK_NS, 'href'),
            parentIsRoot: this.stack.length === 1,
            rootId: this.rootId,
        };
        const refused = this.countNode();
        if (refused)
            return refused;
        if (dropsSvgElement(facts)) {
            this.dropped = 1;
            return undefined;
        }
        return checkTag(tag, facts.name, facts.attributeName) ?? this.enter(tag, facts.href, parent);
    }
    close() {
        if (this.dropped > 0) {
            this.dropped -= 1;
            return;
        }
        const node = this.stack.pop();
        const parent = this.stack.at(-1);
        if (!node || !parent)
            return;
        parent.elements += node.elements + 1;
        parent.holdsUse ||= node.holdsUse || node.name === 'use';
    }
    text(text) {
        if (this.dropped > 0)
            return undefined;
        const style = this.stack.at(-1)?.name === 'style';
        const drawn = style ? stripCssComments(text) : text;
        if (drawn.trim() === '')
            return undefined;
        return this.countNode() ?? (style ? checkCss('style', drawn) : undefined);
    }
    /**
     * `use` reaches only a subtree with no `use` in it — not a `use`, a group holding one, or its own
     * ancestor — so one reference expands exactly once, and each `use` counts what it clones toward
     * `SVG_NODE_MAX` and toward the limit of the `marker` around it. A reference to no element draws
     * nothing and is left alone.
     */
    checkInstances() {
        let instantiated = this.nodes;
        for (const { href, marker } of this.uses) {
            const id = href?.slice(1);
            const target = id === undefined ? undefined : this.ids.get(id);
            if (!target)
                continue;
            if (target.name === 'use' || target.holdsUse)
                return refuse('nested-use', `#${id}`);
            instantiated += target.elements + 1;
            if (marker)
                marker.cloned += target.elements + 1;
        }
        if (instantiated > SVG_NODE_MAX)
            return refuse('too-many-nodes');
        const full = this.markers.some(({ elements, cloned }) => elements + cloned > SVG_MARKER_NODE_MAX);
        return full ? refuse('too-many-nodes', 'marker') : undefined;
    }
    countNode() {
        this.nodes += 1;
        return this.nodes > SVG_NODE_MAX ? refuse('too-many-nodes') : undefined;
    }
    enter(tag, href, parent) {
        const marker = parent?.name === 'marker' ? parent : parent?.marker;
        const name = tag.local;
        const node = { name, marker, href, elements: 0, holdsUse: false, cloned: 0 };
        if (name === 'marker') {
            if (marker)
                return refuse('too-many-nodes', 'nested marker');
            this.markers.push(node);
        }
        if (name === 'use')
            this.uses.push(node);
        const id = attributeOf(tag, '', 'id');
        if (id !== null && !this.ids.has(id))
            this.ids.set(id, node);
        this.stack.push(node);
        return undefined;
    }
}
/** `name` is the local name of an SVG element, `''` for one of another namespace. */
function checkTag(tag, name, attributeName) {
    if (!ALLOWED_ELEMENTS.has(name))
        return refuse('element', tag.local);
    const refused = checkAnimation({ name, attributeName });
    if (refused)
        return refused;
    for (const attribute of tag.attributes) {
        const problem = checkAttribute(attribute);
        if (problem)
            return problem;
    }
    return undefined;
}
function attributeOf(tag, namespace, local) {
    for (const attribute of tag.attributes) {
        if (attribute.namespace === namespace && attribute.local === local)
            return attribute.value;
    }
    return null;
}
//# sourceMappingURL=svg-contract.js.map