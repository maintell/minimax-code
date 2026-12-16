// The cross-end wire contract between the Extension runtime and the renderer. The author model
// (`ctx`, state, hooks, observe events, function-callback props, JSX and diagnostics) belongs to
// the runtime's `plugin-extension/sdk/`, not here.
export { isHandle, jsonEqual, TREE_LIMITS } from './tree.js';
export { checkRenderTreeLimits } from './tree-limits.js';
export { checkSvgContract, svgTagRecord } from './svg-contract.js';
export { ANIMATION_ELEMENTS, dropsSvgElement, stripCssComments, SVG_NS, XLINK_NS, } from './svg-rules.js';
export { hasUnresolvedXmlEntity, leadingXmlDeclaration, splitXmlQName } from './svg-xml.js';
export { createRenderTreeValidator, svgSourcePropFault } from './tree-validator.js';
export { ELEMENT_CATALOG, ELEMENT_NAMES, isElementName, SVG_MARKER_NODE_MAX, SVG_NODE_MAX, SVG_SIZE_MAX, SVG_SOURCE_MAX, } from './catalog.js';
export * from './tokens.js';
export { resolveProgress } from './progress.js';
export { LINK_HREF_MAX_LENGTH, resolveLinkHref } from './link-href.js';
export { COMFORTABLE_TEXT_CONTRAST, composite, declaredThemeContrast, deriveMode, deriveThemeModes, panelScheme, deriveThemePack, ensureContrast, ensureContrastAcross, getContrastRatio, hexToRgb, hslToHex, MINIMUM_TEXT_CONTRAST, MIN_THEME_ANCHORS, mix, modeMinimumTextContrast, normalizeHex, parseThemeHex, relativeLuminance, REQUIRED_THEME_ANCHORS, rgbToHex, rgbToHsl, splitAlpha, THEME_ANCHOR_NAMES, tuneAnchor, withAlpha, worstTextContrast, } from './theme-derive.js';
export { checkBackdropGlass } from './backdrop-glass.js';
export { ABOVE_PROMPT_LIST_SITE, ABOVE_PROMPT_RENDER_OPTION_FIELDS, ABOVE_PROMPT_SITE, BACKDROP_BLUR_MAX, BACKDROP_DEFAULT_APPEARANCE, BACKDROP_DIM_MAX, BACKDROP_SCENE_MAX, BACKDROP_SITE, createSiteTable, DEFAULT_SITE_TABLE, isAbovePromptRenderOptionField, isAbovePromptSlot, isHostOnlySite, isUiRenderSite, ownedSiteKey, parseOwnedSiteKey, THEME_SITE, THEME_STARTING_CODE, TREE_PROFILE_SPECS, UI_RENDER_EVENT, UI_RENDER_MATCHER_FIELDS, validateAbovePromptRows, } from './sites.js';
export { COMMAND_ARGUMENT_HINT_MAX, COMMAND_ARGS_MAX, COMMAND_DEADLINE_MS, COMMAND_DESCRIPTION_MAX, COMMAND_NAME_MAX, COMMAND_NAME_PATTERN, COMMAND_NAME_SOURCE, COMMAND_OUTCOMES, COMMAND_RUN_CLIENT_TIMEOUT_MS, COMMAND_TEXT_MAX, commandNameKey, commandRunOutcome, composerSkillLabel, isReservedCommandName, parseSlashCommandInput, skillCommandKeys, TOAST_TEXT_MAX, } from './commands.js';
//# sourceMappingURL=index.js.map