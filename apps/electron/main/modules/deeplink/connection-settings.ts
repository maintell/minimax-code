import { IPC_CHANNELS } from "../../config/constants";
import { isInsideBuild, isDev, isTest, isInternalBuild } from "../../config/env";
import { logger } from "../../utils";
import { createPendingDeepLinkSlot } from "./pending-link-slot";
export let CONNECTION_SETTINGS_ACTION = 'settings/connection';
const slot = createPendingDeepLinkSlot({
    action: CONNECTION_SETTINGS_ACTION,
    channel: IPC_CHANNELS.DEEPLINK_TAKE_CONNECTION_SETTINGS ?? 'deeplink:take-connection-settings',
});
export function isConnectionSettingsDeepLinkBuildAllowed() {
    return !isInsideBuild && Boolean(isDev || isTest || isInternalBuild);
}
export function rememberConnectionSettingsRequest(_action) {
    if (!isConnectionSettingsDeepLinkBuildAllowed()) {
        logger.info('[DeepLink] Ignoring settings/connection outside test/internal builds');
        return;
    }
    slot.remember('this-device');
}
/** Installs the claim IPC (each request is handed out once) and the sign-out drop. */
export function setupConnectionSettings() {
    slot.setup();
}
