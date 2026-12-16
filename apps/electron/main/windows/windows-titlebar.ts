import { ipcMain } from "electron";
export let WINDOWS_TITLEBAR_HEIGHT = 40;
const WINDOWS_CAPTION_CONTROLS_WIDTH = 138;
const TRANSPARENT_OVERLAY_COLOR = '#00000000';
const DARK_SYMBOL_COLOR = '#000000';
const LIGHT_SYMBOL_COLOR = '#ffffff';
// Equal-contrast WCAG 2.x luminance threshold between #000000 and #ffffff (~0.1791).
const CONTRAST_LUMINANCE_MIDPOINT = Math.sqrt(1.05 * 0.05) - 0.05;
const owners = new WeakMap();
const entriesByWindow = new WeakMap();
let registered = false;
function srgbChannelLuminance(byteValue) {
    const normalized = Math.min(255, Math.max(0, byteValue)) / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}
function contrastSymbolForRgb(r, g, b) {
    const luminance = 0.2126 * srgbChannelLuminance(r) +
        0.7152 * srgbChannelLuminance(g) +
        0.0722 * srgbChannelLuminance(b);
    return luminance <= CONTRAST_LUMINANCE_MIDPOINT ? LIGHT_SYMBOL_COLOR : DARK_SYMBOL_COLOR;
}
function parseOpaqueSixHex(value) {
    const normalized = value?.trim().toLowerCase() ?? '';
    if (/^#[0-9a-f]{6}$/.test(normalized)) {
        return {
            hex: normalized,
            r: Number.parseInt(normalized.slice(1, 3), 16),
            g: Number.parseInt(normalized.slice(3, 5), 16),
            b: Number.parseInt(normalized.slice(5, 7), 16),
        };
    }
    return { hex: LIGHT_SYMBOL_COLOR, r: 255, g: 255, b: 255 };
}
function resolveUnderlayRgb(entry) {
    if (entry.desired && entry.desired.color !== TRANSPARENT_OVERLAY_COLOR) {
        return parseOpaqueSixHex(entry.desired.color);
    }
    return parseOpaqueSixHex(entry.window.getBackgroundColor?.());
}
function sampleCaptionBackdrop(frame, contentSize, barHeight) {
    const { bitmap, width, height } = frame;
    if (width <= 0 || height <= 0 || bitmap.length < width * height * 4)
        return null;
    const [rawWidth = 0, rawHeight = 0] = contentSize;
    const contentWidth = rawWidth > 0 ? rawWidth : 1200;
    const contentHeight = rawHeight > 0 ? rawHeight : 800;
    const captionWidth = WINDOWS_CAPTION_CONTROLS_WIDTH * (barHeight / WINDOWS_TITLEBAR_HEIGHT);
    const xRatio = Math.min(1, Math.max(0, captionWidth / contentWidth));
    const yRatio = Math.min(1, Math.max(0, barHeight / contentHeight));
    const xStart = Math.min(width - 1, Math.max(0, Math.floor(width * (1 - xRatio))));
    const yEnd = Math.min(height, Math.max(1, Math.ceil(height * yRatio)));
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumAlpha = 0;
    let count = 0;
    for (let y = 0; y < yEnd; y += 1) {
        for (let x = xStart; x < width; x += 1) {
            const offset = (y * width + x) * 4;
            const b = bitmap[offset] ?? 0;
            const g = bitmap[offset + 1] ?? 0;
            const r = bitmap[offset + 2] ?? 0;
            const a = bitmap[offset + 3] ?? 0;
            // NativeImage.toBitmap() produces premultiplied BGRA (channel <= alpha);
            // normalize synthetic unpremultiplied test fixtures without altering Skia bitmaps.
            const premulScale = r > a || g > a || b > a ? a / 255 : 1;
            sumR += r * premulScale;
            sumG += g * premulScale;
            sumB += b * premulScale;
            sumAlpha += a / 255;
            count += 1;
        }
    }
    if (count === 0)
        return null;
    return {
        r: sumR / count,
        g: sumG / count,
        b: sumB / count,
        alpha: Math.min(1, Math.max(0, sumAlpha / count)),
    };
}
function applyEffectiveOverlay(entry) {
    if (entry.window.isDestroyed())
        return;
    let next;
    if (entry.hold) {
        const height = entry.desired?.height ?? WINDOWS_TITLEBAR_HEIGHT;
        const underlay = resolveUnderlayRgb(entry);
        let symbolColor;
        if (entry.hold.sample) {
            const { r, g, b, alpha } = entry.hold.sample;
            symbolColor = contrastSymbolForRgb(r + underlay.r * (1 - alpha), g + underlay.g * (1 - alpha), b + underlay.b * (1 - alpha));
        }
        else {
            symbolColor =
                entry.desired?.symbolColor ?? contrastSymbolForRgb(underlay.r, underlay.g, underlay.b);
        }
        next = { color: TRANSPARENT_OVERLAY_COLOR, symbolColor, height };
    }
    else if (entry.desired) {
        next = entry.desired;
    }
    else {
        const base = parseOpaqueSixHex(entry.window.getBackgroundColor?.());
        next = {
            color: base.hex,
            symbolColor: contrastSymbolForRgb(base.r, base.g, base.b),
            height: WINDOWS_TITLEBAR_HEIGHT,
        };
    }
    const serialized = `${next.color}|${next.symbolColor}|${next.height}`;
    if (entry.applied === serialized)
        return;
    entry.applied = serialized;
    entry.window.setTitleBarOverlay(next);
}
export function hideWindowsMenuBar(window) {
    if (process.platform !== 'win32' || !owners.has(window.webContents))
        return;
    window.setAutoHideMenuBar(false);
    window.setMenuBarVisibility(false);
}
/**
 * Keeps the native Windows caption button strip transparent while a plugin boot overlay covers
 * the main window, choosing readable button symbols from the boot page's top-right pixels and
 * restoring the main renderer's title bar appearance as soon as the overlay leaves.
 */
