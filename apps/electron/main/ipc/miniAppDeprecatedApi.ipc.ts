import { ipcMain } from "electron";
import { isMiniAppDeprecationId } from "@mavis/shared/miniapp-surface";
import { IPC_CHANNELS } from "../config/constants.js";
import { getEmbeddedBrowserManager } from "../modules/browser/embedded-browser-manager.js";
import { createMiniAppDeprecatedApiReporter } from "../modules/observability/miniapp-deprecated-api.js";
import { enqueueElectronObservabilityEvent } from "../modules/observability/outbox.js";
/** The app is named from Electron's sender; the page body contributes only the deprecation id. */
export function setupMiniAppDeprecatedApiIPC() {
    const report = createMiniAppDeprecatedApiReporter({ enqueue: enqueueElectronObservabilityEvent });
    const listener = (event, value) => {
        // Reporting must never surface as an error in Main.
        try {
            const id = typeof value === 'object' && value !== null ? value.id : undefined;
            if (!isMiniAppDeprecationId(id))
                return;
            const pluginId = getEmbeddedBrowserManager().miniAppPluginIdOf(event.sender, event.senderFrame);
            if (!pluginId)
                return;
            report({ pluginId, deprecationId: id });
        }
        catch {
            // Dropped on purpose: a lost notice only costs one analytics line.
        }
    };
    ipcMain.on(IPC_CHANNELS.MINIAPP_DEPRECATED_API, listener);
    return () => {
        ipcMain.removeListener(IPC_CHANNELS.MINIAPP_DEPRECATED_API, listener);
    };
}
