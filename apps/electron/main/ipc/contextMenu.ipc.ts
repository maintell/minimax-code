import { shell, nativeImage, net, Menu, clipboard, ipcMain, BrowserWindow, MenuItem, app } from "electron";
import { fileURLToPath } from "node:url";
import { getIsEn } from "../utils/tool";
import { bunnyIslandHideActions } from "../windows/menu-target";
import { IPC_CHANNELS } from "../config/constants";
function getLocalImagePath(params) {
    const filePath = params.filePath?.trim();
    if (filePath)
        return filePath;
    const imageSrc = params.imageSrc?.trim();
    if (!imageSrc?.startsWith('file:'))
        return undefined;
    try {
        return fileURLToPath(imageSrc);
    }
    catch {
        return undefined;
    }
}
function isAbsoluteLocalPath(filePath) {
    return /^(\/|[a-zA-Z]:[\\/]|\\\\)/u.test(filePath);
}
function getRevealableImagePath(params) {
    const filePath = getLocalImagePath(params);
    if (!filePath || !isAbsoluteLocalPath(filePath))
        return undefined;
    return filePath;
}
function createShowImageInFolderMenuItem(filePath, isEn) {
    return {
        label: isEn ? 'Show in Folder' : '在文件夹中显示',
        click: () => {
            try {
                shell.showItemInFolder(filePath);
            }
            catch (error) {
                console.error('[ContextMenu] Show image in folder failed:', error);
            }
        },
    };
}
async function readImageForClipboard(params) {
    const filePath = getLocalImagePath(params);
    if (filePath) {
        const localImage = nativeImage.createFromPath(filePath);
        if (!localImage.isEmpty())
            return localImage;
    }
    const imageSrc = params.imageSrc?.trim();
    if (!imageSrc) {
        throw new Error('No image source available');
    }
    if (imageSrc.startsWith('data:')) {
        const dataImage = nativeImage.createFromDataURL(imageSrc);
        if (!dataImage.isEmpty())
            return dataImage;
        throw new Error('Unable to read image data URL');
    }
    const response = await net.fetch(imageSrc);
    if (!response.ok) {
        throw new Error(`Unable to fetch image: ${response.status}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const remoteImage = nativeImage.createFromBuffer(buffer);
    if (!remoteImage.isEmpty())
        return remoteImage;
    throw new Error('Unable to decode image');
}
function showCopyImageMenu(imageSrc) {
    const isEn = getIsEn();
    const menu = Menu.buildFromTemplate([
        {
            label: isEn ? 'Copy' : '复制',
            click: () => {
                void readImageForClipboard({ imageSrc })
                    .then((image) => {
                    clipboard.writeImage(image);
                })
                    .catch((error) => {
                    console.error('[ContextMenu] Copy image failed:', error);
                });
            },
        },
    ]);
    menu.popup();
}
function clipboardHasPlainText() {
    try {
        return clipboard.availableFormats().includes('text/plain');
    }
    catch (error) {
        console.error('[ContextMenu] Read clipboard formats failed:', error);
        return false;
    }
}
function setupImageContextMenuIPC() {
    ipcMain.handle(IPC_CHANNELS.SYSTEM_SHOW_IMAGE_CONTEXT_MENU, async (event, params) => {
        const isEn = getIsEn();
        const filePath = getLocalImagePath(params);
        const revealableFilePath = getRevealableImagePath(params);
        const imageSrc = params.imageSrc?.trim();
        if (!filePath && !imageSrc) {
            return { success: false, error: 'No image context target' };
        }
        const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        // Resolve with the item the user chose so the renderer can report the media action it
        // could not otherwise observe. `success` is that item's own outcome; a dismissed menu
        // reports no action.
        return new Promise((resolve) => {
            let settled = false;
            // `popup`'s callback runs when the menu closes, which for an async item is long before
            // its own outcome is known — a remote image is still downloading by then. Only a menu
            // dismissed without a choice resolves there; a chosen item keeps the promise open and
            // resolves with its own result, so the click and the outcome both survive.
            let chosen;
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                resolve(value);
            };
            const template = [
                {
                    label: isEn ? 'Copy' : '复制',
                    click: () => {
                        chosen = 'copy';
                        void readImageForClipboard({ filePath, imageSrc })
                            .then((image) => {
                            clipboard.writeImage(image);
                            finish({ success: true, action: 'copy' });
                        })
                            .catch((error) => {
                            console.error('[ContextMenu] Copy image failed:', error);
                            finish({ success: false, action: 'copy' });
                        });
                    },
                },
            ];
            if (revealableFilePath && params.showInFolder !== false) {
                template.push({ type: 'separator' }, {
                    label: isEn ? 'Show in Folder' : '在文件夹中显示',
                    click: () => {
                        chosen = 'show_in_folder';
                        try {
                            shell.showItemInFolder(revealableFilePath);
                            finish({ success: true, action: 'show_in_folder' });
                        }
                        catch (error) {
                            console.error('[ContextMenu] Show image in folder failed:', error);
                            finish({ success: false, action: 'show_in_folder' });
                        }
                    },
                });
            }
            if (params.allowShare === true) {
                template.push({
                    label: isEn ? 'Share…' : '分享…',
                    click: () => {
                        chosen = 'share';
                        finish({ success: true, action: 'share' });
                    },
                });
            }
            Menu.buildFromTemplate(template).popup({
                window,
                callback: () => {
                    if (!chosen)
                        finish({ success: true });
                },
            });
        });
    });
}
function setupContextMenuForWebContents(webContents) {
    webContents.on('context-menu', (event, params) => {
        const isEn = getIsEn();
        const hideBunnyIsland = params.isEditable ? undefined : bunnyIslandHideActions.get(webContents);
        const hideIslandItem = hideBunnyIsland && {
            label: isEn ? 'Hide Bunny Island' : '隐藏 Bunny 灵动岛',
            click: hideBunnyIsland,
        };
        // Image right-click: use Electron's built-in copyImageAt for reliable copying.
        if (params.mediaType === 'image') {
            const imagePath = getRevealableImagePath({ imageSrc: params.srcURL });
            const template = [
                {
                    label: isEn ? 'Copy' : '复制',
                    click: () => {
                        webContents.copyImageAt(params.x, params.y);
                    },
                },
            ];
            if (imagePath) {
                template.push({ type: 'separator' }, createShowImageInFolderMenuItem(imagePath, isEn));
            }
            if (hideIslandItem)
                template.push({ type: 'separator' }, hideIslandItem);
            const menu = Menu.buildFromTemplate(template);
            menu.popup();
            return;
        }
        const menu = new Menu();
        if (params.selectionText) {
            menu.append(new MenuItem({
                label: isEn ? 'Copy' : '复制',
                role: 'copy',
            }));
        }
        if (params.isEditable) {
            menu.append(new MenuItem({
                label: isEn ? 'Paste' : '粘贴',
                role: 'paste',
            }));
            // Excel 等来源会同时放入文字和图片，普通粘贴会变成图片附件；
            // pasteAndMatchStyle 只向页面提供 text/plain。
            if (clipboardHasPlainText()) {
                menu.append(new MenuItem({
                    label: isEn ? 'Paste as Plain Text' : '粘贴为文字',
                    role: 'pasteAndMatchStyle',
                }));
            }
            if (params.selectionText) {
                menu.insert(0, new MenuItem({
                    label: isEn ? 'Cut' : '剪切',
                    role: 'cut',
                }));
            }
            menu.append(new MenuItem({
                label: isEn ? 'Select All' : '全选',
                role: 'selectAll',
            }));
        }
        if (hideIslandItem) {
            if (menu.items.length > 0)
                menu.append(new MenuItem({ type: 'separator' }));
            menu.append(new MenuItem(hideIslandItem));
        }
        // 只有当菜单有项目时才显示
        if (menu.items.length > 0) {
            menu.popup();
        }
    });
}
/**
 * 设置右键菜单 IPC
 * 监听所有新创建的 WebContents，为其添加右键菜单支持
 */
export function setupContextMenuIPC() {
    setupImageContextMenuIPC();
    app.on('web-contents-created', (_, webContents) => {
        setupContextMenuForWebContents(webContents);
    });
    BrowserWindow.getAllWindows().forEach((window) => {
        setupContextMenuForWebContents(window.webContents);
    });
}
