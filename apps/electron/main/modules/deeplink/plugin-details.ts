import { logger } from "../../utils";
import { pluginDetailsLinks } from "../plugin-appearance/details-link";
import { isAcceptablePluginName } from "./plugin-try";
export let PLUGIN_DETAILS_ACTION = 'plugin/details';
export function rememberPluginDetailsRequest(action) {
    const name = action.params.name;
    if (!isAcceptablePluginName(name)) {
        logger.warn('[DeepLink] Ignoring plugin/details without a valid plugin name');
        return;
    }
    pluginDetailsLinks.request(name);
    logger.info('[DeepLink] Queued plugin/details request');
}
