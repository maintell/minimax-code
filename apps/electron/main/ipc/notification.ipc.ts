/**
 * 使用 Electron 主进程的 Notification API
 * 即使窗口隐藏也能发送通知
 */
import path from "path";
import { randomUUID } from "node:crypto";
import { Notification, app, ipcMain } from "electron";
import { IPC_CHANNELS } from "../config/constants";
import { getMainWindow, windowManager } from "../windows";
import { isSessionFocusedInSessionWindow, focusSessionWindow } from "../windows/sessionWindows";
import { isSessionWindowSender } from "../windows/sessionWindowIdentity";
import { isDev } from "../config/env";
import logger from "../utils/logger";
import { NotificationClickPayloadStore } from "./notification-click-payloads";
/** Local session id carried by a notification payload; cloud sessions never own a Session window. */
function readNotificationSessionId(data) {
    if (!data)
        return null;
    const source = data.source;
    if (source !== undefined && source !== 'local')
        return null;
    const sessionId = data.sessionId;
    return typeof sessionId === 'string' && sessionId ? sessionId : null;
}
const MAX_RETAINED_NOTIFICATIONS = 100;
const ACTIVATION_DEDUP_WINDOW_MS = 2000;
const MAX_RECENT_ACTIVATIONS = 100;
const PENDING_CLICK_TTL_MS = 60000;
const retainedNotifications = new Map();
const recentlyActivatedIds = new Map();
const windowsAwaitingLoad = new WeakSet();
let payloadStore;
let notificationRestorePromise = Promise.resolve();
let pendingClick;
let hasObservedInitialWindow = false;
let windowCreatedListenerInstalled = false;
function setPendingClick(payload) {
    pendingClick = payload ? { payload, createdAt: Date.now() } : undefined;
}
function readValidPendingClick() {
    if (!pendingClick)
        return undefined;
    if (Date.now() - pendingClick.createdAt > PENDING_CLICK_TTL_MS) {
        pendingClick = undefined;
        return undefined;
    }
    return pendingClick;
}
function sanitizeAndEscapeXml(value) {
    let out = '';
    for (const ch of value) {
        const code = ch.codePointAt(0);
        if (code === undefined)
            continue;
        const validXmlChar = code === 0x09 ||
            code === 0x0a ||
            code === 0x0d ||
            (code >= 0x20 && code <= 0xd7ff) ||
            (code >= 0xe000 && code <= 0xfffd) ||
            (code >= 0x10000 && code <= 0x10ffff);
        if (!validXmlChar)
            continue;
        switch (ch) {
            case '&':
                out += '&amp;';
                break;
            case '<':
                out += '&lt;';
                break;
            case '>':
                out += '&gt;';
                break;
            case '"':
                out += '&quot;';
                break;
            case "'":
                out += '&apos;';
                break;
            default:
                out += ch;
        }
    }
    return out;
}
/**
 * 构建带显式 launch 参数的 Windows Toast XML，使通知进入系统通知中心或应用冷启动后，
 * Electron 的 Notification.handleActivation 仍能根据 tag 找回对应会话跳转参数。
 */
