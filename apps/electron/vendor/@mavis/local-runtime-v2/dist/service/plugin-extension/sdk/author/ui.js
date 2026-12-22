/**
 * `@minimax/mcode-plugin-extension/ui`: the element catalog. Elements are value imports: the
 * automatic JSX runtime only injects `jsx / jsxs`, so `<Box>` must be imported from here. The realm
 * serves the same names bound to its own handle registrar.
 */
import { defaultElementRuntime } from '../element-runtime.js';
export const { Box, Text, Markdown, Code, Tag, Button, Input, Select, Switch, Spinner, Progress, Link, Svg, Island, createPortal, } = defaultElementRuntime.ui;
/**
 * The elements each site a plugin draws takes, e.g. `SITE_ELEMENTS.pane.includes('Island')`.
 * A plain constant: reading it is no `ctx` call.
 */
export { Icon, ICON_NAMES, SITE_ELEMENTS } from '@mavis/shared/plugin-extension';
//# sourceMappingURL=ui.js.map