import { requestUtilityAppearanceList, isUtilityRuntimeReady } from "../local-runtime/utility";
import logger from "../../utils/logger";
import { resolvePluginAppearanceCacheRoot } from "./paths";
import { readPluginAppearanceReducedMotion } from "./reduced-motion";
import { PluginAppearanceService } from "./service";
export { PluginAppearanceService } from "./service";

export { PLUGIN_APPEARANCE_CSP, PLUGIN_APPEARANCE_PROTOCOL, createPluginAppearanceFontProtocolHandler, createPluginAppearancePageProtocolHandler } from "./protocol";

export { resolvePluginAppearanceCacheRoot } from "./paths";

let service = null;
/**
 * Process-wide service. Storage callbacks are passed in by the IPC setup so this module does not
 * depend on the desktop store directly. The runtime has no push channel for plugin appearance,
 * so the service polls `revision` every 3 s while a selection exists (design §2).
 */
export function createPluginAppearanceService(storage) {
    if (service)
        return service;
    service = new PluginAppearanceService({
        ...storage,
        getCacheRoot: () => resolvePluginAppearanceCacheRoot(),
        requestList: (signal) => requestUtilityAppearanceList(signal),
        isRuntimeReady: () => isUtilityRuntimeReady(),
        readReducedMotion: readPluginAppearanceReducedMotion,
        logger: {
            info: (message) => logger.info(message),
            warn: (message) => logger.warn(message),
        },
    });
    return service;
}
