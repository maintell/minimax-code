/**
 * Shared plugin / skill link IPC.
 */
import { ipcMain } from "electron";
import { IPC_CHANNELS } from "../config/constants";
import { consumePendingShareLink } from "../modules/deeplink/pending-share-link";
import { consumePendingShareLinkDetection } from "../modules/share-link/clipboard-detection";
export function setupShareLinkIPC() {
    ipcMain.handle(IPC_CHANNELS.DEEPLINK_CONSUME_PENDING_SHARE, () => consumePendingShareLink());
    ipcMain.handle(IPC_CHANNELS.SHARE_LINK_CONSUME_PENDING_DETECTION, (event) => consumePendingShareLinkDetection(event.sender));
}
