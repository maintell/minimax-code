import { HTML_THUMBNAIL_PROTOCOL, parseHtmlThumbnailUrl, createHtmlThumbnailProtocolHandler } from "./protocol";
/**
 * Only the active capability lease scheme and in-memory data/blob/about:blank URLs may load.
 * Network schemes (http/https/ws/wss) and file:// are unconditionally cancelled so untrusted
 * AI-generated HTML in a thumbnail pass has the exact same offline isolation as WorkspaceHtmlFrame.
 */
export function evaluateBeforeHtmlThumbnailRequest(details, active) {
    const { url } = details;
    if (url === 'about:blank' || url.startsWith('data:') || url.startsWith('blob:')) {
        return { cancel: false };
    }
    if (!active)
        return { cancel: true };
    if (url.startsWith(`${HTML_THUMBNAIL_PROTOCOL}:`)) {
        const parsed = parseHtmlThumbnailUrl(url);
        return { cancel: !parsed || parsed.token !== active.lease.token };
    }
    return { cancel: true };
}
const forbiddenResponse = () => new Response(null, { status: 403 });
export function configureHtmlThumbnailSession(targetSession, getActiveContext) {
    if (!targetSession.protocol.isProtocolHandled(HTML_THUMBNAIL_PROTOCOL)) {
        targetSession.protocol.handle(HTML_THUMBNAIL_PROTOCOL, createHtmlThumbnailProtocolHandler((token) => {
            const active = getActiveContext();
            return active?.lease.token === token ? active.lease : undefined;
        }));
    }
    if (!targetSession.protocol.isProtocolHandled('file')) {
        targetSession.protocol.handle('file', forbiddenResponse);
    }
    targetSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        callback(evaluateBeforeHtmlThumbnailRequest(details, getActiveContext()));
    });
    targetSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    targetSession.setPermissionCheckHandler(() => false);
    targetSession.setDevicePermissionHandler?.(() => false);
    targetSession.setDisplayMediaRequestHandler?.((_request, callback) => callback({}));
    targetSession.on('will-download', (event) => event.preventDefault());
}
