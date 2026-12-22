// Extra native window space around the expanded surface for its drop shadow.
export const BUNNY_ISLAND_SHADOW_PADDING = { width: 28, height: 20 };
export const BUNNY_ISLAND_STATUS_MOTION_MS = 240;
export const BUNNY_ISLAND_DOCK_TAB = { width: 32, height: 48 };
export function bunnyIslandStatusProgress(elapsed) {
    const time = Math.min(1, elapsed / BUNNY_ISLAND_STATUS_MOTION_MS);
    return time * time * (3 - 2 * time);
}
export function bunnyIslandExpandedWidth(compactWidth, displayWidth) {
    const availableWidth = Math.max(1, displayWidth - BUNNY_ISLAND_SHADOW_PADDING.width);
    return Math.min(Math.max(488, compactWidth + 64), availableWidth);
}
//# sourceMappingURL=bunny-island.js.map