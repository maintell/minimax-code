import { ipcMain } from "electron";
import { GEN_UI_SANDBOX_CHANNELS } from "@mavis/shared/gen-ui-sandbox";
import { browserGuestRegistry } from "../modules/browser/browser-guest-registry.js";
import { installGenUiSandbox, genUiSandboxRegistry, genUiCardExporter } from "../modules/gen-ui-sandbox/index.js";
import { parseGenUiExportRequest } from "../modules/gen-ui-sandbox/export-request.js";
function parseGestureRect(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const candidate = raw;
    const { left, top, right, bottom } = candidate;
    if (typeof left !== 'number' ||
        !Number.isFinite(left) ||
        typeof top !== 'number' ||
        !Number.isFinite(top) ||
        typeof right !== 'number' ||
        !Number.isFinite(right) ||
        typeof bottom !== 'number' ||
        !Number.isFinite(bottom))
        return null;
    return { left, top, right, bottom };
}
function parseGestureContext(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const candidate = raw;
    return {
        rect: parseGestureRect(candidate.rect),
        focused: candidate.focused === true,
    };
}
/** 只有已安装浏览器宿主、且当前文档可信的主窗口能创建沙箱或查询手势。 */
export function setupGenUiSandboxIPC() {
    const uninstall = installGenUiSandbox();
    const requireTrusted = (event) => {
        if (!browserGuestRegistry.isTrusted(event))
            throw new Error('GEN_UI_SANDBOX_UNTRUSTED_HOST');
    };
    ipcMain.handle(GEN_UI_SANDBOX_CHANNELS.create, (event) => {
        requireTrusted(event);
        return genUiSandboxRegistry.create(event.sender);
    });
    ipcMain.handle(GEN_UI_SANDBOX_CHANNELS.consumeGesture, (event, sandboxId, rawContext) => {
        requireTrusted(event);
        return genUiSandboxRegistry.consumeGesture(event.sender, sandboxId, parseGestureContext(rawContext));
    });
    ipcMain.handle(GEN_UI_SANDBOX_CHANNELS.exportCard, (event, raw) => {
        requireTrusted(event);
        const request = parseGenUiExportRequest(raw);
        if (!request)
            return { ok: false, reason: 'failed' };
        return genUiCardExporter.handle(event.sender, request);
    });
    const destroy = (event, sandboxId) => {
        if (browserGuestRegistry.isTrusted(event))
            genUiSandboxRegistry.destroy(event.sender, sandboxId);
    };
    ipcMain.on(GEN_UI_SANDBOX_CHANNELS.destroy, destroy);
    return () => {
        ipcMain.removeHandler(GEN_UI_SANDBOX_CHANNELS.create);
        ipcMain.removeHandler(GEN_UI_SANDBOX_CHANNELS.consumeGesture);
        ipcMain.removeHandler(GEN_UI_SANDBOX_CHANNELS.exportCard);
        ipcMain.removeListener(GEN_UI_SANDBOX_CHANNELS.destroy, destroy);
        uninstall();
    };
}
