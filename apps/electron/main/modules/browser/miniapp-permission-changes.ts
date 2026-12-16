import { IPC_CHANNELS } from "../../config/constants";
import { getMainWindow } from "../../windows/mainWindow";
import { windowManager } from "../../windows/manager";
import { managedMiniAppPopoutHosts } from "./embedded-browser-manager";
function permissionChangeRecipients(change) {
    const recipients = [];
    const host = windowManager.getWindowByType('archon') || getMainWindow();
    if (host && !host.isDestroyed() && !host.webContents.isDestroyed()) {
        recipients.push({
            contents: host.webContents,
            channel: IPC_CHANNELS.MINIAPP_PERMISSIONS_CHANGED,
            notice: change,
        });
    }
    for (const popout of managedMiniAppPopoutHosts(change.pluginId)) {
        if (popout.host.isDestroyed())
            continue;
        recipients.push({
            contents: popout.host,
            channel: IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_CHANGED,
        });
    }
    return recipients;
}
/** Fans one grant change out to every recipient; a recipient that is gone simply misses it. */
export function publishMiniAppPermissionsChange(change) {
    const notice = change.pluginId === undefined ? {} : { pluginId: change.pluginId };
    for (const recipient of permissionChangeRecipients(notice)) {
        if (recipient.notice)
            recipient.contents.send(recipient.channel, recipient.notice);
        else
            recipient.contents.send(recipient.channel);
    }
}
