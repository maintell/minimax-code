import { app, screen } from "electron";
import { BUNNY_ISLAND_SHADOW_PADDING, bunnyIslandExpandedWidth, bunnyIslandStatusProgress } from "@mavis/shared/bunny-island";
import { observeDisposableRendererExit } from "../lifecycle/renderer-incident-controller";
import { isInsideBuild, isInternalBuild, isDev } from "../config/env";
import { getStoredBunnyIslandDock, setStoredBunnyIslandDock } from "../ipc/storage.ipc";
import logger from "../utils/logger";
import { menuWindowOwners, bunnyIslandMenuActions } from "./menu-target";
import { registerTransparentWindow } from "./utils";
import { measureBunnyIslandDock, bunnyIslandDrop, BUNNY_ISLAND_DRAG_SIZE, clamp, BUNNY_ISLAND_MAX_DOCK_PANEL_HEIGHT, BUNNY_ISLAND_MAX_PANEL_HEIGHT } from "./bunny-island-dock";
export let BUNNY_ISLAND_FRAME = 'mcode-bunny-island';
const defaultSides = { left: 78, right: 78 };
const maxSides = { left: 170, right: 190 };
export let supportsBunnyIsland = !isInsideBuild &&
    (isInternalBuild || (isDev && !app.isPackaged)) &&
    (process.platform === 'darwin' || process.platform === 'win32');
