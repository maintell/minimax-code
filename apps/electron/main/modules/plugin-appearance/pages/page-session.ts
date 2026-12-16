import { PLUGIN_APPEARANCE_PROTOCOL, createPluginAppearancePageProtocolHandler } from "../protocol";
/**
 * Session of one page slot (spec 3.3): a non-persistent partition that loads nothing but the
 * page's own cache unit. Network, file and every other scheme are cancelled; permissions are
 * denied; downloads are dropped.
 */
export function pageSessionPartition(slot) {
    return `plugin-appearance-${slot}`;
}
/** Only the appearance scheme (and in-page data/blob URLs) may load in a page session. */
export function isAllowedPageRequestUrl(url) {
    return (url.startsWith(`${PLUGIN_APPEARANCE_PROTOCOL}:`) ||
        url.startsWith('data:') ||
        url.startsWith('blob:') ||
        url.startsWith('devtools:'));
}
const forbidden = () => new Response(null, { status: 403 });
export function configurePageSession(session, options) {
    if (!session.protocol.isProtocolHandled(PLUGIN_APPEARANCE_PROTOCOL)) {
        session.protocol.handle(PLUGIN_APPEARANCE_PROTOCOL, createPluginAppearancePageProtocolHandler(options.getCacheRoot, options.resolveScope));
    }
    // Local files are never readable from a page, whatever the request type.
    if (!session.protocol.isProtocolHandled('file'))
        session.protocol.handle('file', forbidden);
    session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        callback({ cancel: !isAllowedPageRequestUrl(details.url) });
    });
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.setDevicePermissionHandler?.(() => false);
    session.setDisplayMediaRequestHandler?.((_request, callback) => callback({}));
    session.on('will-download', (event) => event.preventDefault());
}
