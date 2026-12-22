import { ipcMain } from "electron";
import { parseMiniAppPermissionSubmitRequest, parseMiniAppPermissionList } from "@mavis/shared/miniapp-surface";
import { IPC_CHANNELS } from "../config/constants.js";
import { LOCALE } from "../config/env.js";
import { getEmbeddedBrowserManager, subscribeManagedMiniAppAttention } from "../modules/browser/embedded-browser-manager.js";
import { requestUtilityMiniApp, submitUtilityMiniAppPermissions } from "../modules/local-runtime/utility";
import { getDesktopConfig } from "./storage.ipc.js";
function sameTarget(a, b) {
    return (a !== null &&
        a.pluginId === b.pluginId &&
        a.anchorKey === b.anchorKey &&
        (a.runId ?? '') === (b.runId ?? ''));
}
/**
 * `window.miniAppPopoutChecklistAPI` in a pop-out window's host document. The Mini App is the
 * one that window shows, resolved from the sender; nothing in the message names it. Every
 * failure answers `null`: the host document then shows nothing (read) or its own error (submit).
 */
export function setupMiniAppPopoutChecklistIPC() {
    const resolve = (event) => {
        const manager = getEmbeddedBrowserManager();
        const target = manager.miniAppOfPopoutHost(event.sender, event.senderFrame);
        if (!target)
            return null;
        const runId = manager
            .miniAppPopoutHosts(target.pluginId)
            .find(({ host }) => host === event.sender)?.runId;
        return runId === undefined ? target : { ...target, runId };
    };
    ipcMain.handle(IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_READ, async (event) => {
        const target = resolve(event);
        if (!target)
            return null;
        const state = await checklistState(target, () => requestUtilityMiniApp('permissions.list', target.pluginId));
        return sameTarget(resolve(event), target) ? state : null;
    });
    ipcMain.handle(IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_SUBMIT, async (event, choices) => {
        const target = resolve(event);
        const request = target
            ? parseMiniAppPermissionSubmitRequest({ pluginId: target.pluginId, choices })
            : null;
        if (!target || !request)
            return null;
        const state = await checklistState(target, () => submitUtilityMiniAppPermissions(request));
        if (!state)
            return null;
        const current = resolve(event);
        if (sameTarget(current, target))
            return state;
        const active = current?.pluginId === target.pluginId ? current : target;
        return {
            ...state,
            pluginName: active.pluginName,
            anchorKey: active.anchorKey,
            pending: [],
        };
    });
    const onOpen = (event, open) => {
        if (typeof open !== 'boolean' || !resolve(event))
            return;
        getEmbeddedBrowserManager().setMiniAppPopoutChecklistOpen(event.sender, event.senderFrame, open);
    };
    ipcMain.on(IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_OPEN, onOpen);
    const stopWatchingRuns = watchPopoutRuns();
    return () => {
        stopWatchingRuns();
        ipcMain.removeHandler(IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_READ);
        ipcMain.removeHandler(IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_SUBMIT);
        ipcMain.removeListener(IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_OPEN, onOpen);
    };
}
/**
 * The permissions the window asks the user about, in list order, from the list `request` resolves
 * with: asked by the Host, not chosen yet, and with a call of the Mini App waiting for the answer.
 */
async function checklistState(target, request) {
    let result;
    try {
        result = await request();
    }
    catch {
        return null;
    }
    const list = result && typeof result === 'object' && 'permissions' in result
        ? parseMiniAppPermissionList(result.permissions)
        : null;
    if (!list || list.pluginId !== target.pluginId)
        return null;
    return {
        pluginName: target.pluginName,
        anchorKey: target.anchorKey,
        language: getDesktopConfig().language ?? LOCALE,
        pending: list.items
            .filter((item) => item.prompt === 'checklist' && item.state === 'ask' && item.requested)
            .map((item) => item.id),
    };
}
/**
 * A pop-out host document is told to read again whenever the page it shows may have changed
 * without the document reloading:
 * - a new run (republish, update and restart) reloads the page in the same document and may
 *   declare other permissions;
 * - a page that slept and woke comes back into the same document, possibly in the same run, and
 *   missed every permission notice while it had no live page (only live pages are recipients).
 * Every Mini App open, sleep and close ends with an attention notice. Each notice compares the
 * pop-out hosts with a live page against the previous notice: a host that was absent (asleep, or
 * a window just created, which also reads when it mounts) or whose run changed is told.
 */
function watchPopoutRuns() {
    const seenRuns = new Map();
    let present = new Set();
    const unsubscribe = subscribeManagedMiniAppAttention(() => {
        const previous = present;
        present = new Set();
        for (const { host, runId } of getEmbeddedBrowserManager().miniAppPopoutHosts()) {
            if (host.isDestroyed())
                continue;
            const seen = seenRuns.get(host);
            if (seen === undefined) {
                host.once('destroyed', () => {
                    seenRuns.delete(host);
                    present.delete(host);
                });
            }
            seenRuns.set(host, runId);
            present.add(host);
            if (!previous.has(host) || seen !== runId) {
                host.send(IPC_CHANNELS.MINIAPP_POPOUT_CHECKLIST_CHANGED);
            }
        }
    });
    return () => {
        unsubscribe();
        seenRuns.clear();
        present.clear();
    };
}
