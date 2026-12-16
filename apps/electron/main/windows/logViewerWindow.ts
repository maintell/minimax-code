/**
 * 用于查看 electron-log 写入的日志文件
 * 仅在测试环境可用
 */
import * as path from "path";
import { nativeTheme } from "electron";
import { isTest, isStaging, isInternalBuild, PAGE_URLS } from "../config";
import { createDesktopRendererWindow } from "./desktopRendererWindow";
let logViewerWindow = null;
export function getLogViewerWindow() {
    return logViewerWindow;
}
/**
 * 创建或显示日志查看器窗口
 */
export async function createLogViewerWindow() {
    if (!isTest && !isStaging && !isInternalBuild) {
        console.warn('[LogViewer] Only available in test or staging environment');
        return;
    }
    if (logViewerWindow && !logViewerWindow.isDestroyed()) {
        logViewerWindow.show();
        logViewerWindow.focus();
        return;
    }
    logViewerWindow = createDesktopRendererWindow('log-viewer', {
        width: 1200,
        height: 800,
        minWidth: 800,
        minHeight: 600,
        title: 'Log Viewer',
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#1a1a1a' : '#ffffff',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, '..', 'preload.js'),
            webSecurity: true,
        },
        show: false,
    });
    logViewerWindow.once('ready-to-show', () => {
        logViewerWindow?.show();
        logViewerWindow?.focus();
    });
    const url = PAGE_URLS.LOG_VIEWER;
    logViewerWindow.loadURL(url);
    logViewerWindow.on('closed', () => {
        logViewerWindow = null;
        console.log('[LogViewer] Window closed');
    });
    console.log('[LogViewer] Window created');
}
export function closeLogViewerWindow() {
    if (logViewerWindow && !logViewerWindow.isDestroyed()) {
        logViewerWindow.close();
    }
}
