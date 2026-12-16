import { logger } from "../../utils";
import { pluginBootLinks } from "../plugin-appearance/boot-link";
import { isAcceptablePluginName } from "./plugin-try";
export let PLUGIN_BOOT_ACTION = 'plugin/boot';
export function rememberPluginBootRequest(action) {
    const name = action.params.name;
    if (!isAcceptablePluginName(name)) {
        logger.warn('[DeepLink] Ignoring plugin/boot without a valid plugin name');
        return;
    }
    pluginBootLinks.request(name);
    logger.info('[DeepLink] Queued plugin/boot request');
}
