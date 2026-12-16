export let PET_DEFAULT_SIZE = 200;
export let PET_MAX_SIZE = 600;
export let PET_MIN_SIZE = 32;
export let PET_DEFAULT_MARGIN = 24;
function finite(value, fallback) {
    return Number.isFinite(value) ? value : fallback;
}
export function clampPetSize(width, height) {
    const clamp = (value) => Math.round(Math.min(PET_MAX_SIZE, Math.max(PET_MIN_SIZE, finite(value, PET_DEFAULT_SIZE))));
    return { width: clamp(width), height: clamp(height) };
}
/** Bottom-right corner of the primary display's work area. */
export function defaultPetBounds(primary, size = PET_DEFAULT_SIZE) {
    const area = primary.workArea;
    const width = Math.min(clampPetSize(size, size).width, area.width);
    const height = Math.min(clampPetSize(size, size).height, area.height);
    return {
        x: Math.round(area.x + Math.max(0, area.width - width - PET_DEFAULT_MARGIN)),
        y: Math.round(area.y + Math.max(0, area.height - height - PET_DEFAULT_MARGIN)),
        width,
        height,
    };
}
function intersection(a, b) {
    const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return width > 0 && height > 0 ? width * height : 0;
}
function distanceToCenter(rect, area) {
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const dx = Math.max(area.x - cx, 0, cx - (area.x + area.width));
    const dy = Math.max(area.y - cy, 0, cy - (area.y + area.height));
    return dx * dx + dy * dy;
}
/** The display the window overlaps most, or the nearest one when it is off every screen. */
export function pickDisplay(bounds, displays, primary) {
    if (displays.length === 0)
        return primary;
    let best = null;
    let bestArea = 0;
    for (const display of displays) {
        const area = intersection(bounds, display.workArea);
        if (area > bestArea) {
            best = display;
            bestArea = area;
        }
    }
    if (best)
        return best;
    return displays.reduce((nearest, display) => distanceToCenter(bounds, display.workArea) < distanceToCenter(bounds, nearest.workArea)
        ? display
        : nearest);
}
/** Keeps the whole window inside one display's work area, never larger than 600×600. */
export function clampPetBounds(bounds, displays, primary) {
    const size = clampPetSize(bounds.width, bounds.height);
    const candidate = {
        x: finite(bounds.x, primary.workArea.x),
        y: finite(bounds.y, primary.workArea.y),
        ...size,
    };
    const area = pickDisplay(candidate, displays, primary).workArea;
    const width = Math.min(candidate.width, area.width);
    const height = Math.min(candidate.height, area.height);
    return {
        x: Math.round(Math.min(Math.max(candidate.x, area.x), area.x + area.width - width)),
        y: Math.round(Math.min(Math.max(candidate.y, area.y), area.y + area.height - height)),
        width,
        height,
    };
}
