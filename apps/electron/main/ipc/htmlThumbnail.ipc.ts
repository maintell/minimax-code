import { ipcMain } from "electron";
import { IPC_CHANNELS } from "../config/constants";
import { HtmlThumbnailService } from "../modules/html-thumbnail";
import { trustedPreviewHost } from "./preview-host-guard";
function validRequestId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 128;
}
function validPathInput(value, maxLength) {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}
export function setupHtmlThumbnailIPC(options = {}) {
    const service = new HtmlThumbnailService(options);
    const inFlight = new Map();
    const trackedSenders = new Set();
    const cancelListener = (event, requestId) => {
        if (!validRequestId(requestId))
            return;
        const key = `${event.sender.id}:${requestId}`;
        const active = inFlight.get(key);
        if (!active)
            return;
        inFlight.delete(key);
        active.controller.abort();
    };
    ipcMain.on(IPC_CHANNELS.HTML_THUMBNAIL_CANCEL, cancelListener);
    ipcMain.handle(IPC_CHANNELS.HTML_THUMBNAIL_CAPTURE, async (event, raw) => {
        if (!trustedPreviewHost(event))
            return null;
        if (!raw || typeof raw !== 'object')
            return null;
        const input = raw;
        if (!validRequestId(input.requestId) ||
            !validPathInput(input.workspaceDir, 4096) ||
            !validPathInput(input.filePath, 1024) ||
            (input.sessionId !== undefined && typeof input.sessionId !== 'string')) {
            return null;
        }
        const senderId = event.sender.id;
        if (!trackedSenders.has(senderId)) {
            trackedSenders.add(senderId);
            event.sender.once('destroyed', () => {
                trackedSenders.delete(senderId);
                for (const [id, entry] of inFlight) {
                    if (entry.senderId === senderId) {
                        inFlight.delete(id);
                        entry.controller.abort();
                    }
                }
            });
        }
        const key = `${senderId}:${input.requestId}`;
        inFlight.get(key)?.controller.abort();
        const controller = new AbortController();
        inFlight.set(key, { senderId, controller });
        try {
            return await service.capture({
                sessionId: input.sessionId,
                workspaceDir: input.workspaceDir,
                filePath: input.filePath,
            }, controller.signal);
        }
        finally {
            if (inFlight.get(key)?.controller === controller) {
                inFlight.delete(key);
            }
        }
    });
    return {
        shutdown: async () => {
            ipcMain.removeHandler(IPC_CHANNELS.HTML_THUMBNAIL_CAPTURE);
            ipcMain.removeListener(IPC_CHANNELS.HTML_THUMBNAIL_CANCEL, cancelListener);
            for (const entry of inFlight.values())
                entry.controller.abort();
            inFlight.clear();
            await service.shutdown();
        },
    };
}