export function buildWindowsToastXml(options) {
    const launch = new URLSearchParams({ type: 'click', tag: options.id }).toString();
    const textXml = !options.title || !options.body
        ? `<text>${sanitizeAndEscapeXml(options.title || options.body || '[no message]')}</text>`
        : `<text>${sanitizeAndEscapeXml(options.title)}</text><text>${sanitizeAndEscapeXml(options.body)}</text>`;
    const imageXml = options.iconPath
        ? `<image id="1" placement="appLogoOverride" hint-crop="none" src="${sanitizeAndEscapeXml(options.iconPath)}"/>`
        : '';
    const audioXml = options.silent ? '<audio silent="true"/>' : '';
    return (`<toast launch="${sanitizeAndEscapeXml(launch)}" activationType="foreground">` +
        '<visual><binding template="ToastGeneric">' +
        textXml +
        imageXml +
        '</binding></visual>' +
        audioXml +
        '</toast>');
}
function parseWindowsActivationNotificationId(details) {
    if (!details)
        return { shouldHandle: false };
    if (details.type && details.type !== 'click')
        return { shouldHandle: false };
    const rawArgs = typeof details.arguments === 'string' ? details.arguments.trim() : '';
    if (!rawArgs)
        return { shouldHandle: true };
    const params = new URLSearchParams(rawArgs);
    const launchType = params.get('type');
    if (launchType && launchType !== 'click')
        return { shouldHandle: false };
    const tag = params.get('tag')?.trim();
    return { shouldHandle: true, ...(tag ? { id: tag } : {}) };
}
function pruneRecentActivations(now) {
    for (const [key, timestamp] of recentlyActivatedIds) {
        if (now - timestamp > ACTIVATION_DEDUP_WINDOW_MS) {
            recentlyActivatedIds.delete(key);
        }
    }
}
function wasRecentlyActivated(id) {
    const now = Date.now();
    pruneRecentActivations(now);
    return recentlyActivatedIds.has(id);
}
function markRecentlyActivated(id) {
    const now = Date.now();
    pruneRecentActivations(now);
    recentlyActivatedIds.set(id, now);
    while (recentlyActivatedIds.size > MAX_RECENT_ACTIVATIONS) {
        const oldest = recentlyActivatedIds.keys().next().value;
        if (oldest === undefined)
            return;
        recentlyActivatedIds.delete(oldest);
    }
}
function releaseNotification(id, options = {}) {
    const entry = retainedNotifications.get(id);
    if (entry) {
        entry.detachListeners();
        retainedNotifications.delete(id);
    }
    if (options.deletePayload !== false) {
        payloadStore?.delete(id);
    }
}
function trimRetainedNotifications() {
    while (retainedNotifications.size > MAX_RETAINED_NOTIFICATIONS) {
        const oldestId = retainedNotifications.keys().next().value;
        if (oldestId === undefined)
            return;
        // 保留持久化 payload，交给 Notification.handleActivation 在通知中心点击时解析。
        releaseNotification(oldestId, { deletePayload: false });
    }
}
function taskUpdateKey(data) {
    if (typeof data?.source !== 'string' || typeof data.sessionId !== 'string')
        return;
    return JSON.stringify([data.source, data.sessionId]);
}
function findTaskUpdate(key) {
    for (const entry of retainedNotifications.values()) {
        if (entry.taskKey === key)
            return entry.notification;
    }
    return undefined;
}
async function showNotification(options) {
    const { title, body, icon, silent = false, data, skipFocusCheck = false } = options;
    if (!Notification.isSupported()) {
        console.warn('[Notification] System notifications not supported');
        return { shown: false, reason: 'not_supported' };
    }
    // 检查窗口是否聚焦，如果聚焦则不发送系统通知
    // skipFocusCheck 为 true 时跳过此检查（由渲染进程自行判断是否需要通知）
    if (!skipFocusCheck) {
        const mainWindow = getMainWindow();
        if (mainWindow && mainWindow.isFocused()) {
            // 窗口已聚焦，通过 IPC 通知渲染进程更新 UI 即可
            return { shown: false, reason: 'window_focused' };
        }
    }
    // 用户正在独立会话窗口里看这个会话：兜底抑制单会话通知。合并通知还包含别的会话，
    // 由主窗口渲染进程在入批前过滤已聚焦的小窗会话，这里不能整条丢弃。
    const notifiedSessionId = data?.merged === true ? null : readNotificationSessionId(data);
    if (notifiedSessionId && isSessionFocusedInSessionWindow(notifiedSessionId)) {
        return { shown: false, reason: 'session_window_focused' };
    }
    // Windows 横幅超时后仍在通知中心。复用现有通知的生命周期，关闭、点击或投递失败后可再次提醒。
    const taskKey = process.platform === 'win32' && options.taskUpdate ? taskUpdateKey(data) : undefined;
    const pending = taskKey && findTaskUpdate(taskKey);
    if (pending) {
        logger.info('[Notification] coalesced', pending.id);
        return { shown: false, reason: 'coalesced' };
    }
    // macOS 自带左侧应用图标，显式 icon 会变成右侧附件，导致 logo 重复。
    let iconPath;
    if (process.platform !== 'darwin') {
        iconPath = icon;
        if (!iconPath) {
            if (isDev) {
                iconPath = path.join(__dirname, '../../resources/tray.png');
            }
            else {
                iconPath = path.join(process.resourcesPath, 'resources', 'tray.png');
            }
        }
    }
    const id = `mavis-notification-${randomUUID()}`;
    const toastXml = process.platform === 'win32'
        ? buildWindowsToastXml({ id, title, body, iconPath, silent })
        : undefined;
    const notification = new Notification({
        id,
        title,
        body,
        silent,
        ...(iconPath ? { icon: iconPath } : {}),
        ...(toastXml ? { toastXml } : {}),
    });
    if (data)
        payloadStore?.put(id, data);
    retainNotification(notification, data, taskKey);
    logger.info({ msg: '[Notification] requested', id, taskKey, action: data?.action });
    try {
        notification.show();
        return { shown: true };
    }
    catch (error) {
        releaseNotification(id);
        throw error;
    }
}
function retainNotification(notification, data, taskKey) {
    const id = notification.id;
    retainedNotifications.get(id)?.detachListeners();
    const onShow = () => logger.info('[Notification] shown', id);
    const onClick = () => {
        logger.info('[Notification] clicked', id);
        if (wasRecentlyActivated(id)) {
            releaseNotification(id);
            return;
        }
        markRecentlyActivated(id);
        const payload = data ?? payloadStore?.get(id);
        releaseNotification(id);
        activateAndDispatch(payload);
    };
    const onClose = (details) => {
        logger.info({ msg: '[Notification] closed', id, reason: details?.reason });
        // Windows 横幅展示约 5 秒超时进入系统通知中心时会触发 close(reason='timedOut')，
        // 此时通知仍留在通知中心等待用户点击，不能提前释放引用或删除跳转参数。
        if (process.platform === 'win32' && details?.reason === 'timedOut') {
            return;
        }
        releaseNotification(id);
    };
    const onFailed = () => {
        logger.warn('[Notification] failed', id);
        releaseNotification(id);
    };
    const detachListeners = () => {
        notification.removeListener('show', onShow);
        notification.removeListener('click', onClick);
        notification.removeListener('close', onClose);
        notification.removeListener('failed', onFailed);
    };
    retainedNotifications.set(id, { notification, taskKey, detachListeners });
    trimRetainedNotifications();
    notification.on('show', onShow);
    notification.on('click', onClick);
    notification.on('close', onClose);
    notification.on('failed', onFailed);
}
function isSignedOutWindow(win) {
    const winId = win.id;
    const type = (typeof winId === 'number' ? windowManager?.getTypeByWindowId?.(winId) : null) ??
        windowManager?.getWindowType?.() ??
        null;
    return type === 'login' || type === 'onboarding';
}
function isWebContentsLoaded(webContents) {
    if (webContents.isDestroyed())
        return false;
    if (typeof webContents.isLoading === 'function' && webContents.isLoading())
        return false;
    if (typeof webContents.getURL === 'function' && webContents.getURL() === '')
        return false;
    return true;
}
function focusWindow(win) {
    if (win.isDestroyed())
        return;
    if (win.isMinimized())
        win.restore();
    win.show();
    win.focus();
}
function flushPendingClickToWindow(win) {
    const currentPending = readValidPendingClick();
    if (!currentPending)
        return;
    if (win.isDestroyed() || win.webContents.isDestroyed())
        return;
    if (isSignedOutWindow(win)) {
        setPendingClick(undefined);
        return;
    }
    if (win !== getMainWindow())
        return;
    if (!isWebContentsLoaded(win.webContents)) {
        scheduleFlushWhenWindowLoads(win);
        return;
    }
    setPendingClick(undefined);
    win.webContents.send(IPC_CHANNELS.NOTIFICATION_CLICK, currentPending.payload);
}
function scheduleFlushWhenWindowLoads(win) {
    if (win.isDestroyed() || win.webContents.isDestroyed())
        return;
    if (windowsAwaitingLoad.has(win))
        return;
    windowsAwaitingLoad.add(win);
    const onLoaded = () => {
        windowsAwaitingLoad.delete(win);
        flushPendingClickToWindow(win);
    };
    const onClosed = () => {
        windowsAwaitingLoad.delete(win);
        win.webContents?.removeListener?.('did-finish-load', onLoaded);
        // 主窗口在加载完成前即被关闭时同步清空暂存载荷，避免遗留到后续新建窗口或跨账号恢复；
        // 非主窗口（如辅助弹窗）关闭时保留正在加载的主窗口暂存载荷。
        const currentMain = getMainWindow();
        if (!currentMain || currentMain === win || currentMain.isDestroyed()) {
            setPendingClick(undefined);
        }
    };
    win.webContents.once?.('did-finish-load', onLoaded);
    win.once?.('closed', onClosed);
}
function setupWindowCreatedObserver() {
    if (windowCreatedListenerInstalled || typeof app.on !== 'function')
        return;
    windowCreatedListenerInstalled = true;
    app.on('browser-window-created', (_event, win) => {
        hasObservedInitialWindow = true;
        if (!readValidPendingClick())
            return;
        scheduleFlushWhenWindowLoads(win);
    });
}
/**
 * A plain "open this session" click that its Session window can satisfy by
 * coming forward. Clicks that need more (a Bunny page, a jump to one message)
 * stay with the main window, which owns that navigation.
 */
