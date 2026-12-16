import { systemPreferences } from "electron";
import { pluginAppearanceForcedReducedMotion } from "./startup-fault";
/**
 * System "reduce motion" as plugin appearance sees it: the page bridge (spec 3.4.3) and the
 * plugin video wallpaper (spec 2.14) read this one source.
 */
export function readPluginAppearanceReducedMotion() {
    // Verify G11 test switch; ignored in production builds.
    if (pluginAppearanceForcedReducedMotion())
        return true;
    try {
        return systemPreferences.getAnimationSettings().prefersReducedMotion === true;
    }
    catch {
        return false;
    }
}
