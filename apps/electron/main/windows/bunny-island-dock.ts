import { BUNNY_ISLAND_DOCK_TAB, BUNNY_ISLAND_SHADOW_PADDING } from "@mavis/shared/bunny-island";
export let BUNNY_ISLAND_MAX_PANEL_HEIGHT = 400;
export let BUNNY_ISLAND_MAX_DOCK_PANEL_HEIGHT = 472;
export let BUNNY_ISLAND_DRAG_SIZE = 44;
const snapDistance = 64;
const verticalInset = 8;
export function clamp(value, min, max) {
    return Math.max(min, Math.min(value, max));
}
/** An interior release leaves the last placement in effect. */
export function bunnyIslandDrop(point, area, displayId, allowTop) {
    const left = point.x - area.x;
    const right = area.x + area.width - point.x;
    if (Math.min(left, right) <= snapDistance) {
        return {
            side: left < right ? 'left' : 'right',
            displayId,
            offset: clamp((point.y - area.y) / area.height, 0, 1),
        };
    }
    if (allowTop &&
        Math.abs(left - area.width / 2) <= area.width / 4 &&
        point.y - area.y <= snapDistance) {
        return null;
    }
}
export function measureBunnyIslandDock(area, dock, expandedHeight) {
    const tab = BUNNY_ISLAND_DOCK_TAB;
    const shadow = BUNNY_ISLAND_SHADOW_PADDING;
    const height = Math.min(BUNNY_ISLAND_MAX_DOCK_PANEL_HEIGHT + shadow.height, area.height);
    const tabInset = Math.min(tab.height / 2 + verticalInset, area.height / 2);
    const tabCenter = clamp(Math.round(area.height * dock.offset), tabInset, area.height - tabInset);
    // The same native canvas holds the tab and panel in both states.
    const yOffset = clamp(tabCenter - Math.floor(height / 2), 0, area.height - height);
    const expandedWidth = Math.max(1, Math.min(356, area.width - tab.width - shadow.width));
    const width = tab.width + expandedWidth + shadow.width;
    const onLeft = dock.side === 'left';
    const bounds = {
        x: onLeft ? area.x : area.x + area.width - width,
        y: area.y + yOffset,
        width,
        height,
    };
    const tabHeight = Math.min(tab.height, height);
    const tabTop = Math.round(tabCenter - yOffset - tabHeight / 2);
    const panelHeight = Math.min(expandedHeight, Math.max(0, height - shadow.height));
    const panelTop = clamp(tabCenter - yOffset - Math.round(panelHeight / 2), shadow.height / 2, height - panelHeight - shadow.height / 2);
    const hitAreas = [
        {
            x: onLeft ? bounds.x : bounds.x + width - tab.width,
            y: bounds.y + tabTop,
            width: tab.width,
            height: tabHeight,
        },
    ];
    if (panelHeight > 0) {
        hitAreas.push({
            x: bounds.x + (onLeft ? tab.width : shadow.width),
            y: bounds.y + panelTop,
            width: expandedWidth,
            height: panelHeight,
        });
    }
    return {
        bounds,
        layout: {
            compactWidth: tab.width,
            expandedWidth,
            dock: { side: dock.side, tabTop, panelTop, panelHeight },
        },
        hitAreas,
    };
}
