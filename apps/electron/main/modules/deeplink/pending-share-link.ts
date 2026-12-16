/**
 * Latest `share` deep link waiting for the renderer.
 *
 * Push events sent while the app is cold-starting or showing the login window
 * never reach the main renderer, so Main keeps the newest code for 10 minutes
 * and the renderer pulls it once after mount / login.
 */
export let PENDING_SHARE_LINK_TTL_MS = 10 * 60 * 1000;
let pendingShareLink = null;
/** Replaces any earlier pending link; callers pass an already-normalized code. */
export function setPendingShareLink(code, receivedAtMs = Date.now()) {
    pendingShareLink = { code, receivedAtMs };
}
/** Returns the pending code once and clears it; links older than the TTL are dropped. */
export function consumePendingShareLink(nowMs = Date.now()) {
    const pending = pendingShareLink;
    pendingShareLink = null;
    if (!pending || nowMs - pending.receivedAtMs > PENDING_SHARE_LINK_TTL_MS)
        return null;
    return { code: pending.code };
}
