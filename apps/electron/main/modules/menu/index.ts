import { BrowserWindow, shell, dialog, Menu } from "electron";
import { getFocusedMenuWindow } from "../../windows/menu-target";
import { hideWindowsMenuBar } from "../../windows/windows-titlebar";
import { isDev, isTest, isStaging, isInternalBuild } from "../../config";
import { IPC_CHANNELS, DOMAIN_URL, DISPLAY_NAME } from "../../config/constants";
import { bringToFront } from "../../utils/window";
import { getUserInfo } from "../../ipc/storage.ipc";
import { uploadLog } from "../../ipc/system.ipc";
import { getIsEn } from "../../utils/tool";
import { getMainWindow } from "../../windows";
import { closeLogViewerWindow, createLogViewerWindow } from "../../windows/logViewerWindow";
import { getDeveloperOptions, setDeveloperOptions } from "../developer-options";
import { WINDOW_RELOAD_MENU_ACCELERATOR } from "../browser/embedded-browser-reload";
import { onDesktopLanguageCommitted } from "../desktop-language";
let activeMenuSurface = null;
let menuLanguageSyncRegistered = false;
function ensureMenuLanguageSync() {
    if (menuLanguageSyncRegistered)
        return;
    onDesktopLanguageCommitted(() => {
        if (activeMenuSurface === 'archon') {
            setupArchonMenu();
        }
        else if (activeMenuSurface === 'login') {
            setupLoginMenu();
        }
    });
    menuLanguageSyncRegistered = true;
}
/** 通知当前产品窗口打开更新弹窗。登录页和主窗口共用同一条 IPC。 */
function notifyRendererToOpenUpdateModal() {
    const win = getMainWindow();
    if (win && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.UPDATER_OPEN_MODAL);
    }
}
function buildMacUpdateSubmenu(isEn, onCheckForUpdates) {
    if (isDev)
        return [];
    return [
        {
            label: isEn ? 'Check for Updates' : '检查更新',
            click: onCheckForUpdates,
        },
        { type: 'separator' },
    ];
}
function notifyArchonRendererToOpenFeedback() {
    const win = getMainWindow();
    if (win && !win.webContents.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.MENU_OPEN_FEEDBACK);
    }
}
/**
 * Keep the menu action while the renderer dispatches contextual Cmd+W
 * handling and fallback: this closes whichever window currently has OS
 * focus, falling back to the main window when nothing is focused. For a
 * Mini App pop-out, closing it runs its own close handler, which returns
 * the page to the File Panel instead of hiding the main window out from
 * under the user.
 */
function closeArchonWindow() {
    const win = getFocusedMenuWindow() ?? getMainWindow();
    if (win && !win.isDestroyed())
        win.close();
}
/**
 * `role: 'reload'` reloads the focused WebContents, which is an embedded
 * Browser `<webview>` guest whenever one holds focus in the host's view tree
 * (Chromium keeps reporting it focused after the user returns to the app UI).
 * Reload the focused window's own document instead, never a guest page.
 */
function reloadFocusedWindow() {
    const focused = getFocusedMenuWindow();
    const win = focused instanceof BrowserWindow && !focused.isDestroyed() ? focused : getMainWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.reload();
}
function closeNativeDevTools() {
    const win = getMainWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.closeDevTools();
    }
}
function buildDeveloperMenu(isEn, surface) {
    const options = getDeveloperOptions();
    if (!options.available)
        return null;
    const refreshMenu = surface === 'login' ? setupLoginMenu : setupArchonMenu;
    const showLoginLogs = surface === 'login' && (isTest || isStaging || isInternalBuild);
    return {
        label: isEn ? 'Developer' : '开发者',
        submenu: surface === 'archon'
            ? [
                {
                    label: options.enabled
                        ? isEn
                            ? 'Disable Developer Panel'
                            : '关闭开发者面板'
                        : isEn
                            ? 'Enable Developer Panel'
                            : '开启开发者面板',
                    accelerator: 'F12',
                    click: () => {
                        setDeveloperOptions({ enabled: !getDeveloperOptions().enabled });
                        refreshMenu();
                    },
                },
            ]
            : [
                {
                    label: isEn ? 'Enable Developer Features' : '启用开发者功能',
                    type: 'checkbox',
                    checked: options.enabled,
                    click: () => {
                        const result = setDeveloperOptions({ enabled: !options.enabled });
                        if (result.success && !result.state.enabled) {
                            closeNativeDevTools();
                            closeLogViewerWindow();
                        }
                        refreshMenu();
                    },
                },
                ...(showLoginLogs
                    ? [
                        { type: 'separator' },
                        {
                            label: isEn ? 'Open Logs' : '打开日志',
                            enabled: options.enabled,
                            click: async () => {
                                if (!getDeveloperOptions().enabled)
                                    return;
                                await createLogViewerWindow();
                            },
                        },
                    ]
                    : []),
            ],
    };
}
/**
 * 构建帮助菜单子项（登录、主窗口、Archon 共用）
 */
