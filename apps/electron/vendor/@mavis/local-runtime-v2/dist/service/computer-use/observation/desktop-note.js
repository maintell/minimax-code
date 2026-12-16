/** Observations of the Windows background desktop, which the user cannot see without taking over. */
const SHADOW_OBSERVATIONS = {
    computer_app_state: true,
    computer_desktop_state: true,
};
/** Sign-in and verification belong to the user: tell the model how to hand the desktop over. */
const SHADOW_DESKTOP_HANDOFF = 'Background desktop, not visible to the user. On a sign-in, QR code, verification code, password or other human check: stop, do not work around it (no other app, CLI, API or account), tell the user briefly why, end your reply with <genui-computer-takeover reason="short reason in the user\'s language" /> on its own line and wait. Observe again after the user hands it back.';
/**
 * Many apps allow one running copy per user: one on the background desktop can block the user's own.
 * @internal Exported only for focused tests.
 */
export const SHADOW_DESKTOP_LAUNCHED = 'This app is now running on the background desktop. Until it closes there (the background desktop closes after it sits idle for a while), the user may be unable to open the same app on their own desktop. When you report back, mention this to the user in plain words.';
/**
 * The note a successful result leads with: working on the background desktop, or why this runs
 * on the user's own desktop instead.
 */
export function resultNote(name, record, unresolved) {
    const shadowNote = shadowDesktopNote(name, record, unresolved);
    if (shadowNote)
        return { shadowDesktop: true, note: shadowNote };
    const fallback = hostDesktopFallbackReason(name, record);
    return fallback
        ? {
            hostDesktopFallback: fallback,
            note: hostDesktopFallbackNote(fallback, hostDesktopFallbackWords(record)),
        }
        : undefined;
}
/** The note a successful background desktop result leads with, in its text and its PTC data. */
function shadowDesktopNote(name, record, unresolved) {
    // A failed observation (including an unresolved window) gives no reason to ask for a takeover.
    if (record?.shadowDesktop !== true || record.isError === true || unresolved)
        return undefined;
    if (name === 'computer_app_launch')
        return SHADOW_DESKTOP_LAUNCHED;
    return SHADOW_OBSERVATIONS[name] ? SHADOW_DESKTOP_HANDOFF : undefined;
}
/**
 * Computer Use flags, once per reason in each conversation, the first successful observation that
 * runs on the user's own desktop although the background desktop was meant to be used.
 */
function hostDesktopFallbackReason(name, record) {
    const reason = record?.hostDesktopFallback;
    if (!SHADOW_OBSERVATIONS[name] || record?.isError === true)
        return undefined;
    return typeof reason === 'string' && /^shadow_[a-z0-9_]+$/.test(reason) ? reason : undefined;
}
/**
 * Computer Use's own plain words for the reason; it owns the reasons, so a new one needs no words
 * here. Only one short plain line is passed on: never markup or a second instruction.
 */
function hostDesktopFallbackWords(record) {
    const words = record?.hostDesktopFallbackWords;
    return typeof words === 'string' &&
        words.length > 0 &&
        words.length <= 200 &&
        !/[<>\r\n]/.test(words)
        ? words
        : undefined;
}
/**
 * Tells the model once why this runs on the user's own desktop, and offers the user to turn the
 * background desktop on when that is what is missing.
 * @internal Exported only for focused tests.
 */
export function hostDesktopFallbackNote(reason, words) {
    const why = words ?? 'the background desktop could not start this time';
    const note = `This runs on the user's own desktop because ${why} (code ${reason}), so Computer Use moves their mouse and windows. Tell the user this once, briefly and in plain words, then go on with the task.`;
    if (reason === 'shadow_not_enabled')
        return `${note} End your final reply with <genui-computer-desktop-setup mode="notice" /> on its own line: it lets the user turn the background desktop on for later tasks.`;
    if (reason === 'shadow_credentials_required' || reason === 'shadow_credentials_rejected') {
        const tagReason = reason === 'shadow_credentials_rejected' ? 'credentials_rejected' : 'credentials_required';
        return `${note} End your final reply with <genui-computer-desktop-setup mode="notice" reason="${tagReason}" /> on its own line: it lets the user save their Windows account password for the background desktop for later tasks.`;
    }
    return note;
}
//# sourceMappingURL=desktop-note.js.map