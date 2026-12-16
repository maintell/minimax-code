import { app, screen } from "electron";
import { BUNNY_ISLAND_SHADOW_PADDING, bunnyIslandExpandedWidth, bunnyIslandStatusProgress } from "@mavis/shared/bunny-island";
import { observeDisposableRendererExit } from "../lifecycle/renderer-incident-controller";
import { isInsideBuild, isInternalBuild, isDev } from "../config/env";
import { menuWindowOwners, bunnyIslandHideActions } from "./menu-target";
import { registerTransparentWindow } from "./utils";
export let BUNNY_ISLAND_FRAME = 'mcode-bunny-island';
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
function bounds(owner, expandedHeight, sides = { left: 78, right: 78 }) {
    const display = screen.getDisplayMatching(owner.getBounds());
    const { area, notchWidth, compactHeight } = platformAdapter().geometry(display);
    const measuredWidth = notchWidth
        ? notchWidth + 2 * Math.max(sides.left, sides.right)
        : sides.left + sides.right;
    const compactWidth = Math.min(measuredWidth, Math.max(1, area.width - BUNNY_ISLAND_SHADOW_PADDING.width));
    const width = expandedHeight
        ? bunnyIslandExpandedWidth(compactWidth, area.width) + BUNNY_ISLAND_SHADOW_PADDING.width
        : compactWidth;
    return {
        x: area.x + Math.round((area.width - width) / 2),
        y: area.y,
        width,
        height: expandedHeight
            ? Math.min(expandedHeight + BUNNY_ISLAND_SHADOW_PADDING.height, area.height)
            : compactHeight,
    };
}
export function bunnyIslandOptions(owner) {
    return {
        ...bounds(owner, 0),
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
    let expandedHeight = 0;
    let expandedFromWidth = 0;
    let sides = { left: 78, right: 78 };
    let compactTarget;
    let compactFrame;
    const stopCompactMotion = () => {
        clearTimeout(compactFrame);
        compactTarget = undefined;
    };
    const place = () => {
        stopCompactMotion();
        island.setBounds(bounds(owner, expandedHeight, sides));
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
    bunnyIslandHideActions.set(island.webContents, () => {
        if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) {
            owner.webContents.send('bunny-island:hide');
        }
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
                left: Math.min(170, Math.max(18, Number(left))),
                right: Math.min(190, Math.max(18, Number(right))),
            };
            mode = 'compact';
        }
        if (mode !== 'compact' && (typeof mode !== 'number' || !Number.isFinite(mode)))
            return;
        expandedHeight = mode === 'compact' ? 0 : Math.max(80, Math.min(400, Math.ceil(mode)));
        if (!wasExpanded && expandedHeight)
            expandedFromWidth = island.getBounds().width;
        if (wasExpanded && !expandedHeight)
            island.setFocusable(false);
        if (animate && !expandedHeight) {
            const target = bounds(owner, 0, sides);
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
    owner.on('move', place);
    screen.on('display-metrics-changed', place);
    screen.on('display-removed', place);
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
        owner.off('move', place);
        screen.off('display-metrics-changed', place);
        screen.off('display-removed', place);
    });
}
