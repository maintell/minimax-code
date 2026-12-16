import { IPC_CHANNELS } from "../../config/constants";
import { logger } from "../../utils";
import { createPendingDeepLinkSlot } from "./pending-link-slot";
import { isAcceptablePluginName } from "./plugin-try";
export let PLUGIN_MARKETPLACE_ACTION = 'plugin/marketplace';
const slot = createPendingDeepLinkSlot({
    action: PLUGIN_MARKETPLACE_ACTION,
    channel: IPC_CHANNELS.DEEPLINK_TAKE_PLUGIN_MARKETPLACE,
});
export function rememberPluginMarketplaceRequest(action) {
    const name = action.params.name;
    if (!isAcceptablePluginName(name)) {
        logger.warn('[DeepLink] Ignoring plugin/marketplace without a valid plugin name');
        return;
    }
    slot.remember(name);
}
/** Installs the claim IPC (each request is handed out once) and the sign-out drop. */
export function setupPluginMarketplace() {
    slot.setup();
}
