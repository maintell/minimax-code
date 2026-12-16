import { IPC_CHANNELS } from "../../config/constants";
import { logger } from "../../utils";
import { createPendingDeepLinkSlot } from "./pending-link-slot";
export let PLUGIN_TRY_ACTION = 'plugin/try';
/** The install contract accepts a plugin name of up to 80 characters. */
const MAX_PLUGIN_NAME_LENGTH = 80;
/** The same name shape the Runtime accepts: lowercase, separators between words. */
const PLUGIN_NAME_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const slot = createPendingDeepLinkSlot({
    action: PLUGIN_TRY_ACTION,
    channel: IPC_CHANNELS.DEEPLINK_TAKE_PLUGIN_TRY,
});
export function isAcceptablePluginName(name) {
    return (typeof name === 'string' && name.length <= MAX_PLUGIN_NAME_LENGTH && PLUGIN_NAME_RE.test(name));
}
export function rememberPluginTryRequest(action) {
    const name = action.params.name;
    if (!isAcceptablePluginName(name)) {
        logger.warn('[DeepLink] Ignoring plugin/try without a valid plugin name');
        return;
    }
    slot.remember(name);
}
/** Installs the claim IPC (each request is handed out once) and the sign-out drop. */
export function setupPluginTry() {
    slot.setup();
}