function readSessionWindowClickTarget(data) {
    if (!data)
        return null;
    const action = data.action;
    if (action !== undefined && action !== 'navigate_to_session')
        return null;
    if (data.messageId !== undefined)
        return null;
    return readNotificationSessionId(data);
}
function activateAndDispatch(data) {
    // A local session open in an independent window takes a plain open click itself.
    const clickedSessionId = readSessionWindowClickTarget(data);
    if (clickedSessionId && focusSessionWindow(clickedSessionId))
        return;
    const win = getMainWindow();
    if (!win || win.isDestroyed()) {
        setPendingClick(data);
        const capturedPending = pendingClick;
        // 冷启动阶段 setupNotificationIPC 早于 auth-bootstrap 与 initial-window-activate，
        // 由原启动流程建窗并在 did-finish-load 后补发；运行期若主窗口已不存在则主动重建。
        if (hasObservedInitialWindow) {
            void Promise.resolve(windowManager?.createInitialWindow?.()).catch((error) => {
                console.warn('[Notification] Failed to recreate window for notification click:', error);
                if (pendingClick === capturedPending) {
                    setPendingClick(undefined);
                }
            });
        }
        return;
    }
    focusWindow(win);
    if (isSignedOutWindow(win) || !data || win.webContents.isDestroyed()) {
        setPendingClick(undefined);
        return;
    }
    if (isWebContentsLoaded(win.webContents)) {
        setPendingClick(undefined);
        win.webContents.send(IPC_CHANNELS.NOTIFICATION_CLICK, data);
        return;
    }
    setPendingClick(data);
    scheduleFlushWhenWindowLoads(win);
}
function setupWindowsNotificationActivation() {
    if (process.platform !== 'win32')
        return;
    // Electron 仅在首次访问 NotificationPresenter 时注册 Windows COM Toast Activator
    // （CoRegisterClassObject）。冷启动由通知拉起时必须立即触发注册，否则系统 COM 激活会超时。
    if (!Notification.isSupported())
        return;
    const handleActivation = Notification.handleActivation;
    if (typeof handleActivation !== 'function')
        return;
    handleActivation.call(Notification, (details) => {
        const parsed = parseWindowsActivationNotificationId(details);
        if (!parsed.shouldHandle)
            return;
        if (!parsed.id) {
            activateAndDispatch(undefined);
            return;
        }
        logger.info('[Notification] activated', parsed.id);
        if (wasRecentlyActivated(parsed.id))
            return;
        markRecentlyActivated(parsed.id);
        const payload = payloadStore?.get(parsed.id);
        releaseNotification(parsed.id);
        activateAndDispatch(payload);
    });
}
async function restoreDeliveredNotifications() {
    if (process.platform !== 'darwin')
        return;
    const getHistory = Notification.getHistory;
    if (typeof getHistory !== 'function')
        return;
    try {
        const delivered = await getHistory.call(Notification);
        const deliveredIds = new Set(delivered.map((notification) => notification.id));
        for (const notification of delivered) {
            retainNotification(notification, payloadStore?.get(notification.id));
        }
        payloadStore?.retainOnly(deliveredIds);
    }
    catch (error) {
        console.warn('[Notification] Failed to restore delivered notifications:', error);
    }
}
export function setupNotificationIPC() {
    setPendingClick(undefined);
    const existingWindow = getMainWindow();
    hasObservedInitialWindow = Boolean(existingWindow && !existingWindow.isDestroyed());
    payloadStore = new NotificationClickPayloadStore(path.join(app.getPath('userData'), 'notification-click-payloads.json'));
    setupWindowCreatedObserver();
    setupWindowsNotificationActivation();
    ipcMain.handle(IPC_CHANNELS.NOTIFICATION_SHOW, async (event, options) => {
        // One producer per app: the main window decides notifications for every
        // session; a Session window only displays its own conversation.
        if (isSessionWindowSender(event?.sender)) {
            return { success: false, error: 'not_notification_owner' };
        }
        try {
            // Keep startup non-blocking while preventing history cleanup from racing a new delivery.
            await notificationRestorePromise;
            const outcome = await showNotification(options);
            return outcome.shown
                ? { success: true }
                : { success: true, shown: false, reason: outcome.reason };
        }
        catch (error) {
            console.error('[Notification] Failed to show notification:', error);
            return { success: false, error: String(error) };
        }
    });
    if (process.platform === 'win32') {
        ipcMain.handle(IPC_CHANNELS.NOTIFICATION_TASK_VIEWED, async (event, data) => {
            if (event.sender !== getMainWindow()?.webContents)
                return;
            await notificationRestorePromise;
            const key = taskUpdateKey(data);
            const pending = key && findTaskUpdate(key);
            if (!pending)
                return;
            logger.info('[Notification] viewed', pending.id);
            releaseNotification(pending.id);
            try {
                pending.close();
            }
            catch (error) {
                logger.warn({ msg: '[Notification] dismiss failed', id: pending.id, error });
            }
        });
    }
    notificationRestorePromise = restoreDeliveredNotifications();
}
