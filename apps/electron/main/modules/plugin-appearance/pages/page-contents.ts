import { PAGE_SLOT_ARGUMENT_PREFIX } from "./contract";
import { pageSessionPartition } from "./page-session";
export function pageWebPreferences(slot, preloadPath) {
    return {
        partition: pageSessionPartition(slot),
        preload: preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        safeDialogs: true,
        disableDialogs: true,
        backgroundThrottling: false,
        additionalArguments: [`${PAGE_SLOT_ARGUMENT_PREFIX}${slot}`],
    };
}
/** No navigation away from the entry, no new windows, no webviews (spec 3.3.3). */
export function hardenPageContents(contents) {
    const prevent = (event) => event.preventDefault();
    contents.on('will-navigate', prevent);
    contents.on('will-redirect', prevent);
    contents.on('will-attach-webview', prevent);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}
/**
 * A captured frame shows content when sampled pixels are not all identical; an empty, fully
 * transparent or single-colour page has not drawn its first frame.
 */
export function hasPaintedContent(bitmap, width, height) {
    if (width <= 0 || height <= 0 || bitmap.length < 4)
        return false;
    const pixels = Math.min(width * height, Math.floor(bitmap.length / 4));
    const step = Math.max(1, Math.floor(pixels / 4096));
    const [b0, g0, r0, a0] = [bitmap[0], bitmap[1], bitmap[2], bitmap[3]];
    for (let index = step; index < pixels; index += step) {
        const offset = index * 4;
        if (bitmap[offset] !== b0 ||
            bitmap[offset + 1] !== g0 ||
            bitmap[offset + 2] !== r0 ||
            bitmap[offset + 3] !== a0) {
            return true;
        }
    }
    return false;
}
/**
 * Polls captures from `start()` (call it when the document is ready) until content shows up or
 * the timeout passes (spec 3.6.1: 3 s). Returns a disposer.
 */
export function createFirstFrameWatch(options) {
    const timeoutMs = options.timeoutMs ?? 3000;
    const intervalMs = options.intervalMs ?? 250;
    const schedule = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
    const cancel = options.clearTimeout ?? ((handle) => clearTimeout(handle));
    const now = options.now ?? Date.now;
    let handle = null;
    let done = false;
    let deadline = 0;
    const finish = (frame) => {
        if (done)
            return;
        done = true;
        if (handle !== null)
            cancel(handle);
        handle = null;
        if (frame)
            options.onPainted(frame);
        else
            options.onMissing();
    };
    const tick = async () => {
        handle = null;
        if (done)
            return;
        let frame = null;
        try {
            frame = await options.capture();
        }
        catch {
            frame = null;
        }
        if (done)
            return;
        if (frame && hasPaintedContent(frame.bitmap, frame.width, frame.height)) {
            finish(frame);
            return;
        }
        if (now() >= deadline) {
            finish(null);
            return;
        }
        handle = schedule(() => void tick(), intervalMs);
    };
    return {
        start() {
            if (done || deadline !== 0)
                return;
            deadline = now() + timeoutMs;
            handle = schedule(() => void tick(), Math.min(intervalMs, timeoutMs));
        },
        dispose() {
            done = true;
            if (handle !== null)
                cancel(handle);
            handle = null;
        },
    };
}
/** Downscaled capture of a page for `createFirstFrameWatch`. */
export async function captureContents(contents) {
    if (contents.isDestroyed())
        return null;
    const image = await contents.capturePage();
    if (image.isEmpty())
        return null;
    const size = image.getSize();
    const scaled = size.width > 96 ? image.resize({ width: 96 }) : image;
    const scaledSize = scaled.getSize();
    return { bitmap: scaled.toBitmap(), width: scaledSize.width, height: scaledSize.height };
}