function buildHelpSubmenu(isEn, onCheckForUpdates, onOpenFeedback) {
    const isMac = process.platform === 'darwin';
    return [
        // Windows: 检查更新放在帮助菜单（macOS 在应用菜单里已有）
        ...(!isMac && !isDev && onCheckForUpdates
            ? [
                {
                    label: isEn ? 'Check for Updates' : '检查更新',
                    click: onCheckForUpdates,
                },
                { type: 'separator' },
            ]
            : []),
        {
            label: isEn ? 'Docs' : '产品文档',
            click: async () => {
                await shell.openExternal(`${DOMAIN_URL}/docs/changelog`);
            },
        },
        ...[
            { type: 'separator' },
            {
                label: isEn ? 'Feedback' : '问题反馈',
                click: async () => {
                    bringToFront();
                    if (typeof onOpenFeedback === 'function') {
                        onOpenFeedback();
                    }
                    else {
                        // Legacy window (mmx-agent): direct upload + native dialog
                        const result = await uploadLog();
                        if (result.success) {
                            const content = `uid: ${getUserInfo()?.realUserID}\nuploadId: ${result.uploadId}`;
                            dialog.showMessageBox({ message: content });
                        }
                    }
                },
            },
        ],
    ];
}
function buildZoomSubmenu(isEn) {
    return [
        { role: 'zoomIn', label: isEn ? 'Zoom In' : '放大' },
        // Electron's Plus accelerator requires Shift on the Windows main keyboard
        // and does not match numpad Add. Keep it and register both native aliases.
        ...(process.platform === 'win32'
            ? ['Ctrl+=', 'Ctrl+numadd'].map((accelerator) => ({
                role: 'zoomIn',
                accelerator,
                visible: false,
                acceleratorWorksWhenHidden: true,
            }))
            : []),
        { role: 'zoomOut', label: isEn ? 'Zoom Out' : '缩小' },
        { role: 'resetZoom', label: isEn ? 'Actual Size' : '实际大小' },
    ];
}
export function setupLoginMenu() {
    activeMenuSurface = 'login';
    ensureMenuLanguageSync();
    const isMac = process.platform === 'darwin';
    const isEn = getIsEn();
    const developerMenu = buildDeveloperMenu(isEn, 'login');
    const template = [
        ...(isMac
            ? [
                {
                    label: DISPLAY_NAME,
                    submenu: [
                        {
                            role: 'about',
                            label: isEn ? `About ${DISPLAY_NAME}` : `关于 ${DISPLAY_NAME}`,
                        },
                        { type: 'separator' },
                        ...buildMacUpdateSubmenu(isEn, notifyRendererToOpenUpdateModal),
                        { role: 'hide', label: isEn ? 'Hide' : '隐藏' },
                        { role: 'hideOthers', label: isEn ? 'Hide Others' : '隐藏其他' },
                        { role: 'unhide', label: isEn ? 'Unhide' : '显示所有' },
                        { type: 'separator' },
                        { role: 'quit', label: isEn ? 'Quit' : '退出' },
                    ],
                },
            ]
            : []),
        {
            label: isEn ? 'Edit' : '编辑',
            submenu: [
                { role: 'undo', label: isEn ? 'Undo' : '撤销' },
                { role: 'redo', label: isEn ? 'Redo' : '重做' },
                { type: 'separator' },
                { role: 'cut', label: isEn ? 'Cut' : '剪切' },
                { role: 'copy', label: isEn ? 'Copy' : '复制' },
                { role: 'paste', label: isEn ? 'Paste' : '粘贴' },
                { role: 'pasteAndMatchStyle', label: isEn ? 'Paste as Plain Text' : '粘贴为文字' },
                { role: 'selectAll', label: isEn ? 'Select All' : '全选' },
            ],
        },
        {
            label: isEn ? 'View' : '视图',
            submenu: buildZoomSubmenu(isEn),
        },
        {
            label: isEn ? 'Window' : '窗口',
            submenu: [
                { role: 'minimize', label: isEn ? 'Minimize' : '最小化' },
                ...(isMac
                    ? [{ role: 'close', label: isEn ? 'Close' : '关闭' }]
                    : [{ role: 'quit', label: isEn ? 'Quit' : '退出' }]),
            ],
        },
        ...(developerMenu ? [developerMenu] : []),
        {
            label: isEn ? 'Help' : '帮助',
            submenu: buildHelpSubmenu(isEn, notifyRendererToOpenUpdateModal),
        },
    ];
    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
}
/**
 * 设置 Archon Chat 窗口的菜单
 * 基于主窗口菜单裁剪：无标签页、无小窗，IPC 直接发送到窗口 webContents
 */