// electron-builder includes only the target's adapter; development compiles both.
function platformAdapter() {
    if (process.platform === 'darwin')
        return require('./bunny-island-platform/mac');
    if (process.platform === 'win32')
        return require('./bunny-island-platform/win');
    throw new Error('Bunny Island requires macOS or Windows');
}
function measureIsland(owner, expandedHeight, sides = defaultSides) {
    const display = screen.getDisplayMatching(owner.getBounds());
    const { area, notchWidth, compactHeight } = platformAdapter().geometry(display);
    const fitCompact = ({ left, right }) => Math.min(notchWidth ? notchWidth + 2 * Math.max(left, right) : left + right, Math.max(1, area.width - BUNNY_ISLAND_SHADOW_PADDING.width));
    const compactWidth = fitCompact(sides);
    const expandedWidth = bunnyIslandExpandedWidth(compactWidth, area.width);
    // Resizing a transparent macOS window horizontally can move a stale frame.
    const width = process.platform === 'darwin'
        ? bunnyIslandExpandedWidth(fitCompact(maxSides), area.width) +
            BUNNY_ISLAND_SHADOW_PADDING.width
        : expandedHeight
            ? expandedWidth + BUNNY_ISLAND_SHADOW_PADDING.width
            : compactWidth;
    return {
        bounds: {
            x: area.x + Math.round((area.width - width) / 2),
            y: area.y,
            width,
            height: expandedHeight
                ? Math.min(expandedHeight + BUNNY_ISLAND_SHADOW_PADDING.height, area.height)
                : compactHeight,
        },
        layout: { compactWidth, expandedWidth },
    };
}
export function bunnyIslandOptions(owner) {
    return {
        ...measureIsland(owner, 0).bounds,
        ...platformAdapter().options,
        focusable: false,
        show: false,
        frame: false,
        transparent: true,
        hasShadow: false,
        resizable: false,
        movable: false,
        fullscreenable: false,
        minimizable: false,
        maximizable: false,
        skipTaskbar: true,
        webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false,
        },
    };
}
export function attachBunnyIsland(owner, island) {
    const fixedWidth = process.platform === 'darwin';
    const ownerDisplay = () => screen.getDisplayMatching(owner.getBounds());
    let dock = null;
    try {
        const saved = getStoredBunnyIslandDock();
        if (saved &&
            (saved.side === 'left' || saved.side === 'right') &&
            Number.isFinite(saved.offset)) {
            dock = saved;
        }
    }
    catch (error) {
        logger.warn('[BunnyIsland] Failed to read the dock position', error);
    }
    const dockDisplay = () => screen.getAllDisplays().find((display) => display.id === dock?.displayId) ?? ownerDisplay();
    let dragging = false;
    let expandedHeight = 0;
    let expandedFromWidth = 0;
    let sides = defaultSides;
    let previousLayout = '';
    let ignoresMouse;
    let compactTarget;
    let compactFrame;
    const setIgnoresMouse = (ignore) => {
        if (ignoresMouse === ignore)
            return;
        ignoresMouse = ignore;
        island.setIgnoreMouseEvents(ignore, { forward: true });
    };
    const stopCompactMotion = () => {
        clearTimeout(compactFrame);
        compactTarget = undefined;
    };
    const setBounds = (next) => {
        const previous = island.getBounds();
        if (next.x !== previous.x ||
            next.y !== previous.y ||
            next.width !== previous.width ||
            next.height !== previous.height) {
            island.setBounds(next);
        }
    };
    const place = (dragEnded = false) => {
        if (dragging)
            return;
        stopCompactMotion();
        const dockPlacement = dock && measureBunnyIslandDock(dockDisplay().workArea, dock, expandedHeight);
        const next = dockPlacement || measureIsland(owner, expandedHeight, sides);
        const { x, y, width, height } = next.bounds;
        setBounds(next.bounds);
        if (dockPlacement || fixedWidth) {
            const cursor = screen.getCursorScreenPoint();
            const hitWidth = expandedHeight ? next.layout.expandedWidth : next.layout.compactWidth;
            const hitAreas = dockPlacement
                ? dockPlacement.hitAreas
                : [{ x: x + (width - hitWidth) / 2, y, width: hitWidth, height }];
            setIgnoresMouse(!hitAreas.some((hit) => cursor.x >= hit.x &&
                cursor.x < hit.x + hit.width &&
                cursor.y >= hit.y &&
                cursor.y < hit.y + hit.height));
        }
        else {
            setIgnoresMouse(false);
        }
        const layoutKey = JSON.stringify(next.layout);
        if (previousLayout !== layoutKey || dragEnded) {
            previousLayout = layoutKey;
            owner.webContents.send('bunny-island:layout', {
                ...next.layout,
                canDock: true,
                ...(dragEnded && { dragEnded: true }),
            });
        }
    };
    const reposition = () => place();
    const changePlacement = (next, dragEnded = false) => {
        dragging = false;
        expandedHeight = 0;
        island.setFocusable(false);
        dock = next;
        place(dragEnded);
        try {
            setStoredBunnyIslandDock(next);
        }
        catch (error) {
            logger.warn('[BunnyIsland] Failed to save the dock position', error);
        }
    };
    const animateCompact = (target) => {
        if (compactTarget?.x === target.x && compactTarget.width === target.width)
            return;
        stopCompactMotion();
        const from = island.getBounds();
        if (from.y !== target.y || from.height !== target.height || from.width === target.width) {
            island.setBounds(target);
            return;
        }
        compactTarget = target;
        const started = performance.now();
        const frame = () => {
            const progress = bunnyIslandStatusProgress(performance.now() - started);
            island.setBounds({
                ...target,
                x: Math.round(from.x + (target.x - from.x) * progress),
                width: Math.round(from.width + (target.width - from.width) * progress),
            });
            if (progress < 1)
                compactFrame = setTimeout(frame, 16);
            else
                stopCompactMotion();
        };
        compactFrame = setTimeout(frame, 16);
    };
    menuWindowOwners.set(island, owner);
    bunnyIslandMenuActions.set(island.webContents, {
        hide: () => {
            if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) {
                owner.webContents.send('bunny-island:hide');
            }
        },
        placement: () => dock?.side ?? 'top',
        moveTo: (placement) => {
            const display = dock ? dockDisplay() : ownerDisplay();
            changePlacement(placement === 'top'
                ? null
                : {
                    side: placement,
                    displayId: display.id,
                    offset: dock?.offset ?? 0.5,
                });
        },
    });
    registerTransparentWindow(island);
    platformAdapter().configure(island);
    island.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    island.webContents.on('will-navigate', (event) => event.preventDefault());
    const channel = 'bunny-island:display';
    owner.webContents.ipc.on(channel, update);
    function update(event, mode) {
        if (event.senderFrame !== owner.webContents.mainFrame)
            return;
        if (mode && typeof mode === 'object' && 'drag' in mode) {
            if (mode.drag === 'cancel' && dragging) {
                dragging = false;
                place(true);
            }
            if (mode.drag !== 'move' && mode.drag !== 'drop')
                return;
            if (!('x' in mode) ||
                !('y' in mode) ||
                typeof mode.x !== 'number' ||
                typeof mode.y !== 'number' ||
                !Number.isFinite(mode.x) ||
                !Number.isFinite(mode.y))
                return;
            const point = { x: Math.round(mode.x), y: Math.round(mode.y) };
            const display = screen.getDisplayNearestPoint(point);
            if (mode.drag === 'drop') {
                if (!dragging)
                    return;
                dragging = false;
                const placement = bunnyIslandDrop(point, display.workArea, display.id, display.id === ownerDisplay().id);
                if (placement === undefined)
                    place(true);
                else
                    changePlacement(placement, true);
                return;
            }
            if (!dragging) {
                dragging = true;
                expandedHeight = 0;
                stopCompactMotion();
                island.setFocusable(false);
                setIgnoresMouse(false);
            }
            const { x, y, width, height } = display.bounds;
            const size = BUNNY_ISLAND_DRAG_SIZE;
            setBounds({
                x: clamp(point.x - size / 2, x, x + width - size),
                y: clamp(point.y - size / 2, y, y + height - size),
                width: size,
                height: size,
            });
            return;
        }
        if (dragging)
            return;
        if (mode === 'pointer-enter' || mode === 'pointer-leave') {
            if (fixedWidth || dock)
                setIgnoresMouse(mode === 'pointer-leave');
            return;
        }
        if (mode === 'open-owner') {
            if (owner.isMinimized())
                owner.restore();
            owner.show();
            owner.focus();
            return;
        }
        if (mode === 'keyboard') {
            if (expandedHeight && !island.isFocused()) {
                island.setFocusable(true);
                island.focus();
            }
            return;
        }
        const wasExpanded = expandedHeight > 0;
        let animate = false;
        if (mode && typeof mode === 'object' && 'left' in mode && 'right' in mode) {
            const { left, right } = mode;
            if (![left, right].every((value) => typeof value === 'number' && Number.isFinite(value)))
                return;
            animate = 'animate' in mode && mode.animate === true && island.isVisible();
            sides = {
                left: Math.min(maxSides.left, Math.max(18, Number(left))),
                right: Math.min(maxSides.right, Math.max(18, Number(right))),
            };
            mode = 'compact';
        }
        if (mode !== 'compact' && (typeof mode !== 'number' || !Number.isFinite(mode)))
            return;
        const maxHeight = dock ? BUNNY_ISLAND_MAX_DOCK_PANEL_HEIGHT : BUNNY_ISLAND_MAX_PANEL_HEIGHT;
        expandedHeight = mode === 'compact' ? 0 : clamp(Math.ceil(mode), 80, maxHeight);
        if (!fixedWidth && !dock && !wasExpanded && expandedHeight)
            expandedFromWidth = island.getBounds().width;
        if (wasExpanded && !expandedHeight)
            island.setFocusable(false);
        if (!fixedWidth && !dock && animate && !expandedHeight) {
            const target = measureIsland(owner, 0, sides).bounds;
            if (wasExpanded) {
                island.setBounds({
                    ...target,
                    x: Math.round(target.x + (target.width - expandedFromWidth) / 2),
                    width: expandedFromWidth,
                });
            }
            animateCompact(target);
        }
        else {
            place();
        }
        if (!island.isVisible())
            island.showInactive();
    }
    owner.on('move', reposition);
    screen.on('display-metrics-changed', reposition);
    screen.on('display-removed', reposition);
    const contents = owner.webContents;
    const close = () => {
        if (!island.isDestroyed())
            island.destroy();
    };
    const ownerNavigated = (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace)
            close();
    };
    contents.on('did-start-navigation', ownerNavigated);
    const dispose = observeDisposableRendererExit(contents, close);
    island.once('closed', () => {
        stopCompactMotion();
        dispose();
        contents.off('did-start-navigation', ownerNavigated);
        if (!contents.isDestroyed())
            contents.ipc.off(channel, update);
        owner.off('move', reposition);
        screen.off('display-metrics-changed', reposition);
        screen.off('display-removed', reposition);
    });
}