export function holdWindowsTitlebarForBootOverlay(window) {
    if (process.platform !== 'win32')
        return null;
    const entry = entriesByWindow.get(window);
    if (!entry || window.isDestroyed())
        return null;
    const activeHold = { sample: null };
    entry.hold = activeHold;
    applyEffectiveOverlay(entry);
    return {
        updateFromFrame(frame) {
            if (entry.hold !== activeHold || entry.window.isDestroyed())
                return;
            const height = entry.desired?.height ?? WINDOWS_TITLEBAR_HEIGHT;
            const sample = sampleCaptionBackdrop(frame, entry.window.getContentSize?.() ?? [], height);
            if (!sample)
                return;
            activeHold.sample = sample;
            applyEffectiveOverlay(entry);
        },
        release() {
            if (entry.hold !== activeHold)
                return;
            entry.hold = null;
            applyEffectiveOverlay(entry);
        },
    };
}
/** Windows product windows (main and Session windows) opt into integrated chrome. */
export function installWindowsTitlebar(window) {
    if (process.platform !== 'win32')
        return;
    const entry = { window, desired: null, applied: '', hold: null };
    owners.set(window.webContents, entry);
    entriesByWindow.set(window, entry);
    hideWindowsMenuBar(window);
    // Native accelerators remain available, but Alt/F10 must not reveal a menu row.
    window.webContents.on('before-input-event', (event, input) => {
        if (input.key === 'Alt' ||
            (input.key === 'F10' && !input.shift && !input.control && !input.alt)) {
            event.preventDefault();
        }
    });
    if (registered)
        return;
    registered = true;
    ipcMain.handle('titlebar:appearance', (event, value) => {
        const target = owners.get(event.sender);
        if (!target || target.window.isDestroyed() || event.senderFrame !== event.sender.mainFrame) {
            throw new Error('Title bar is only available to integrated product windows');
        }
        const appearance = value;
        if (!appearance ||
            typeof appearance.color !== 'string' ||
            typeof appearance.symbolColor !== 'string' ||
            (appearance.color !== 'transparent' && !/^#[0-9a-f]{6}$/i.test(appearance.color)) ||
            !/^#[0-9a-f]{6}$/i.test(appearance.symbolColor) ||
            typeof appearance.height !== 'number' ||
            !Number.isFinite(appearance.height) ||
            appearance.height < 24 ||
            appearance.height > 160) {
            throw new Error('Invalid title bar appearance');
        }
        target.desired = {
            // Electron's dynamic setter rejects the CSS keyword "transparent".
            color: appearance.color === 'transparent' ? TRANSPARENT_OVERLAY_COLOR : appearance.color,
            symbolColor: appearance.symbolColor,
            height: Math.round(appearance.height),
        };
        applyEffectiveOverlay(target);
    });
}