export function setupArchonMenu() {
    activeMenuSurface = 'archon';
    ensureMenuLanguageSync();
    const isMac = process.platform === 'darwin';
    const isEn = getIsEn();
    const mainWindow = getMainWindow();
    const developerMenu = buildDeveloperMenu(isEn, 'archon');
    const template = [
        ...(isMac
            ? [
                {
                    label: DISPLAY_NAME,
                    submenu: [
                        {
                            role: 'about',
                            label: isEn ? `About ${DISPLAY_NAME}` : `关于 ${DISPLAY_NAME}`,
                        },
                        { type: 'separator' },
                        ...buildMacUpdateSubmenu(isEn, notifyRendererToOpenUpdateModal),
                        {
                            label: isEn ? 'Settings' : '设置',
                            click: () => {
                                const win = getMainWindow();
                                if (win && !win.webContents.isDestroyed()) {
                                    bringToFront();
                                    win.webContents.send(IPC_CHANNELS.MENU_OPEN_SETTINGS);
                                }
                            },
                        },
                        { type: 'separator' },
                        { role: 'services' },
                        { type: 'separator' },
                        { role: 'hide', label: isEn ? 'Hide' : '隐藏' },
                        { role: 'hideOthers' },
                        { role: 'unhide' },
                        { type: 'separator' },
                        { role: 'quit', label: isEn ? 'Quit' : '退出' },
                    ],
                },
            ]
            : []),
        {
            label: isEn ? 'Edit' : '编辑',
            submenu: [
                { role: 'undo', label: isEn ? 'Undo' : '撤销' },
                { role: 'redo', label: isEn ? 'Redo' : '重做' },
                { type: 'separator' },
                { role: 'cut', label: isEn ? 'Cut' : '剪切' },
                { role: 'copy', label: isEn ? 'Copy' : '复制' },
                { role: 'paste', label: isEn ? 'Paste' : '粘贴' },
                { role: 'pasteAndMatchStyle', label: isEn ? 'Paste as Plain Text' : '粘贴为文字' },
                { role: 'delete', label: isEn ? 'Delete' : '删除' },
                { role: 'selectAll', label: isEn ? 'Select All' : '全选' },
                // Windows: Settings shortcut (macOS has it in the app menu)
                ...(!isMac
                    ? [
                        { type: 'separator' },
                        {
                            label: isEn ? 'Settings' : '设置',
                            click: () => {
                                const win = getMainWindow();
                                if (win && !win.webContents.isDestroyed()) {
                                    bringToFront();
                                    win.webContents.send(IPC_CHANNELS.MENU_OPEN_SETTINGS);
                                }
                            },
                        },
                    ]
                    : []),
            ],
        },
        {
            label: isEn ? 'View' : '视图',
            submenu: buildZoomSubmenu(isEn),
        },
        {
            label: isEn ? 'Window' : '窗口',
            submenu: [
                { role: 'minimize', label: isEn ? 'Minimize' : '最小化' },
                { role: 'togglefullscreen', label: isEn ? 'Toggle Fullscreen' : '切换全屏' },
                { type: 'separator' },
                {
                    label: isEn ? 'Reload' : '重新加载',
                    accelerator: WINDOW_RELOAD_MENU_ACCELERATOR,
                    click: reloadFocusedWindow,
                },
                { type: 'separator' },
                isMac
                    ? { label: isEn ? 'Close' : '关闭', click: closeArchonWindow }
                    : { role: 'quit', label: isEn ? 'Quit' : '退出' },
            ],
        },
        ...(developerMenu ? [developerMenu] : []),
        {
            label: isEn ? 'Help' : '帮助',
            submenu: buildHelpSubmenu(isEn, notifyRendererToOpenUpdateModal, notifyArchonRendererToOpenFeedback),
        },
    ];
    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
    if (mainWindow)
        hideWindowsMenuBar(mainWindow);
}
