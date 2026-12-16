/**
 * Clipboard share-link detection for the main window.
 *
 * On every main-window focus Main first checks the user switch and only then
 * reads the clipboard. Matching happens here; the renderer only ever receives
 * `{code, region, crossRegion}` for a recognized share link, never the raw text.
 */
import { clipboard } from "electron";
import { matchWorkShareUrl } from "@mavis/shared/work-share";
import { DOMAIN_URL, IPC_CHANNELS } from "../../config/constants";
import { isEn, isProd, isStaging } from "../../config/env";
import { getDesktopConfig } from "../../ipc/storage.ipc";
const CURRENT_REGION = isEn ? 'us' : 'cn';
const PRODUCTION_REGION_BY_ORIGIN = {
    'https://share.mcode.cn': 'cn',
    'https://share.mcode.io': 'us',
};
/**
 * Both production origins (`<origin>/s/<code>`) are always recognized so links
 * from the other region can be flagged. Test/dev builds additionally recognize
 * their own main-site path (`${DOMAIN_URL}/minimax-cloud/s/<code>`), attributed
 * to this build's region. Production and staging share the production origins.
 */
const PRODUCTION_LINKS = {
    origins: Object.keys(PRODUCTION_REGION_BY_ORIGIN),
};
const MAIN_SITE_LINKS = !isProd && !isStaging
    ? { origins: [DOMAIN_URL], pathPrefixes: ['/minimax-cloud/s/'] }
    : undefined;
/** Finds a recognized share link in `text`; exported for tests. */
export function matchShareLink(text) {
    const production = matchWorkShareUrl(text, PRODUCTION_LINKS);
    if (production) {
        const region = PRODUCTION_REGION_BY_ORIGIN[production.origin] ?? CURRENT_REGION;
        return { code: production.code, region, crossRegion: region !== CURRENT_REGION };
    }
    const mainSite = MAIN_SITE_LINKS && matchWorkShareUrl(text, MAIN_SITE_LINKS);
    return mainSite ? { code: mainSite.code, region: CURRENT_REGION, crossRegion: false } : null;
}
/**
 * Per-window state. Account switches go through the login window and create a new
 * main window, so a link the previous account saw (e.g. its own share) is offered
 * again to the next account; "already prompted" is remembered by the renderer.
 */
const windowStates = new WeakMap();
export function attachShareLinkClipboardDetection(window) {
    const contents = window.webContents;
    const state = { lastCode: null, pending: null };
    windowStates.set(contents, state);
    window.on('focus', () => {
        if (!getDesktopConfig().shareLinkClipboardDetectionEnabled)
            return;
        let text;
        try {
            text = clipboard.readText();
        }
        catch {
            return;
        }
        const detected = matchShareLink(text);
        if (!detected || detected.code === state.lastCode)
            return;
        if (window.isDestroyed() || contents.isDestroyed())
            return;
        state.lastCode = detected.code;
        state.pending = detected;
        contents.send(IPC_CHANNELS.SHARE_LINK_DETECTED, detected);
    });
}
/** Returns and clears the window's latest undelivered detection. */
export function consumePendingShareLinkDetection(contents) {
    const state = windowStates.get(contents);
    if (!state?.pending)
        return null;
    const { pending } = state;
    state.pending = null;
    return pending;
}
