/**
 * 登录窗口
 * 用户未登录时显示
 */
import * as path from "path";
import { app } from "electron";
import { LOGIN_WINDOW_WIDTH, LOGIN_WINDOW_HEIGHT, MAIN_WINDOW_TITLE, isDev, PAGE_URLS } from "../config";
import { isPackagedLaunchSmokeEnabled } from "../config/packaged-launch-smoke";
import { setupLoginMenu } from "../modules/menu";
import { waitForServer } from "../utils";
import { getTitleBarStyle, getBackgroundColor, DEFAULT_SECURE_WEB_PREFERENCES } from "./utils";
import { recordElectronStartupMainMilestone } from "../modules/observability/startup-performance";
import { createDesktopRendererWindow } from "./desktopRendererWindow";
export async function createLoginWindow(context) {
    const window = createDesktopRendererWindow('login', {
        width: LOGIN_WINDOW_WIDTH,
        height: LOGIN_WINDOW_HEIGHT,
        resizable: false,
        title: MAIN_WINDOW_TITLE,
        titleBarStyle: getTitleBarStyle(process.platform),
        trafficLightPosition: { x: 16, y: 16 },
        backgroundColor: getBackgroundColor(),
        webPreferences: {
            ...DEFAULT_SECURE_WEB_PREFERENCES,
            preload: path.join(__dirname, '..', 'preload.js'),
        },
        show: false,
    });
    recordElectronStartupMainMilestone('browser_window_created');
    context.setWindow(window);
    context.setWindowType('login');
    // 打包冒烟测试中隐藏窗口，避免抢占宿主机焦点。
    window.once('ready-to-show', () => {
        if (isPackagedLaunchSmokeEnabled())
            return;
        window?.show();
        window?.focus();
    });
    if (isDev) {
        const serverReady = await waitForServer(PAGE_URLS.LOGIN);
        if (serverReady) {
            recordElectronStartupMainMilestone('next_server_ready');
            await new Promise((resolve) => setTimeout(resolve, 500));
            recordElectronStartupMainMilestone('load_url_started');
            window.loadURL(PAGE_URLS.LOGIN);
        }
        else {
            console.error('Failed to connect to Next.js server');
            app.quit();
            return;
        }
        // window.webContents.openDevTools({ mode: 'detach' });
    }
    else {
        recordElectronStartupMainMilestone('load_url_started');
        window.loadURL(PAGE_URLS.LOGIN);
    }
    window.on('closed', () => {
        // Login can close after the product window has already taken ownership.
        if (context.getWindow() !== window)
            return;
        context.setWindow(null);
        context.setWindowType(null);
    });
    setupLoginMenu();
}
