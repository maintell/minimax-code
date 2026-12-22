/**
 * Element catalog (two.md §6): fourteen elements, all in the core tier. Only leaf elements take
 * callbacks; `Box` has no callback prop and clickable rows use `Button` with `variant="plain"`.
 * `Island` embeds a plugin-local surface whose own tree uses `ISLAND_INNER_ELEMENTS`.
 *
 * This is the wire side of the catalog: element metadata, presentation fields and `Handle`-typed
 * props as the renderer receives them. Author props with `ctx` callbacks and JSX belong to the
 * Extension runtime (`local-runtime-v2` `plugin-extension/sdk/contracts/`).
 */
export const ELEMENT_NAMES = [
    'Box',
    'Text',
    'Markdown',
    'Code',
    'Tag',
    'Button',
    'Input',
    'Select',
    'Switch',
    'Spinner',
    'Progress',
    'Link',
    'Svg',
    'Island',
];
export const ISLAND_INNER_ELEMENTS = Object.freeze(ELEMENT_NAMES.filter((name) => name !== 'Island'));
export const ELEMENT_CATALOG = Object.freeze({
    Box: { callbacks: [], children: 'nodes' },
    Text: { callbacks: [], children: 'text' },
    Markdown: { callbacks: [], children: 'none' },
    Code: { callbacks: [], children: 'none' },
    Tag: { callbacks: [], children: 'none' },
    Button: { callbacks: ['onPress'], children: 'none' },
    Input: { callbacks: ['onInput', 'onSubmit'], children: 'none' },
    Select: { callbacks: ['onSelect'], children: 'none' },
    Switch: { callbacks: ['onChange'], children: 'none' },
    Spinner: { callbacks: [], children: 'none' },
    Progress: { callbacks: [], children: 'none' },
    Link: { callbacks: [], children: 'text' },
    Svg: { callbacks: [], children: 'none' },
    Island: { callbacks: [], children: 'none' },
});
export function isElementName(value) {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ELEMENT_CATALOG, value);
}
/**
 * The most markup one `Svg` may carry, counted as JS `String.length` (UTF-16 code units). It is the
 * `Svg.source` cap of its own, not the text cap other props share, and the tree validator's alone
 * (the author test's and the renderer's), so a drawing is never accepted on one side and refused on
 * the other. The tree's byte cap still applies to the tree as a whole, at the Worker exit too.
 */
export const SVG_SOURCE_MAX = 131_072;
/** The largest `Svg.width` / `Svg.height`, in CSS pixels. */
export const SVG_SIZE_MAX = 4096;
/**
 * Nodes one drawing may hold: its elements and non-blank text nodes plus the elements every `use`
 * clones. With `use` reaching only a subtree free of `use` (depth one), this bounds what the image
 * instantiates, not only what the author wrote.
 */
export const SVG_NODE_MAX = 5_000;
/**
 * Elements one `marker` may hold, counting what every `use` in it clones. A marker is drawn once per
 * vertex of each path that names it, which `SVG_NODE_MAX` does not see.
 */
export const SVG_MARKER_NODE_MAX = 16;
/** The upper bound of a numeric `Island.width` / `Island.height`, in character cells. */
export const ISLAND_SIZE_MAX = 10_000;
//# sourceMappingURL=catalog.js.map