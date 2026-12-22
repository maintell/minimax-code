import { captureMiniAppPageSnapshot } from "./miniapp-content-preview";
import { app, dialog, webContents as electronWebContents } from "electron";
import { sanitizeConsoleDiagnosticUrl, AgentBrowserControl, withTimeout, BROWSER_TIMEOUTS, AGENT_READ_ACTIONS, browserUserTakeoverError, miniAppNavigateBlockedError, PROGRAM_POPUP_WAIT_MS, PROGRAM_TAB_OPS, programTabResult, programUserTakeoverResult, programThrownResult, readProgramKeepOp, programTabFailure, PROGRAM_CARRYOVER_NOTICE, programCloseNotOwnedFailure, PROGRAM_READ_OPS, programOpTabId, programTabNotControlledError, PROGRAM_POPUP_POLL_MS, tabNotControlledError, CARRYOVER_NOTICE } from "@mavis/browser-core";
import { getConfig, resolveBrowserReadV2 } from "@mavis/config";
import { MINIAPP_ATTENTION_MAX_OPENING, MINIAPP_ATTENTION_MAX_TABS } from "./miniapp-attention";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserController } from "./controller";
import { createMiniAppWebviewWindow } from "./miniapp-webview-window.js";
import { closeBrowserGuest, browserGuestRegistry } from "./browser-guest-registry.js";
import { setBrowserTelemetryProcessSource } from "./browser-telemetry-runtime.js";
import { browserUrlScheme, browserUrlHost } from "./browser-telemetry.js";
import { onTelemetryDetach, onTelemetryTabDestroyed, onTelemetryTabSuspended, onTelemetryPageCrash, bindTelemetryResponsiveness, onTelemetryTabCreateFailed, onTelemetryTabCreated, onTelemetryTabResumed, onTelemetryTabLoaded, onTelemetryLoadFailed, onTelemetryGuestRebuild, onTelemetryAgentOperation } from "./embedded-browser-telemetry.js";
import { EmbeddedBrowserDownloadTracker } from "./embedded-browser-downloads.js";
import { BackgroundBrowserRenderHost, isBackgroundRenderForegroundClaim } from "./background-browser-render-host";
import { EmbeddedBrowserToolRuntime } from "./embedded-browser-tool-runtime";
import { getBrowserJsDialogGate } from "./browser-js-dialog-registry";
import { EMBEDDED_COMMENT_WORLD_ID, EMBEDDED_COMMENT_BRIDGE_SCRIPT, EMBEDDED_COMMENT_CONTROL_NAME, EMBEDDED_COMMENT_BRIDGE_API_KEY, normalizeCommentBridgeMessage } from "./embedded-comment-bridge";
import { loadEmbeddedPropsPanelScript } from "./embedded-props-panel";
import { IPC_CHANNELS } from "../../config/constants";
import { captureTabScreenshotWithoutAgentCursor, withDevicePreviewLease, bestEffortHideAgentCursor, isAgentCursorVisible, handleAgentCursorBridgeEvent, withAgentCursorHiddenForCapture, executeWithAgentExecutionGlow, executeWithAgentCursorLease, holdAgentProgramGlow, releaseAgentProgramGlow } from "./embedded-browser-agent-cursor";
import { windowManager } from "../../windows/manager";
import { getMainWindow } from "../../windows/mainWindow";
import { getCategoryLogger } from "../../utils/logger";
import { getBrowserHistoryStore } from "../browser-history";
import { EmbeddedBrowserHistoryRecorder } from "./embedded-browser-history-recorder";
import { readAgentBrowserHistory } from "./embedded-browser-agent-history";
import { openExternalTarget } from "../../utils/open-external-target";
import { PersistentBrowserRegistry, normalizePersistedBrowserUrl, trimNavigationSnapshotToActiveEntry, MAX_PERSISTED_BROWSER_HISTORY_ENTRIES, createPersistentBrowserRegistry } from "./persistent-browser-registry";
import { ENABLE_BROWSER_INPUT_DIAGNOSTICS, safeError, nowMs, normalizeBrowserTarget, urlHost, OFFSCREEN_BOUNDS, presentationLoadError, normalizeCommentSelectionMode, normalizeCommentKeys, normalizeCommentRevisions, normalizeUrl, isWithinAgentKeepalive, HIDDEN_SWEEP_INTERVAL_MS, MAX_HIDDEN_TABS, AGENT_OPERATION_KEEPALIVE_MS, SELECTED_TAB_PROTECTION_MS, HIDDEN_LOADING_GRACE_MS, finiteNumber, DEFAULT_BOUNDS, isMainDocumentNavigation, asRecord, asString, asCommentRenumberMap, asNumber, normalizeCommentPayload, PENDING_COMMENT_EVENT_LIMIT, assertBrowserTabBelongsToSession, AGENT_BROWSER_ACTIONS } from "./embedded-browser-manager-helpers";
import { setTabDevicePreviewMode, updateTabDevicePreview } from "./embedded-browser-device-preview";
import { resolveElectronBrowserActionRoute } from "./electron-browser-route-policy";
import { EmbeddedBrowserResourceDiagnostics } from "./embedded-browser-resource-diagnostics";
import { EmbeddedBrowserAdaptiveBudget } from "./embedded-browser-adaptive-budget";
import { capturePageResume, restorePageResume } from "./embedded-browser-page-resume";
import { safeEmbeddedBrowserFaviconUrl } from "./embedded-browser-tab-metadata";
import { runFindInPage, createEmbeddedBrowserFindReporter, toEmbeddedBrowserFindResult, pendingEmbeddedBrowserFindResult, isEmbeddedBrowserFindShortcut } from "./embedded-browser-find";
import { claimsEmbeddedBrowserReloadShortcut, isEmbeddedBrowserReloadShortcut, runEmbeddedBrowserPageReload } from "./embedded-browser-reload";
import { matchesEmbeddedBrowserPageShortcutAction, forwardEmbeddedBrowserPageShortcut } from "./embedded-browser-host-shortcut";
import { isAgentInputActive } from "./agent-input-marker";
import { isUserScrollGuarded, setUserScrollGuard } from "./agent-scroll-guard";
import { isDetachedWindowInView, openDetachedWindow, attachDetachedTab, releaseDetachedWindow, closeKeptDetachedWindow, bindKeptDetachedWindow, adoptDetachedWindow, showDetachedPlaceholder, hideDetachedPlaceholder, closeDetachedWindow } from "./miniapp-detached-window";
import { registerMiniAppLoopbackAuth } from "./miniapp-loopback-auth";
import { MiniAppDevicePermissionGate } from "./miniapp-device-permissions";
import { presentMiniAppWindowMinimized, revealMiniAppWindow, setMiniAppWindowChecklistOpen, readMiniAppWindowState, updateMiniAppWindow, focusMiniAppWindow, syncMiniAppWindowClickThrough } from "./miniapp-window-handle";
const logger = getCategoryLogger('archon');
/** show_tab waits this long for the renderer to put the page on screen. */
const SHOW_TAB_TIMEOUT_MS = 4000;
const SHOW_TAB_POLL_MS = 100;
const INPUT_BLOCKED_NOTICE_INTERVAL_MS = 1000;
const browserInputDiagnosticLogger = getCategoryLogger('archon', 'browser-input');
const browserNavigationDiagnosticLogger = getCategoryLogger('archon', 'browser-navigation');
class BrowserCommentBackpressureError extends Error {
}
/**
 * The webview page went away mid-operation (host document reload or guest
 * crash). Uses the transport-closed interruption code so callers report it as
 * an interrupted Browser action rather than a generic failure.
 */
function browserPageDestroyedError(label) {
    return Object.assign(new Error(`BROWSER_PAGE_DESTROYED: Browser page was destroyed during ${label}`), { code: 'BROWSER_TRANSPORT_CLOSED' });
}
const MAX_PAGE_DIAGNOSTIC_TEXT_CHARS = 4096;
const COMMENT_SCREENSHOT_MAX_EDGE = 1280;
const COMMENT_SCREENSHOT_JPEG_QUALITY = 80;
/** How long turning comment mode off waits for the page's queued comment events. */
const COMMENT_QUEUE_DRAIN_TIMEOUT_MS = 3000;
const BROWSER_NAVIGATION_DIAGNOSTIC_WORLD_ID = 1004;
const SECURITY_CHALLENGE_SIGNALS = [
    '访问受到安全保护',
    '访问安全验证',
    '当前请求存在风险',
    '完成安全验证后继续访问',
];
const SECURITY_CHALLENGE_REQUEST_ID_PATTERN = /(?:请求|request)\s*id\s*[:：]?\s*([a-z0-9_-]{6,64})/iu;
function sanitizeBrowserNavigationUrl(value) {
    if (/^data:/iu.test(value))
        return 'data:[REDACTED]';
    if (/^blob:/iu.test(value)) {
        return `blob:${sanitizeConsoleDiagnosticUrl(value.slice('blob:'.length))}`;
    }
    return sanitizeConsoleDiagnosticUrl(value);
}
async function readBrowserSecurityChallengeSummary(webContents, title) {
    const signal = SECURITY_CHALLENGE_SIGNALS.find((candidate) => title.includes(candidate));
    if (!signal || webContents.isDestroyed())
        return { detected: false };
    const requestIdResult = await webContents.executeJavaScriptInIsolatedWorld(BROWSER_NAVIGATION_DIAGNOSTIC_WORLD_ID, [
        {
            code: `(() => {
          const bodyText = typeof document.body?.innerText === 'string'
            ? document.body.innerText.slice(0, ${MAX_PAGE_DIAGNOSTIC_TEXT_CHARS})
            : '';
          return bodyText.match(new RegExp(${JSON.stringify(SECURITY_CHALLENGE_REQUEST_ID_PATTERN.source)}, 'iu'))?.[1] ?? null;
        })()`,
        },
    ], false);
    const requestId = typeof requestIdResult === 'string' && /^[a-z0-9_-]{6,64}$/iu.test(requestIdResult)
        ? requestIdResult
        : undefined;
    return { detected: true, signal, ...(requestId ? { requestId } : {}) };
}
/**
 * Host-document anchor key for a tab's webview. Mirrors `webviewAnchorKeyForTab`
 * in the UI; kept inline because Main may only import types from the ESM-only
 * `@mavis/shared/browser-webview` subpath.
 */
function browserWebviewAnchorKey(tabId) {
    return `browser-tab:${tabId}`;
}
/** A refusal for several pages reports the strongest reason first. */
const MINIAPP_SLEEP_REFUSAL_ORDER = [
    'visible',
    'loading',
    'busy',
];
const MAX_IN_MEMORY_HISTORY_PAGE_STATE_BYTES = 4 * 1024 * 1024;
/** Covers the 30s page load timeout of a page opened by an Agent action. */
const AGENT_PAGE_OPEN_SETTLE_TIMEOUT_MS = 35000;
/**
 * How long a Mini App open waits for the runtime to acknowledge that a page is opening. Past it
 * the open goes on; the broker request keeps its own deadline.
 */
const MINIAPP_OPENING_REPORT_TIMEOUT_MS = 2000;
/**
 * A Browser program keeps the glow on between its ops. Without its end signal
 * the glow goes off after this idle time; a running program (its start
 * signal came) only after the long idle time, in case its end never arrives.
 */
const PROGRAM_GLOW_IDLE_MS = 2000;
const RUNNING_PROGRAM_GLOW_IDLE_MS = 60000;
/** Agent clicks (direct actions and program ops) whose late target=_blank page is the Agent's. */
const AGENT_CLICK_ACTIONS = {
    click: true,
    double_click: true,
    triple_click: true,
    click_and_wait_for_navigation: true,
    dblclick: true,
    mouseClick: true,
};
/** Upper bound for aborted operations on a lost webview page to unwind before rebuild. */
const WEBVIEW_RECOVERY_OPERATION_SETTLE_MS = 2000;
/** A foreground Browser tab rebuilds itself after a renderer crash at most once per window. */
const CRASHED_TAB_REBUILD_WINDOW_MS = 60000;
/** Operations that synthesize key or text input and therefore need the page to own focus. */
const MINI_APP_EXTERNAL_LINK_ACTIVATION_MS = 5000;
const MINI_APP_LINK_BLOCKED_CODE = 'MINIAPP_LINK_BLOCKED';
const MINI_APP_LINK_BLOCKED_MESSAGE = 'This link cannot open in a new tab. Use the preview or other controls inside the Mini App.';
export class EmbeddedBrowserManager {
    setShortcutOverridesProvider(provider) {
        this.getShortcutOverrides = provider;
    }
    constructor(options = {}) {
        this.tabs = new Map();
        this.widgetPlacements = new Map();
        this.widgetOwners = new Map();
        this.sessions = new Map();
        this.activeTabId = null;
        this.latestShowLayoutCommandId = 0;
        this.hostWindow = null;
        this.hostWebContentsId = null;
        this.hostZoomFactor = 1;
        this.hostWindowDisposers = [];
        this.lastGetStateDiagnosticKey = null;
        this.lastBoundsDiagnosticKey = null;
        this.hiddenSweepTimer = null;
        /** Only operations in this call's async chain are Agent-driven. */
        this.agentToolScope = new AsyncLocalStorage();
        this.destroyingTabIds = new Set();
        this.suspendingTabIds = new Set();
        this.coldResumeSnapshots = new Map();
        this.pagelessTabs = new Map();
        /** When each crashed foreground tab last rebuilt itself, to stop a crash-rebuild loop. */
        this.crashedTabRebuildAt = new Map();
        /** Webview tabs whose guest renderer died; their page is rebuilt once it is destroyed. */
        this.crashedWebviewRebuildTabIds = new Set();
        /** Opens in progress per plugin; reported as `opening` until each open ends. */
        this.miniAppOpenings = new Map();
        this.resumingTabs = new Map();
        this.recoveringWebviewTabs = new Map();
        /**
         * Abort handles for in-flight tab operations. A webview page that disappears
         * unexpectedly (host reload, guest crash) ends them at once instead of
         * letting them poll a destroyed page until their own deadline.
         */
        this.tabOperationAborts = new Map();
        /**
         * Latest page-search request per tab id. A search waiting for its page to be
         * restored is dropped when another search or a stop for that tab came in.
         */
        this.findGenerations = new Map();
        this.findGenerationSequence = 0;
        // A finished download may make a protected hidden tab reclaimable again.
        this.downloads = new EmbeddedBrowserDownloadTracker(() => this.ensureHiddenSweepTimer());
        this.ensuringSessionTabs = new Map();
        /** Latest adoptSession target per source session, so in-flight restores keep the new owner. */
        this.adoptedSessions = new Map();
        /** Pages opened by an in-flight Agent action; that action returns after they settle. */
        this.agentPageOpens = new Map();
        /** The tab each session's Browser program glows on, and when that glow lapses. */
        this.programGlows = new Map();
        /** Sessions whose Browser program reported its start and not yet its end. */
        this.runningPrograms = new Set();
        this.creatingTabs = new Map();
        this.miniAppOperationTails = new Map();
        this.miniAppWindowTransfers = new Set();
        this.miniAppOperationControllers = new Map();
        this.miniAppOperationEpochs = new Map();
        this.miniAppVisibilityListeners = new Set();
        this.miniAppHostEndListeners = new WeakMap();
        this.miniAppPermissionListeners = new Set();
        this.miniAppLoopbackAuth = new Map();
        this.miniAppLoopbackAuthSessions = new WeakSet();
        this.miniAppDevicePermissionSessions = new WeakSet();
        this.navigationDiagnostics = new Map();
        this.nextTabId = 1;
        this.nextCommentEventId = 1;
        /** Whether the property inspector opens expanded; shared by every tab. */
        this.propsPanelExpanded = false;
        /** The page reported a toggle this run; renderer seeds no longer apply. */
        this.propsPanelPreferenceKnown = false;
        /** Agent tab lease, page ownership and turn-end tidying per session. */
        this.agentControl = new AgentBrowserControl((sessionId, snapshot) => this.notifyAgentControlChanged(sessionId, snapshot));
        /** Tabs the Agent is closing; their close never counts as a user takeover. */
        this.agentClosingTabIds = new Set();
        /** Page each session's Agent controlled last, so a moved lease can clear its cursor. */
        this.lastControlledTabIdBySession = new Map();
        /** Tabs the user is closing (tab strip close); closing the controlled tab is a takeover. */
        this.userClosingTabIds = new Set();
        /** Popup outcomes during the current Agent action. */
        this.questionnaireHandoffs = new Map();
        this.agentTabOutcomes = new Map();
        this.inputBlockedNotifiedAt = new Map();
        this.getShortcutOverrides = () => ({});
        this.lastResourceDiagnosticPressure = 'normal';
        this.navigationHistoryClearEpoch = 0;
        this.registry = options.registry ?? new PersistentBrowserRegistry();
        this.backgroundRenderHost = options.backgroundRenderHost ?? new BackgroundBrowserRenderHost();
        this.isAgentCursorEnabled = options.isAgentCursorEnabled ?? (() => true);
        this.onMiniAppAttentionChanged = options.onMiniAppAttentionChanged ?? (() => undefined);
        this.historyRecorder = new EmbeddedBrowserHistoryRecorder(options.historySink ?? (() => null), {
            warn: (payload) => logger.warn(payload),
        });
        this.historyReader = options.historyReader ?? (() => null);
        // Dynamic: `miniapp-surface` imports this module (a static import would be circular) and pulls
        // in the Utility bridge, which this module must not load just by being imported.
        this.reopenMiniAppTab =
            options.reopenMiniAppTab ??
                (async (target) => (await import('./miniapp-surface')).openManagedMiniAppSurface(target));
        this.controllerFactory =
            options.controllerFactory ??
                (() => new BrowserController({
                    getShortcutOverrides: () => this.getShortcutOverrides(),
                }));
        this.miniAppDevicePermissions = new MiniAppDevicePermissionGate({
            resolvePlugin: (contents) => this.identifyMiniAppPage(contents),
            // Dynamic for the same reason as `loadWindowMemory`: the Utility bridge must not be
            // loaded just by importing this module.
            switches: options.miniAppPermissionSwitches ?? {
                isEnabled: async (pluginId, permission) => (await import('./miniapp-permission-switches'))
                    .createUtilityMiniAppPermissionSwitches()
                    .isEnabled(pluginId, permission),
                enabledPermissions: async (pluginId) => (await import('./miniapp-permission-switches'))
                    .createUtilityMiniAppPermissionSwitches()
                    .enabledPermissions(pluginId),
            },
        });
        // Dynamic: miniapp-surface imports this module.
        this.readMiniAppCredential =
            options.readMiniAppCredential ??
                (async (pluginId) => (await import('./miniapp-surface')).readRunningMiniAppCredential(pluginId));
        this.detachedWindowHost = {
            createWindow: (_tab, windowOptions) => createMiniAppWebviewWindow(windowOptions, {
                onHostRecovering: (host) => this.clearMiniAppPopoutChecklistOpen(host),
            }),
            transferPage: async (tab, target, bounds, signal) => {
                if (!('webContents' in target))
                    throw new Error('BROWSER_WEBVIEW_HOST_REQUIRED');
                await this.rebuildWebviewTab(tab, target, bounds, signal, target === tab.detachedWindow ? 'detach' : 'attach');
            },
            requestClose: (tab) => this.requestMiniAppWindowClose(tab),
            // Dynamic: `window-state/miniapp-bounds` pulls in desktop storage, which
            // generic browser-tab code must never eagerly load just by importing this
            // module (see "Embedded browser module boundary" in the test suite).
            loadWindowMemory: () => import('../window-state/miniapp-bounds'),
            claimForeground: (tab) => this.backgroundRenderHost.claimForeground(tab.controller),
            requireCurrentTab: (tab) => {
                if (this.tabs.get(tab.tabId) !== tab)
                    throw miniAppTabNotFoundError();
            },
            getHostWindow: () => this.getHostWindow(),
            markTabHidden: (tab) => this.markTabHidden(tab),
            parkOtherVisibleInlineTabs: (tab, reason) => {
                this.parkOtherVisibleInlineTabs(tab, reason);
            },
            onVisibilityChanged: (tab) => {
                this.notifyMiniAppAttention(tab);
                this.notifyMiniAppVisibility();
            },
            isAppQuitting: () => windowManager.isAppQuitting(),
        };
        this.adaptiveBudget = options.adaptiveBudget ?? new EmbeddedBrowserAdaptiveBudget();
        this.browserResourceDiagnostics = new EmbeddedBrowserResourceDiagnostics({
            getTabs: () => Array.from(this.tabs.values()).map((tab) => ({
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                hidden: tab.hiddenAt !== null,
                operationCount: tab.operationCount ?? 0,
                webContents: this.getWebContents(tab),
            })),
            log: (snapshot) => browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserResource] sample',
                ...snapshot,
            }),
            // Full snapshots enumerate every Electron process and WebContents. Keep
            // the interval for unpackaged diagnostics only; packaged builds still
            // sample lifecycle events, crashes and memory-pressure transitions.
            periodicSamplingEnabled: !app.isPackaged && ENABLE_BROWSER_INPUT_DIAGNOSTICS,
        });
        this.toolRuntime = new EmbeddedBrowserToolRuntime({
            requireBrowserTab: (target, runtimeOptions) => this.requireBrowserTab(target, runtimeOptions),
            resolveBrowserTab: (target, runtimeOptions) => this.resolveBrowserTab(target, runtimeOptions),
            goBack: (target, signal) => this.goBack(target, signal, 'agent'),
            goForward: (target, signal) => this.goForward(target, signal, 'agent'),
            reload: (target, signal) => this.reload(target, signal, 'agent'),
            withTabOperation: (tab, label, operation, runtimeOptions) => this.withTabOperation(tab, label, operation, runtimeOptions),
            refreshTabState: (tab) => this.refreshTabState(tab),
            clearRequestedUrlForNavigation: (tab, nextUrl) => this.clearRequestedUrlForNavigation(tab, nextUrl),
            getWebContents: (tab) => this.getWebContents(tab),
            ensureTabPage: async (tab) => {
                const current = this.getWebContents(tab);
                if (current && !current.isDestroyed())
                    return;
                const host = tab.detachedWindow ?? this.resolveParentWindow();
                if (host && 'webContents' in host)
                    await this.ensureWebviewPage(tab);
            },
            captureMiniAppPage: (tab, contents) => {
                try {
                    const page = this.captureMiniAppPage(contents, contents.mainFrame);
                    return page?.tab === tab ? page.isCurrent : null;
                }
                catch {
                    return null;
                }
            },
            captureTabScreenshot: (tab, params, signal) => captureTabScreenshotWithoutAgentCursor(tab, params ?? {}, (target) => this.getWebContents(target), signal),
            isBrowserReadV2Enabled: options.isBrowserReadV2Enabled ?? (() => false),
        });
    }
    /**
     * Opens a Plugin-owned Mini App in the existing native Browser surface.
     * The renderer receives only the safe tab summary; loopback launch
     * coordinates remain in Electron main.
     */
    async openMiniAppTab(input) {
        input.signal?.throwIfAborted();
        assertMiniAppGenerationCurrent(input.isGenerationCurrent);
        const sessionId = input.sessionId.trim();
        if (!sessionId)
            throw new Error('Mini App requires an active session');
        const pluginId = input.miniApp.pluginId.trim();
        if (!pluginId)
            throw new Error('Mini App requires a plugin');
        return this.runMiniAppTargetOperation({
            sessionId,
            pluginId,
            signal: input.signal,
            isGenerationCurrent: input.isGenerationCurrent,
        }, (revocationSignal) => this.openReportedMiniAppTab(input, sessionId, revocationSignal));
    }
    /**
     * Presents a Mini App tab of `sessionId` the way an open does: selects it in the session and
     * reveals its pop-out window. For a tab an open made without presenting (`present: false`).
     * `minimized` (autostart) puts a hidden pop-out in the Dock / taskbar without taking focus.
     */
    presentMiniAppTab(input) {
        const tab = this.tabs.get(input.tabId);
        if (!tab?.miniApp || tab.sessionId !== input.sessionId || this.isUncommittedMiniAppTab(tab))
            throw miniAppTabNotFoundError();
        this.markTabSessionSelected(tab);
        const detachedWindow = tab.detachedWindow;
        if (!detachedWindow || detachedWindow.isDestroyed())
            return;
        if (input.minimized)
            presentMiniAppWindowMinimized(detachedWindow);
        else
            revealMiniAppWindow(detachedWindow);
    }
    waitForMiniAppVisible(sessionId, tabId) {
        const tab = this.tabs.get(tabId);
        if (!tab?.miniApp || tab.sessionId !== sessionId)
            return Promise.resolve(false);
        return new Promise((resolve) => {
            const finish = (shown) => {
                clearTimeout(timeout);
                this.miniAppVisibilityListeners.delete(check);
                resolve(shown);
            };
            const check = () => {
                if (this.tabs.get(tabId) !== tab || tab.sessionId !== sessionId || tab.lastLoadError) {
                    finish(false);
                }
                else if (tab.detachedWindow
                    ? isDetachedWindowInView(tab.detachedWindow)
                    : this.sessions.get(sessionId)?.visibleTabId === tabId) {
                    finish(true);
                }
            };
            const timeout = setTimeout(() => finish(false), SHOW_TAB_TIMEOUT_MS);
            this.miniAppVisibilityListeners.add(check);
            check();
        });
    }
    async captureMiniAppPreview(input) {
        const tab = this.resolveBrowserTab({ sessionId: input.sessionId, tabId: input.tabId });
        if (!tab || tab.miniApp?.miniApp.pluginId !== input.pluginId)
            return null;
        return captureMiniAppPageSnapshot(tab, () => this.tabs.get(tab.tabId) === tab);
    }
    async publishMiniAppPreview(tab) {
        if (!tab.miniApp || !tab.sessionId || tab.hiddenAt !== null)
            return;
        try {
            // Lazy: generic browser module loading must not initialize desktop storage.
            const { getUserInfo } = await import('../../ipc/storage.ipc');
            const accountId = getUserInfo().realUserID;
            if (!accountId)
                return;
            const pluginId = tab.miniApp.miniApp.pluginId;
            const snapshot = await this.captureMiniAppPreview({
                sessionId: tab.sessionId,
                pluginId,
                tabId: tab.tabId,
            });
            const host = this.getHostWindow();
            if (snapshot &&
                this.tabs.get(tab.tabId) === tab &&
                getUserInfo().realUserID === accountId &&
                host &&
                !host.isDestroyed()) {
                host.webContents.send(IPC_CHANNELS.MINIAPP_PREVIEW_CAPTURED, {
                    accountId,
                    pluginId,
                    snapshot,
                });
            }
        }
        catch {
            // Preview persistence is optional; never prevent a lifecycle action.
        }
    }
    async captureMiniAppPreviewBeforeStop(pluginId) {
        const visible = [...this.tabs.values()]
            .filter((tab) => tab.miniApp?.miniApp.pluginId === pluginId && tab.hiddenAt === null)
            .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
        if (visible[0])
            await this.publishMiniAppPreview(visible[0]);
    }
    /** Desktop widgets share the existing managed pages, without the browser panel's exclusive reveal. */
    async presentMiniAppWidget(input, layoutContext) {
        const tab = this.resolveBrowserTab({ sessionId: input.sessionId, tabId: input.tabId });
        if (!tab || tab.miniApp?.miniApp.pluginId !== input.pluginId) {
            throw Object.assign(new Error('Mini App target is unavailable'), { code: 'not_found' });
        }
        if (input.compact && input.bounds && !tab.miniApp.miniApp.widget) {
            throw Object.assign(new Error('Mini App has no desktop widget'), { code: 'invalid_request' });
        }
        this.widgetOwners.set(tab.tabId, layoutContext.hostWebContentsId);
        const revision = Symbol('miniapp-widget-placement');
        this.widgetPlacements.set(tab.tabId, revision);
        if (!input.bounds) {
            this.hide({ sessionId: input.sessionId, tabId: input.tabId });
            return;
        }
        // A stale preview resize must not resize or reparent the popped-out page.
        if (tab.detachedWindow)
            return;
        const current = () => this.tabs.get(tab.tabId) === tab &&
            this.widgetPlacements.get(tab.tabId) === revision &&
            !tab.detachedWindow;
        if (!current())
            return;
        await this.backgroundRenderHost.claimForeground(tab.controller);
        if (!current())
            return;
        const bounds = this.normalizeBounds(input.bounds, undefined, layoutContext);
        // Authored responsive widgets keep readable CSS pixels; never shrink a whole website.
        await tab.controller.setZoomFactor(1);
        if (!current())
            return;
        await this.showTab(tab, bounds, {
            parkOtherTabs: false,
            preserveAgentTarget: true,
            shouldCommit: current,
        });
    }
    destroyMiniAppWidgetsForHost(hostWebContentsId) {
        for (const [tabId, owner] of this.widgetOwners) {
            if (owner !== hostWebContentsId)
                continue;
            const tab = this.tabs.get(tabId);
            this.widgetOwners.delete(tabId);
            // Popped-out pages belong to their independent windows after host navigation.
            if (tab && !tab.detachedWindow)
                this.destroyTab(tab, 'host-navigation');
        }
    }
    async refreshMiniAppTab(input) {
        const sessionId = input.sessionId.trim();
        const pluginId = input.pluginId.trim();
        return this.runMiniAppTargetOperation({ sessionId, pluginId }, async (signal) => {
            const tab = this.requireMiniAppTabBySession(sessionId, pluginId);
            // Read after dequeue so a restart while waiting is picked up. A new-run navigation
            // rechecks the credential at its execution boundary before changing this tab's identity.
            const credential = await input.readCredential?.();
            if (credential)
                this.syncMiniAppLoopbackCredential(pluginId, credential);
            const previousMiniApp = tab.miniApp;
            const readCredential = input.readCredential;
            const runId = credential?.runId;
            if (credential &&
                readCredential &&
                previousMiniApp &&
                typeof runId === 'string' &&
                runId.length > 0 &&
                runId !== previousMiniApp.runId &&
                credential.origin === previousMiniApp.origin) {
                await this.navigateMiniAppLaunch(tab, { ...previousMiniApp, runId }, {
                    url: tab.url,
                    label: 'miniapp-refresh',
                    operationSignal: signal,
                    readCredential: async () => {
                        const current = await readCredential();
                        if (!current || current.runId !== runId || current.origin !== credential.origin)
                            throw new Error('Mini App changed during refresh');
                        return { ...current, runId };
                    },
                });
                return this.miniAppTabSummary(tab);
            }
            tab.lastLoadError = null;
            await this.withTabOperation(tab, 'miniapp-refresh', () => tab.controller.reload(), {
                signal,
            });
            this.refreshTabState(tab);
            return this.miniAppTabSummary(tab);
        });
    }
    notifyMiniAppPresentation(tab) {
        const pluginId = tab.miniApp?.miniApp.pluginId;
        if (!pluginId || !tab.sessionId)
            return;
        this.getHostRenderer()?.send(IPC_CHANNELS.MINIAPP_PRESENTATION_CHANGED, {
            sessionId: tab.sessionId,
            pluginId,
            tabId: tab.tabId,
            detached: Boolean(tab.detachedWindow),
            presentationRevision: tab.presentationRevision,
        });
    }
    /** Moves the existing Mini App WebContents into its own window; repeated calls are no-ops. */
    async detachMiniAppTab(input) {
        const sessionId = input.sessionId.trim();
        const pluginId = input.pluginId.trim();
        this.assertMiniAppWindowTransferAvailable(this.resolveMiniAppTabBySession(sessionId, pluginId));
        return this.runMiniAppWindowTransferOperation({ sessionId, pluginId }, async (signal) => {
            const tab = this.requireMiniAppTabBySession(sessionId, pluginId);
            await this.moveMiniAppToWindow(tab, signal, input);
            return this.miniAppTabSummary(tab);
        });
    }
    /** Returns a detached Mini App page to the File Panel host; repeated calls are no-ops. */
    async attachMiniAppTab(input) {
        const sessionId = input.sessionId.trim();
        const pluginId = input.pluginId.trim();
        this.assertMiniAppWindowTransferAvailable(this.resolveMiniAppTabBySession(sessionId, pluginId));
        return this.runMiniAppWindowTransferOperation({ sessionId, pluginId }, async (signal) => {
            // A page that slept in its pop-out has no page to move: the tab stays asleep in the panel.
            const sleeping = this.resolveMiniAppTabBySession(sessionId, pluginId)
                ? undefined
                : this.findSleepingMiniAppTab(sessionId, pluginId);
            if (sleeping) {
                this.closeSleepingMiniAppWindow(sleeping);
                return sleepingMiniAppSurfaceSummary(sleeping);
            }
            const tab = this.requireMiniAppTabBySession(sessionId, pluginId);
            await this.moveMiniAppToPanel(tab, signal);
            return this.miniAppTabSummary(tab);
        });
    }
    async moveMiniAppToWindow(tab, signal, options = {}) {
        if (tab.detachedWindow)
            return;
        await this.runMiniAppWindowTransfer(tab, signal, async () => {
            this.widgetPlacements.delete(tab.tabId);
            await openDetachedWindow(this.detachedWindowHost, tab, signal, options.initialSize, options.userActivated, options.reveal);
            if (tab.detachedWindow)
                onTelemetryDetach(tab);
        });
        this.notifyMiniAppPresentation(tab);
        this.notifyMiniAppVisibility();
    }
    async moveMiniAppToPanel(tab, signal) {
        if (tab.detachedWindow) {
            await this.publishMiniAppPreview(tab);
            signal.throwIfAborted();
            if (this.tabs.get(tab.tabId) !== tab)
                throw miniAppTabNotFoundError();
            const revision = tab.presentationRevision;
            await this.runMiniAppWindowTransfer(tab, signal, () => Promise.resolve(attachDetachedTab(this.detachedWindowHost, tab, signal)));
            if (tab.presentationRevision !== revision)
                this.notifyMiniAppPresentation(tab);
        }
        this.notifyMiniAppVisibility();
    }
    /** Closing a window closes its page; the application's backend keeps running. */
    requestMiniAppWindowClose(tab) {
        const window = tab.detachedWindow;
        if (!window || !tab.sessionId || !tab.miniApp)
            return;
        const target = { sessionId: tab.sessionId, pluginId: tab.miniApp.miniApp.pluginId };
        let destroying = false;
        const isCurrent = () => this.tabs.get(tab.tabId) === tab && (tab.detachedWindow === window || destroying);
        const close = (revokeMiniAppOperation) => {
            if (!isCurrent() || !tab.sessionId || !tab.miniApp)
                return;
            const { sessionId, tabId } = tab;
            const { pluginId } = tab.miniApp.miniApp;
            // Teardown can throw after disposing the window. Allow the fallback to finish that tab.
            destroying = true;
            this.destroyTab(tab, 'explicit', { revokeMiniAppOperation });
            this.notifyMiniAppWindowClosed({ sessionId, pluginId, tabId });
            this.registry.flush();
        };
        // A return to the panel can win the queue without replacing the tab.
        void this.runMiniAppTargetOperation(target, async () => {
            if (!isCurrent())
                return;
            await withTimeout(() => this.publishMiniAppPreview(tab), 250, 'miniapp-close-preview').catch(() => undefined);
            close(false);
        }).catch(() => close(true));
    }
    notifyMiniAppWindowClosed(target) {
        const { sessionId, tabId } = target;
        if (this.tabs.has(tabId) || this.pagelessTabs.has(tabId))
            return;
        const hasOpenMiniApp = [...this.tabs.values()].some((tab) => tab.sessionId === sessionId && tab.miniApp && !this.isUncommittedMiniAppTab(tab)) || this.sleepingMiniAppRecords().some((record) => record.sessionId === sessionId);
        try {
            this.getHostRenderer()?.send(IPC_CHANNELS.MINIAPP_PRESENTATION_CHANGED, {
                ...target,
                closed: true,
                sessionClosed: this.isBrowserSessionClosed(sessionId),
                hasOpenMiniApp,
            });
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] Mini App window close notification failed: ${safeError(error)}`);
        }
    }
    /**
     * Cmd/Ctrl+R inside a Mini App page reloads it the same way as the Mini App
     * refresh button: the loopback credential of the run now serving the plugin
     * is re-read first, so a restarted run does not answer the reload with 401.
     */
    bindMiniAppPageReload(tab) {
        const pluginId = tab.miniApp?.miniApp.pluginId;
        const sessionId = tab.sessionId;
        if (!pluginId || typeof sessionId !== 'string')
            return;
        tab.controller.setOnRequestPageReload?.(() => {
            void this.refreshMiniAppTab({
                sessionId,
                pluginId,
                readCredential: () => this.readMiniAppCredential(pluginId),
            }).catch((error) => logger.warn({
                msg: '[MiniApp] Page reload shortcut failed',
                tabId: tab.tabId,
                error: safeError(error),
            }));
        });
    }
    requireMiniAppTabBySession(sessionId, pluginId) {
        const tab = this.resolveMiniAppTabBySession(sessionId, pluginId);
        if (!tab?.miniApp)
            throw miniAppTabNotFoundError();
        return tab;
    }
    assertMiniAppWindowTransferAvailable(tab) {
        if (tab?.windowTransferPhase || tab?.transferringPage || tab?.rebuildingPage) {
            throw Object.assign(new Error('Mini App window is already changing'), { code: 'busy' });
        }
    }
    async runMiniAppWindowTransferOperation(target, operation) {
        const key = miniAppTargetKey(target.sessionId, target.pluginId);
        if (this.miniAppWindowTransfers.has(key)) {
            throw Object.assign(new Error('Mini App window is already changing'), { code: 'busy' });
        }
        this.miniAppWindowTransfers.add(key);
        try {
            return await this.runMiniAppTargetOperation(target, operation);
        }
        finally {
            this.miniAppWindowTransfers.delete(key);
        }
    }
    async runMiniAppWindowTransfer(tab, signal, move) {
        this.assertMiniAppWindowTransferAvailable(tab);
        signal.throwIfAborted();
        this.detachedWindowHost.requireCurrentTab(tab);
        this.assertMiniAppWindowTransferAvailable(tab);
        const controller = tab.controller;
        const generation = tab.navigationGeneration;
        tab.windowTransferPhase = 'preparing';
        try {
            // Stop Browser work before swapping its controller. Page requests/subscriptions end
            // through their existing destruction handlers only when the replacement is committed.
            this.abortTabOperations(tab, 'miniapp-window-transfer');
            const settled = await this.waitForTabOperationsToSettle(tab, WEBVIEW_RECOVERY_OPERATION_SETTLE_MS);
            signal.throwIfAborted();
            this.detachedWindowHost.requireCurrentTab(tab);
            if (tab.controller !== controller || tab.navigationGeneration !== generation) {
                throw new Error('BROWSER_WEBVIEW_STALE_TRANSFER');
            }
            if (!settled)
                throw new Error('BROWSER_WEBVIEW_TRANSFER_OPERATION_TIMEOUT');
            await move();
        }
        finally {
            delete tab.windowTransferPhase;
        }
    }
    /**
     * The managed Mini App tab whose own main frame sent an IPC, or null. The
     * origin comes from Electron, never from a field the page supplies.
     */
    resolveMiniAppSenderTab(sender, senderFrame) {
        try {
            if (sender.isDestroyed() ||
                !senderFrame ||
                senderFrame.detached ||
                senderFrame !== sender.mainFrame) {
                return null;
            }
            const tab = Array.from(this.tabs.values()).find((candidate) => this.getWebContents(candidate) === sender);
            if (!tab?.miniApp ||
                tab.transferringPage ||
                tab.windowTransferPhase === 'preparing' ||
                new URL(senderFrame.url).origin !== tab.miniApp.origin ||
                new URL(sender.getURL()).origin !== tab.miniApp.origin) {
                return null;
            }
            return tab;
        }
        catch {
            // Reading a frame or WebContents can race with Chromium teardown.
            return null;
        }
    }
    /**
     * The Mini App whose page a WebContents shows, judged like a page IPC sender: its main frame
     * must still be on the launch origin. Null for a plain browser tab or a navigated-away page.
     */
    identifyMiniAppPage(contents) {
        if (!contents)
            return null;
        try {
            // `mainFrame` itself throws once the WebContents is destroyed.
            const tab = this.resolveMiniAppSenderTab(contents, contents.mainFrame);
            return tab?.miniApp ? { pluginId: tab.miniApp.miniApp.pluginId } : null;
        }
        catch {
            return null;
        }
    }
    /** The live page of a managed Mini App tab, for Main-initiated pushes. Null while asleep or gone. */
    miniAppTabPage(tabId) {
        const tab = this.tabs.get(tabId);
        if (!tab?.miniApp || tab.miniApp.stoppedRunId === tab.miniApp.runId)
            return null;
        const page = this.getWebContents(tab);
        if (!page || page.isDestroyed())
            return null;
        return { page, runId: tab.miniApp.runId };
    }
    /** Calls `onDeath` once the page is destroyed or its renderer process is gone; returns the disposer. */
    observeMiniAppPageDeath(page, onDeath) {
        page.on('destroyed', onDeath);
        page.on('render-process-gone', onDeath);
        return () => {
            page.removeListener('destroyed', onDeath);
            page.removeListener('render-process-gone', onDeath);
        };
    }
    /** The managed tab a page IPC sender belongs to, judged like `identifyMiniAppPage`. */
    identifyMiniAppPageTab(contents, frame) {
        if (!contents)
            return null;
        try {
            const tab = this.resolveMiniAppSenderTab(contents, frame);
            return tab?.miniApp ? { tabId: tab.tabId, runId: tab.miniApp.runId } : null;
        }
        catch {
            return null;
        }
    }
    /**
     * The Host renderer set a Mini App permission; `enabled` is anything but a deny. Device
     * switches also answer page checks.
     */
    onMiniAppPermissionChanged(pluginId, permission, enabled) {
        this.miniAppDevicePermissions.applySwitch(pluginId, permission, enabled);
        for (const listener of this.miniAppPermissionListeners)
            listener(pluginId, permission, enabled);
    }
    /** The signed-in account changed: page checks re-read every cached Mini App's device grants. */
    reloadMiniAppDevicePermissions() {
        return this.miniAppDevicePermissions.reloadAll();
    }
    /**
     * The Mini App whose live page a pop-out window shows, when `sender` is that window's host
     * document (its main frame). Null for any other sender, and for a tab that is asleep or closed.
     */
    miniAppOfPopoutHost(sender, senderFrame) {
        if (sender.isDestroyed() || !senderFrame || senderFrame !== sender.mainFrame)
            return null;
        const popout = this.miniAppPopouts().find((candidate) => candidate.host === sender);
        if (!popout)
            return null;
        const { pluginId, displayName } = popout.miniApp.miniApp;
        return {
            pluginId,
            pluginName: displayName || pluginId,
            anchorKey: browserWebviewAnchorKey(popout.tabId),
        };
    }
    /** Suspends OS click-through on a pop-out window while its Host permission prompt is shown. */
    setMiniAppPopoutChecklistOpen(sender, senderFrame, open) {
        if (sender.isDestroyed() || !senderFrame || senderFrame !== sender.mainFrame)
            return;
        const popout = this.miniAppPopouts().find((candidate) => candidate.host === sender);
        if (popout)
            setMiniAppWindowChecklistOpen(popout.tab, open);
    }
    /** Clears checklist click-through suspension when the pop-out host crashes or reloads. */
    clearMiniAppPopoutChecklistOpen(sender) {
        const popout = this.miniAppPopouts().find((candidate) => candidate.host === sender);
        if (popout)
            setMiniAppWindowChecklistOpen(popout.tab, false);
    }
    /** The host documents of pop-out windows showing a live page of `pluginId` (of any Mini App). */
    miniAppPopoutHosts(pluginId) {
        return this.miniAppPopouts()
            .filter(({ miniApp }) => pluginId === undefined || miniApp.miniApp.pluginId === pluginId)
            .map(({ host, miniApp }) => ({
            host,
            pluginId: miniApp.miniApp.pluginId,
            runId: miniApp.runId,
        }));
    }
    /** Live Mini App tabs in a pop-out window with a host document; sleeping records are not tabs. */
    miniAppPopouts() {
        const popouts = [];
        for (const tab of this.tabs.values()) {
            const window = tab.detachedWindow;
            const miniApp = tab.miniApp;
            if (!miniApp || !window || window.isDestroyed() || !('webContents' in window))
                continue;
            const host = window.webContents;
            if (host.isDestroyed())
                continue;
            popouts.push({ tab, host, tabId: tab.tabId, miniApp });
        }
        return popouts;
    }
    captureMiniAppPage(sender, senderFrame) {
        const tab = this.resolveMiniAppSenderTab(sender, senderFrame);
        if (!tab?.miniApp || tab.miniApp.stoppedRunId === tab.miniApp.runId)
            return null;
        const runId = tab.miniApp.runId;
        const generation = tab.navigationGeneration;
        return {
            tab,
            isCurrent: () => this.resolveMiniAppSenderTab(sender, senderFrame) === tab &&
                tab.navigationGeneration === generation &&
                tab.miniApp?.runId === runId &&
                tab.miniApp.stoppedRunId !== runId,
        };
    }
    /** Page identity alone; unlike the Host source it does not require the owner window to be alive. */
    miniAppPluginIdOf(sender, senderFrame) {
        return this.captureMiniAppPage(sender, senderFrame)?.tab.miniApp?.miniApp.pluginId ?? null;
    }
    /** Page identity and the logical Host fixed when this tab was created. */
    captureMiniAppHostSource(sender, senderFrame) {
        const page = this.captureMiniAppPage(sender, senderFrame);
        const tab = page?.tab;
        if (!page || !tab?.miniApp || !senderFrame)
            return null;
        const miniApp = tab.miniApp;
        const ownerWindow = miniApp.ownerWindow;
        try {
            const owner = ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow.webContents : null;
            const ownerFrame = owner && !owner.isDestroyed() ? owner.mainFrame : null;
            if (!owner || !ownerFrame || ownerFrame.detached)
                return null;
            return {
                pluginId: miniApp.miniApp.pluginId,
                page: sender,
                frame: senderFrame,
                owner,
                ownerFrame,
                isCurrent: () => {
                    try {
                        return (page.isCurrent() &&
                            tab.miniApp?.ownerWindow === ownerWindow &&
                            !owner.isDestroyed() &&
                            owner.mainFrame === ownerFrame &&
                            !ownerFrame.detached);
                    }
                    catch {
                        return false;
                    }
                },
                isVisible: () => {
                    try {
                        const window = tab.detachedWindow ?? ownerWindow;
                        return (!!window &&
                            !window.isDestroyed() &&
                            window.isVisible() &&
                            !window.isMinimized() &&
                            (!!tab.detachedWindow || isMiniAppTabInView(tab)));
                    }
                    catch {
                        return false;
                    }
                },
                revealOwner: () => {
                    if (!ownerWindow || ownerWindow.isDestroyed())
                        return;
                    revealMiniAppWindow(ownerWindow);
                },
            };
        }
        catch {
            return null;
        }
    }
    observeMiniAppPermissionChanges(listener) {
        this.miniAppPermissionListeners.add(listener);
        return () => {
            this.miniAppPermissionListeners.delete(listener);
        };
    }
    /** Native visibility, not Chromium focus/occlusion, bounds this navigation observation. */
    observeMiniAppVisibility(page, onChange) {
        let windowDisposers = [];
        let windows = [];
        const changed = () => {
            const tab = Array.from(this.tabs.values()).find((candidate) => this.getWebContents(candidate) === page);
            const next = [tab?.miniApp?.ownerWindow, tab?.detachedWindow].filter((window) => !!window && !window.isDestroyed());
            if (next.length !== windows.length ||
                next.some((window, index) => window !== windows[index])) {
                for (const dispose of windowDisposers)
                    dispose();
                windowDisposers = [];
                windows = next;
                for (const window of windows) {
                    window.on('show', changed);
                    window.on('hide', changed);
                    window.on('minimize', changed);
                    window.on('restore', changed);
                    window.on('closed', changed);
                    windowDisposers.push(() => {
                        window.removeListener('show', changed);
                        window.removeListener('hide', changed);
                        window.removeListener('minimize', changed);
                        window.removeListener('restore', changed);
                        window.removeListener('closed', changed);
                    });
                }
            }
            onChange();
        };
        this.miniAppVisibilityListeners.add(changed);
        changed();
        return () => {
            this.miniAppVisibilityListeners.delete(changed);
            for (const dispose of windowDisposers)
                dispose();
        };
    }
    notifyMiniAppVisibility() {
        for (const listener of this.miniAppVisibilityListeners)
            listener();
    }
    /** Identify the managed page once; Session and Host availability are independent targets. */
    captureMiniAppComposerSource(sender, senderFrame) {
        const tab = this.resolveMiniAppSenderTab(sender, senderFrame);
        if (!tab?.miniApp)
            return null;
        let ownerWebContents = null;
        let ownerFrame = null;
        try {
            // Composer targets keep the tab's Session but use the currently presenting Host.
            const ownerWindow = this.hostWindow;
            if (ownerWindow && !ownerWindow.isDestroyed()) {
                const contents = ownerWindow.webContents;
                if (!contents.isDestroyed()) {
                    ownerWebContents = contents;
                    const frame = contents.mainFrame;
                    ownerFrame = frame && !frame.detached ? frame : null;
                }
            }
        }
        catch {
            // Host teardown does not change the already identified MiniApp caller.
            ownerWebContents = null;
            ownerFrame = null;
        }
        return {
            pluginId: tab.miniApp.miniApp.pluginId,
            pluginName: tab.miniApp.miniApp.displayName ?? tab.miniApp.miniApp.pluginId,
            runId: tab.miniApp.runId,
            sessionId: tab.sessionId,
            ownerWebContents,
            ownerFrame,
        };
    }
    /**
     * Where a Host prompt for `pluginId` can be shown: the Host window's main frame when the user
     * can see it, or when the plugin has an open Mini App page (inline or detached), in which case
     * the Host window is brought forward. `null` when neither holds.
     */
    resolveMiniAppPromptTarget(pluginId) {
        const page = Array.from(this.tabs.values()).find((tab) => tab.miniApp?.miniApp.pluginId === pluginId);
        try {
            // Node prompts belong to the plugin, so their presentation follows the current Host.
            const window = this.hostWindow;
            if (!window || window.isDestroyed())
                return null;
            const visible = window.isVisible() && !window.isMinimized();
            if (!visible && !page)
                return null;
            const host = window.webContents;
            const frame = host.isDestroyed() ? null : host.mainFrame;
            if (!frame || frame.detached)
                return null;
            if (!visible) {
                if (window.isMinimized())
                    window.restore();
                window.show();
            }
            return {
                host,
                frame,
                pluginName: page?.miniApp?.miniApp.displayName ?? pluginId,
            };
        }
        catch {
            // Host teardown races Chromium; no target.
            return null;
        }
    }
    /** `window.mcode.miniapp.window.getState()` for the calling page. */
    getMiniAppWindowState(sender, senderFrame) {
        const tab = this.resolveMiniAppSenderTab(sender, senderFrame);
        if (!tab)
            return { success: false, code: 'not_found' };
        return { success: true, state: readMiniAppWindowState(tab) };
    }
    /** `window.mcode.miniapp.window.update(patch)`; the patch is already allowlist-parsed. */
    async updateMiniAppWindow(sender, senderFrame, patch, userActivated) {
        const tab = this.resolveMiniAppSenderTab(sender, senderFrame);
        if (!tab)
            return { success: false, code: 'not_found' };
        return updateMiniAppWindow(tab, patch, { userActivated, host: this.miniAppWindowHost() });
    }
    /** `window.mcode.miniapp.window.focus()` for the calling page. */
    focusMiniAppWindow(sender, senderFrame, userActivated) {
        const tab = this.resolveMiniAppSenderTab(sender, senderFrame);
        if (!tab)
            return { success: false, code: 'not_found' };
        return focusMiniAppWindow(tab, { userActivated, host: this.miniAppWindowHost() });
    }
    miniAppWindowHost() {
        const target = (tab) => {
            const pluginId = tab.miniApp?.miniApp.pluginId;
            if (typeof tab.sessionId !== 'string' || !pluginId)
                throw miniAppTabNotFoundError();
            return { sessionId: tab.sessionId, pluginId };
        };
        return {
            detach: async (tab, initialSize, userActivated) => {
                const result = await this.detachMiniAppTab({ ...target(tab), initialSize, userActivated });
                if (!result.detached)
                    return false;
            },
            attach: async (tab, rollback) => {
                if (rollback) {
                    // Undo a rejected patch, not another user move: do not ask for consent twice.
                    await this.runMiniAppWindowTransferOperation(target(tab), async (signal) => {
                        this.detachedWindowHost.requireCurrentTab(tab);
                        await attachDetachedTab(this.detachedWindowHost, tab, signal);
                    });
                    return;
                }
                const result = await this.attachMiniAppTab(target(tab));
                if (result.detached)
                    return false;
            },
            selectInline: (tab) => {
                // An inline page holds a gesture while the main window is hidden only after a
                // notification click, so bring the window back the way an own window is revealed.
                const host = this.getHostWindow();
                if (host && !host.isDestroyed())
                    revealMiniAppWindow(host);
                this.markTabSelected(tab);
            },
        };
    }
    /** A successful Runtime stop revokes Host APIs even when the toolbar preserves its page. */
    onMiniAppRuntimeStopped(pluginId) {
        this.revokeMiniAppTargetOperations(pluginId);
        for (const tab of this.tabs.values()) {
            if (tab.miniApp?.miniApp.pluginId !== pluginId)
                continue;
            tab.miniApp.stoppedRunId = tab.miniApp.runId;
            const page = this.getWebContents(tab);
            if (!page)
                continue;
            for (const end of [...(this.miniAppHostEndListeners.get(page) ?? [])])
                end();
        }
    }
    destroyMiniAppTabs(pluginId) {
        return this.destroyMiniAppTabsOf(pluginId);
    }
    /** Every live and sleeping tab of `pluginId`, or of every plugin when it is undefined. */
    destroyMiniAppTabsOf(pluginId) {
        this.revokeMiniAppTargetOperations(pluginId);
        const tabs = Array.from(this.tabs.values()).filter((tab) => tab.miniApp !== undefined &&
            (pluginId === undefined || tab.miniApp.miniApp.pluginId === pluginId));
        for (const tab of tabs)
            this.destroyTab(tab, 'explicit');
        const sleeping = this.sleepingMiniAppRecords().filter((record) => pluginId === undefined || record.pluginId === pluginId);
        for (const record of sleeping)
            this.dropSleepingMiniAppTab(record);
        return [...tabs.map((tab) => tab.tabId), ...sleeping.map((record) => record.tabId)];
    }
    /**
     * Destroys hidden Mini App pages to free memory and keeps their logical tabs: the session's
     * tab list and selection are unchanged and `getState` reports them with `sleeping: true`.
     * With `sessionId`: that session's page of the plugin; without: every page of the plugin.
     * Refuses as a whole (changing nothing) when any requested page is visible, loading or busy.
     */
    sleepMiniAppTabs(input) {
        const tabs = Array.from(this.tabs.values()).filter((tab) => tab.miniApp?.miniApp.pluginId === input.pluginId &&
            typeof tab.sessionId === 'string' &&
            (input.sessionId === undefined || tab.sessionId === input.sessionId));
        if (tabs.length === 0) {
            // A plugin without live pages has nothing left to keep alive; one page must exist.
            if (input.sessionId !== undefined)
                return { slept: false, refusal: 'not_found' };
            const record = this.sleepingMiniAppRecords().find((candidate) => candidate.pluginId === input.pluginId);
            return sleptResult(0, record?.miniApp);
        }
        const refusals = new Set(tabs.map((tab) => this.miniAppSleepRefusal(tab)));
        const refusal = MINIAPP_SLEEP_REFUSAL_ORDER.find((candidate) => refusals.has(candidate));
        if (refusal)
            return { slept: false, refusal };
        const summary = tabs[0]?.miniApp?.miniApp;
        let firstError;
        let failed = false;
        for (const tab of tabs) {
            try {
                this.sleepMiniAppTab(tab);
            }
            catch (error) {
                // The other pages still sleep; the backend must not stop while this one survives.
                if (!failed)
                    firstError = error;
                failed = true;
                logger.warn(`[EmbeddedBrowser] Mini App page sleep failed plugin=${input.pluginId} tab=${tab.tabId}: ${safeError(error)}`);
            }
        }
        if (failed)
            throw firstError;
        return sleptResult(tabs.length, summary);
    }
    /** Every live and sleeping Mini App tab as the memory coordinator ranks attention. */
    miniAppAttentionSnapshot() {
        const tabs = [];
        for (const tab of this.tabs.values()) {
            const pluginId = tab.miniApp?.miniApp.pluginId;
            if (!pluginId || typeof tab.sessionId !== 'string' || this.isUncommittedMiniAppTab(tab)) {
                continue;
            }
            const base = { sessionId: tab.sessionId, pluginId, tabId: tab.tabId };
            tabs.push(isMiniAppTabInView(tab)
                ? { ...base, state: 'visible' }
                : { ...base, state: 'hidden', hiddenAtMs: miniAppHiddenAt(tab) });
        }
        // A record outlives the uncommitted page of a reopen in progress, which stays asleep.
        for (const record of this.sleepingMiniAppRecords()) {
            tabs.push({
                sessionId: record.sessionId,
                pluginId: record.pluginId,
                tabId: record.tabId,
                state: 'sleeping',
                hiddenAtMs: record.hiddenAt,
            });
        }
        const opening = [...this.miniAppOpenings.keys()].slice(0, MINIAPP_ATTENTION_MAX_OPENING);
        return {
            tabs: tabs.slice(0, MINIAPP_ATTENTION_MAX_TABS),
            atMs: nowMs(),
            ...(opening.length > 0 ? { opening } : {}),
        };
    }
    miniAppSleepRefusal(tab) {
        if (isMiniAppTabInView(tab))
            return 'visible';
        if (tab.windowTransferPhase || tab.transferringPage || tab.rebuildingPage)
            return 'busy';
        if (this.isUncommittedMiniAppTab(tab))
            return 'loading';
        try {
            if (tab.controller.getState().isLoading === true)
                return 'loading';
        }
        catch {
            // An unreadable page state is not safe to tear down.
            return 'busy';
        }
        return (tab.operationCount ?? 0) > 0 ? 'busy' : undefined;
    }
    /**
     * Throws when the page could not be torn down. `destroyTab` had already revoked its credential
     * and dropped its listeners; only the credential is given back, so the surviving page is not
     * locked out of its backend.
     */
    sleepMiniAppTab(tab) {
        const miniApp = tab.miniApp;
        if (!miniApp || typeof tab.sessionId !== 'string')
            return;
        this.refreshTabState(tab);
        const path = sameOriginPath(tab.url, miniApp.origin);
        const record = {
            kind: 'miniapp',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            pluginId: miniApp.miniApp.pluginId,
            miniApp: miniApp.miniApp,
            surfaceId: miniApp.surfaceId,
            ownerWindow: miniApp.ownerWindow ?? null,
            ...(path !== undefined ? { path } : {}),
            hiddenAt: miniAppHiddenAt(tab),
            presentationRevision: tab.presentationRevision,
            zoomFactor: tab.controller.getZoomFactor(),
            devicePreviewMode: tab.controller.getDevicePreviewMode(),
            restore: new AbortController(),
        };
        // A minimized or hidden pop-out outlives its page; only the page is destroyed.
        const keptWindow = releaseDetachedWindow(tab);
        try {
            this.destroyTab(tab, 'miniapp-sleep', { preserveLogicalTab: true });
        }
        catch (error) {
            // The record is written only after a teardown that finished; as before, the window of a
            // page that failed to tear down does not survive it.
            if (keptWindow)
                closeKeptDetachedWindow(keptWindow);
            if (this.tabs.get(tab.tabId) === tab)
                this.restoreMiniAppLoopbackAuth(tab);
            throw error;
        }
        if (keptWindow)
            this.keepSleepingMiniAppWindow(record, keptWindow);
        this.pagelessTabs.set(tab.tabId, record);
    }
    /** Hands a pop-out window to the sleeping record of the page that slept in it. */
    keepSleepingMiniAppWindow(record, kept) {
        const sleepingWindow = {
            ...kept,
            unbind: bindKeptDetachedWindow(kept.window, {
                isAppQuitting: () => windowManager.isAppQuitting(),
                onShown: () => this.reopenSleepingMiniAppWindow(record),
                onClose: () => {
                    const { sessionId, pluginId, tabId } = record;
                    if (record.detachedWindow !== sleepingWindow || this.pagelessTabs.get(tabId) !== record) {
                        return;
                    }
                    // A restore can already own a pending creation and a live page under this same id.
                    this.destroy({ sessionId, tabId });
                    this.notifyMiniAppWindowClosed({ sessionId, pluginId, tabId });
                },
                onClosed: () => {
                    // Gone without the record closing it (app quit): only the bookkeeping follows.
                    if (record.detachedWindow === sleepingWindow)
                        this.takeSleepingMiniAppWindow(record);
                    kept.boundsPersistence?.dispose();
                },
            }),
        };
        record.detachedWindow = sleepingWindow;
    }
    /** Detaches the kept window from its record without closing it. */
    takeSleepingMiniAppWindow(record) {
        const sleepingWindow = record.detachedWindow;
        if (!sleepingWindow)
            return undefined;
        delete record.detachedWindow;
        sleepingWindow.unbind();
        return sleepingWindow;
    }
    /** Closes a sleeping tab's kept window; the tab stays asleep, now in the panel. */
    closeSleepingMiniAppWindow(record) {
        const sleepingWindow = this.takeSleepingMiniAppWindow(record);
        if (!sleepingWindow)
            return;
        // The panel swaps its detached placeholder for the sleeping one.
        record.presentationRevision += 1;
        closeKeptDetachedWindow(sleepingWindow);
    }
    /**
     * The user restored or showed the window a page slept in: reopen the page through the same
     * user-initiated open the panel uses, which moves it into that window. When that fails (the
     * device's running limit included) the window closes and the tab stays asleep in the panel,
     * whose own restore flow takes over from there.
     */
    reopenSleepingMiniAppWindow(record) {
        const sleepingWindow = record.detachedWindow;
        if (!sleepingWindow || sleepingWindow.reopening)
            return;
        sleepingWindow.reopening = true;
        void this.reopenMiniAppTab({
            sessionId: record.sessionId,
            pluginId: record.pluginId,
            restoreTabId: record.tabId,
        })
            .catch((error) => {
            logger.warn(`[EmbeddedBrowser] Mini App pop-out reopen failed plugin=${record.pluginId} tab=${record.tabId}: ${safeError(error)}`);
        })
            .then(() => {
            // A reopened page adopted the window; otherwise it is still the record's.
            if (record.detachedWindow === sleepingWindow)
                this.closeSleepingMiniAppWindow(record);
        });
    }
    restoreMiniAppLoopbackAuth(tab) {
        try {
            this.syncMiniAppLoopbackAuth(tab);
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] Mini App credential restore failed tab=${tab.tabId}: ${safeError(error)}`);
        }
    }
    /** Forgets a sleeping tab entirely, as closing it would, including the window it slept in. */
    dropSleepingMiniAppTab(record) {
        if (!this.pagelessTabs.delete(record.tabId))
            return;
        record.restore.abort(miniAppTabClosedDuringRestoreError());
        this.closeSleepingMiniAppWindow(record);
        if (!this.tabs.has(record.tabId)) {
            this.detachTabFromSession({ tabId: record.tabId, sessionId: record.sessionId });
        }
        this.notifyMiniAppAttention();
    }
    /**
     * The sleeping tab of `pluginId` in `sessionId`, for a caller about to start its backend: the
     * summary to answer with when only the backend is wanted, and the signal a restore of it runs
     * under (aborted with `not_found` once the tab is closed).
     */
    sleepingMiniAppTab(sessionId, pluginId) {
        const record = this.findSleepingMiniAppTab(sessionId, pluginId);
        if (!record)
            return undefined;
        return {
            tabId: record.tabId,
            signal: record.restore.signal,
            summary: sleepingMiniAppSurfaceSummary(record),
        };
    }
    sleepingMiniAppRecords() {
        return Array.from(this.pagelessTabs.values()).filter((record) => record.kind === 'miniapp');
    }
    findSleepingMiniAppTab(sessionId, pluginId) {
        return this.sleepingMiniAppRecords().find((record) => record.sessionId === sessionId && record.pluginId === pluginId);
    }
    suspendedBrowserTab(tabId) {
        const record = this.pagelessTabs.get(tabId);
        return record?.kind === 'browser' ? record : undefined;
    }
    /** The pageless tab a Browser target names: by tab id, else the session's selected tab. */
    resolvePagelessTab(target) {
        const normalized = normalizeBrowserTarget(target);
        let tabId;
        if (typeof normalized.tabId === 'number') {
            tabId = normalized.tabId;
        }
        else if (typeof normalized.sessionId === 'string') {
            tabId = this.sessions.get(normalized.sessionId)?.selectedTabId;
        }
        if (typeof tabId !== 'number')
            return undefined;
        const record = this.pagelessTabs.get(tabId);
        if (!record)
            return undefined;
        if (typeof normalized.sessionId === 'string' && record.sessionId !== normalized.sessionId) {
            return undefined;
        }
        return record;
    }
    /** Selects a sleeping tab in its session; `park` also clears the panel for its placeholder. */
    selectSleepingMiniAppTab(record, park) {
        const session = this.getOrCreateSession(record.sessionId);
        if (!session.tabIds.includes(record.tabId))
            session.tabIds.push(record.tabId);
        session.selectedTabId = record.tabId;
        session.updatedAt = nowMs();
        if (park)
            this.parkOtherVisibleInlineTabs(record, 'sleeping-tab-switch');
        return { success: true, tabId: record.tabId, sleeping: true };
    }
    notifyMiniAppAttention(tab) {
        if (tab && !tab.miniApp)
            return;
        try {
            this.onMiniAppAttentionChanged();
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] Mini App attention listener failed: ${safeError(error)}`);
        }
    }
    resolveMiniAppTabBySession(sessionId, pluginId) {
        return (Array.from(this.tabs.values()).find((candidate) => candidate.sessionId === sessionId && candidate.miniApp?.miniApp.pluginId === pluginId) ?? null);
    }
    isUncommittedMiniAppTab(tab) {
        return Boolean(tab.miniApp && this.creatingTabs.has(tab.tabId));
    }
    async runMiniAppTargetOperation(input, operation) {
        if (!input.sessionId || !input.pluginId) {
            throw Object.assign(new Error('Mini App operation requires a session and plugin'), {
                code: 'not_found',
            });
        }
        const key = miniAppTargetKey(input.sessionId, input.pluginId);
        const epoch = this.miniAppOperationEpochs.get(key) ?? 0;
        const controller = new AbortController();
        const bucket = this.miniAppOperationControllers.get(key) ?? {
            sessionId: input.sessionId,
            pluginId: input.pluginId,
            controllers: new Set(),
        };
        bucket.controllers.add(controller);
        this.miniAppOperationControllers.set(key, bucket);
        const previous = this.miniAppOperationTails.get(key);
        const result = (previous ?? Promise.resolve()).then(async () => {
            input.signal?.throwIfAborted();
            controller.signal.throwIfAborted();
            assertMiniAppGenerationCurrent(input.isGenerationCurrent);
            this.assertMiniAppTargetEpochCurrent(key, epoch);
            try {
                const value = await operation(controller.signal);
                assertMiniAppGenerationCurrent(input.isGenerationCurrent);
                this.assertMiniAppTargetEpochCurrent(key, epoch);
                return value;
            }
            catch (error) {
                // Preserve the stronger Utility-generation error when both revocation
                // sources race. Otherwise a stopped/replaced target must fail closed.
                assertMiniAppGenerationCurrent(input.isGenerationCurrent);
                this.assertMiniAppTargetEpochCurrent(key, epoch);
                throw error;
            }
        });
        const tail = result.then(() => undefined, () => undefined);
        this.miniAppOperationTails.set(key, tail);
        try {
            return await result;
        }
        finally {
            bucket.controllers.delete(controller);
            if (bucket.controllers.size === 0 && this.miniAppOperationControllers.get(key) === bucket) {
                this.miniAppOperationControllers.delete(key);
            }
            if (this.miniAppOperationTails.get(key) === tail)
                this.miniAppOperationTails.delete(key);
        }
    }
    assertMiniAppTargetEpochCurrent(key, expectedEpoch) {
        if ((this.miniAppOperationEpochs.get(key) ?? 0) !== expectedEpoch) {
            throw Object.assign(new Error('Mini App surface changed during operation'), {
                code: 'stale_surface',
            });
        }
    }
    revokeMiniAppTargetOperations(pluginId, sessionId) {
        const entries = Array.from(this.miniAppOperationControllers.entries()).filter(([, value]) => (pluginId === undefined || value.pluginId === pluginId) &&
            (sessionId === undefined || value.sessionId === sessionId));
        for (const [key, value] of entries) {
            this.miniAppOperationEpochs.set(key, (this.miniAppOperationEpochs.get(key) ?? 0) + 1);
            this.miniAppOperationTails.delete(key);
            const reason = Object.assign(new Error('Mini App surface was stopped'), {
                code: 'stale_surface',
            });
            for (const controller of value.controllers)
                controller.abort(reason);
        }
    }
    /** Revokes every native tab owned by the current Utility generation. */
    destroyAllMiniAppTabs() {
        return this.destroyMiniAppTabsOf(undefined);
    }
    /**
     * Rotates the loopback credential of every tab of one plugin that still points at the
     * credential's origin, in any session. Launch identity (`runId`, URL) is left unchanged so
     * a later open still navigates a page loaded against an older run.
     */
    syncMiniAppLoopbackCredential(pluginId, credential) {
        for (const tab of this.tabs.values()) {
            const miniApp = tab.miniApp;
            if (miniApp?.miniApp.pluginId !== pluginId || miniApp.origin !== credential.origin)
                continue;
            if (miniApp.loopbackToken === credential.loopbackToken)
                continue;
            tab.miniApp = { ...miniApp, loopbackToken: credential.loopbackToken };
            this.syncMiniAppLoopbackAuth(tab);
        }
    }
    /** Keeps the WebContents-keyed loopback credential in step with the tab's current launch. */
    syncMiniAppLoopbackAuth(tab) {
        this.revokeMiniAppLoopbackAuth(tab);
        const miniApp = tab.miniApp;
        const contents = miniApp ? this.getWebContents(tab) : null;
        if (!miniApp || !contents)
            return;
        const session = contents.session;
        if (session && !this.miniAppLoopbackAuthSessions.has(session)) {
            registerMiniAppLoopbackAuth(session, this.miniAppLoopbackAuth);
            this.miniAppLoopbackAuthSessions.add(session);
        }
        if (session && !this.miniAppDevicePermissionSessions.has(session)) {
            this.miniAppDevicePermissions.register(session);
            this.miniAppDevicePermissionSessions.add(session);
        }
        this.miniAppLoopbackAuth.set(contents.id, {
            tabId: tab.tabId,
            origin: miniApp.origin,
            token: miniApp.loopbackToken,
        });
    }
    revokeMiniAppLoopbackAuth(tab) {
        for (const [webContentsId, entry] of this.miniAppLoopbackAuth) {
            if (entry.tabId === tab.tabId)
                this.miniAppLoopbackAuth.delete(webContentsId);
        }
    }
    async navigateMiniAppLaunch(tab, launch, options) {
        let previousMiniApp = tab.miniApp;
        let previousLastLoadError = tab.lastLoadError;
        let attempted = false;
        let documentCommitted = false;
        try {
            const result = await this.withTabOperation(tab, options.label, async (operationSignal) => {
                const beforeDocumentLoad = async (loadSignal) => {
                    const current = await options.readCredential?.();
                    loadSignal?.throwIfAborted();
                    options.signal?.throwIfAborted();
                    operationSignal?.throwIfAborted();
                    assertMiniAppGenerationCurrent(options.isGenerationCurrent);
                    if (current && (current.runId !== launch.runId || current.origin !== launch.origin))
                        throw Object.assign(new Error('Mini App launch is stale'), { code: 'stale_launch' });
                    let loopbackToken = launch.loopbackToken;
                    if (current)
                        loopbackToken = current.loopbackToken;
                    else if (tab.miniApp?.origin === launch.origin)
                        loopbackToken = tab.miniApp.loopbackToken;
                    this.syncMiniAppLoopbackCredential(launch.miniApp.pluginId, {
                        origin: launch.origin,
                        loopbackToken,
                    });
                    previousMiniApp = tab.miniApp;
                    previousLastLoadError = tab.lastLoadError;
                    attempted = true;
                    tab.miniApp = { ...launch, loopbackToken };
                    this.syncMiniAppLoopbackAuth(tab);
                    tab.lastLoadError = null;
                };
                if (launch.runId !== tab.miniApp?.runId) {
                    return tab.controller.loadForPresentation({ url: options.url }, {
                        ...miniAppNavigationOptions(options.signal, operationSignal),
                        forceNewDocument: true,
                        beforeDocumentLoad,
                        onDocumentCommitted: () => {
                            documentCommitted = true;
                            syncMiniAppWindowClickThrough(tab, { resetPagePatch: true });
                        },
                    });
                }
                await beforeDocumentLoad();
                return tab.controller.navigate({ url: options.url }, miniAppNavigationOptions(options.signal, operationSignal));
            }, { signal: options.operationSignal });
            assertMiniAppNavigationSucceeded(result);
            assertMiniAppGenerationCurrent(options.isGenerationCurrent);
            this.refreshTabState(tab);
        }
        catch (error) {
            if (attempted && !documentCommitted) {
                const failed = tab.miniApp;
                // Restore the loaded launch while retaining token rotations and a stop during navigation.
                if (previousMiniApp &&
                    failed?.origin === previousMiniApp.origin &&
                    failed.loopbackToken !== previousMiniApp.loopbackToken)
                    previousMiniApp = { ...previousMiniApp, loopbackToken: failed.loopbackToken };
                if (previousMiniApp &&
                    failed &&
                    failed.stoppedRunId === failed.runId &&
                    previousMiniApp.stoppedRunId !== previousMiniApp.runId)
                    previousMiniApp = { ...previousMiniApp, stoppedRunId: previousMiniApp.runId };
                tab.miniApp = previousMiniApp;
                this.syncMiniAppLoopbackAuth(tab);
                tab.lastLoadError = previousLastLoadError;
            }
            throw error;
        }
    }
    /**
     * Every open first tells the runtime that a page of this Mini App is opening: a tab being
     * created is not in the attention snapshot, and its page may call the Host as soon as it loads.
     * The report comes before the open's own awaits, so nothing awaits between the credential read
     * and its use. The plugin stays in `opening` until the open ends, whatever its outcome.
     */
    async openReportedMiniAppTab(input, sessionId, revocationSignal) {
        const pluginId = input.miniApp.pluginId;
        this.miniAppOpenings.set(pluginId, (this.miniAppOpenings.get(pluginId) ?? 0) + 1);
        try {
            const flush = managedMiniAppAttentionFlush;
            if (flush) {
                await this.reportMiniAppOpening(flush, input.signal, revocationSignal);
                // The wait stops listening once it settles: an abort since then must still stop the open.
                revocationSignal.throwIfAborted();
                input.signal?.throwIfAborted();
            }
            return await this.openMiniAppTabOnce(input, sessionId, revocationSignal);
        }
        finally {
            const remaining = (this.miniAppOpenings.get(pluginId) ?? 1) - 1;
            if (remaining > 0)
                this.miniAppOpenings.set(pluginId, remaining);
            else
                this.miniAppOpenings.delete(pluginId);
            this.notifyMiniAppAttention();
        }
    }
    /**
     * Waits for the runtime's acknowledgement, at most `MINIAPP_OPENING_REPORT_TIMEOUT_MS`. A failed
     * or late report is logged and the open goes on; an aborted signal fails the open at once.
     */
    async reportMiniAppOpening(flush, callerSignal, revocationSignal) {
        const signal = callerSignal
            ? AbortSignal.any([callerSignal, revocationSignal])
            : revocationSignal;
        signal.throwIfAborted();
        await new Promise((resolve, reject) => {
            let settled = false;
            // The first outcome wins; a report failing after the wait ended is not logged again.
            const settle = (finish, failure) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                if (failure)
                    logger.warn(`[EmbeddedBrowser] Mini App opening report ${failure}`);
                finish();
            };
            const onAbort = () => settle(() => reject(signal.reason));
            const timer = setTimeout(() => settle(resolve, 'was not acknowledged in time'), MINIAPP_OPENING_REPORT_TIMEOUT_MS);
            signal.addEventListener('abort', onAbort, { once: true });
            const failed = (error) => settle(resolve, `failed: ${safeError(error)}`);
            try {
                flush().then(() => settle(resolve), failed);
            }
            catch (error) {
                failed(error);
            }
        });
    }
    async openMiniAppTabOnce(input, sessionId, revocationSignal) {
        const { url, runId } = input;
        const origin = new URL(url).origin;
        // Before any navigation, and before the credential read so nothing awaits between that
        // read and its use: the page reads `Notification.permission` synchronously at load.
        await this.miniAppDevicePermissions.load(input.miniApp.pluginId);
        // Read after dequeue and recheck at the navigation boundary. A launch that no longer
        // matches the serving run must not write its token into any tab.
        const current = await input.readCredential?.();
        if (current && (current.runId !== runId || current.origin !== origin)) {
            throw Object.assign(new Error('Mini App launch is stale'), { code: 'stale_launch' });
        }
        const loopbackToken = current ? current.loopbackToken : input.loopbackToken;
        // Tabs of the same plugin in other sessions share the origin's current credential.
        this.syncMiniAppLoopbackCredential(input.miniApp.pluginId, { origin, loopbackToken });
        const existing = Array.from(this.tabs.values()).find((tab) => tab.sessionId === sessionId && tab.miniApp?.miniApp.pluginId === input.miniApp.pluginId);
        if (existing) {
            input.signal?.throwIfAborted();
            assertMiniAppGenerationCurrent(input.isGenerationCurrent);
            const launchChanged = existing.miniApp?.runId !== runId ||
                (input.preserveCurrentUrl ? urlHost(existing.url) !== urlHost(url) : existing.url !== url);
            const previousMiniApp = existing.miniApp;
            const launch = {
                miniApp: input.miniApp,
                runId,
                origin,
                loopbackToken,
                // The page's WebContents (and the argv carrying this id) is reused.
                surfaceId: previousMiniApp?.surfaceId ?? randomUUID(),
                ownerWindow: previousMiniApp ? (previousMiniApp.ownerWindow ?? null) : this.getHostWindow(),
                ...(previousMiniApp?.stoppedRunId ? { stoppedRunId: previousMiniApp.stoppedRunId } : {}),
                ...(input.window ? { window: input.window } : {}),
            };
            if (launchChanged) {
                await this.navigateMiniAppLaunch(existing, launch, {
                    ...input,
                    label: 'miniapp-restart',
                    operationSignal: revocationSignal,
                });
            }
            else {
                existing.miniApp = launch;
                this.syncMiniAppLoopbackAuth(existing);
                existing.lastLoadError = null;
            }
            assertMiniAppGenerationCurrent(input.isGenerationCurrent);
            if (input.windowMode === 'window' && !existing.detachedWindow) {
                await this.moveMiniAppToWindow(existing, revocationSignal, {
                    reveal: input.present !== false,
                });
            }
            else if (input.windowMode === 'inline' && existing.detachedWindow) {
                await this.moveMiniAppToPanel(existing, revocationSignal);
            }
            // A restore (`restoreTabId`) only puts the page back; selection stays the user's. An open
            // that presents later (`present: false`) leaves the selection and the pop-out alone.
            if (input.present === false)
                return this.miniAppTabSummary(existing);
            if (input.restoreTabId === undefined)
                this.markTabSessionSelected(existing);
            // An `open` of an already-detached Mini App is a request to see it.
            const detachedWindow = existing.detachedWindow;
            if (detachedWindow && !detachedWindow.isDestroyed())
                revealMiniAppWindow(detachedWindow);
            return this.miniAppTabSummary(existing);
        }
        // A sleeping tab of this (session, plugin) is reopened in place: same tab id, place in the
        // session and window id, at the page it showed unless the caller asked for another path.
        const sleeping = this.findSleepingMiniAppTab(sessionId, input.miniApp.pluginId);
        if (input.restoreTabId !== undefined && sleeping?.tabId !== input.restoreTabId) {
            // The tab this restore was for was closed meanwhile: the backend is up, but the user has
            // nothing to see it in, and a fresh page would resurrect what they closed.
            throw miniAppTabClosedDuringRestoreError();
        }
        const restoredUrl = sleeping?.path !== undefined && input.preserveCurrentUrl
            ? (resolveSameOriginUrl(origin, sleeping.path) ?? url)
            : url;
        // Set the moment the window's own restore/show asked for this page, before any wait: such a
        // reopen only reveals the window if the user has not put it away again since.
        const reopenedFromWindow = sleeping?.detachedWindow?.reopening === true;
        const sleepingPosition = sleeping
            ? (this.sessions.get(sessionId)?.tabIds.indexOf(sleeping.tabId) ?? -1)
            : -1;
        let tab;
        try {
            tab = await this.openTab({
                ...(sleeping ? { tabId: sleeping.tabId } : {}),
                ...(input.windowMode === 'window' && !sleeping?.detachedWindow
                    ? { initialMiniAppWindow: { reveal: input.present !== false } }
                    : {}),
                url: restoredUrl,
                active: false,
                bounds: OFFSCREEN_BOUNDS,
                sessionId,
                miniApp: {
                    miniApp: input.miniApp,
                    runId,
                    origin,
                    loopbackToken,
                    surfaceId: sleeping?.surfaceId ?? randomUUID(),
                    ownerWindow: sleeping ? (sleeping.ownerWindow ?? null) : this.getHostWindow(),
                    ...(input.window ? { window: input.window } : {}),
                },
                ...(input.signal ? { signal: input.signal } : {}),
                operationSignal: revocationSignal,
            });
            assertMiniAppGenerationCurrent(input.isGenerationCurrent);
        }
        catch (error) {
            if (tab && this.tabs.get(tab.tabId) === tab) {
                this.destroyTab(tab, 'explicit', this.failedMiniAppPageDestroyOptions(tab));
            }
            // A failed reopen leaves the tab asleep where it was, unless it was closed meanwhile.
            // Selection is not this code's to decide: it stays wherever the user has it.
            if (sleeping && this.pagelessTabs.get(sleeping.tabId) === sleeping) {
                this.keepSleepingTabInSession(sleeping, sleepingPosition);
            }
            throw error;
        }
        // Taken before the record goes: its restore/show listeners must not see the reveal below.
        let keptWindow = sleeping ? this.takeSleepingMiniAppWindow(sleeping) : undefined;
        if (keptWindow && input.windowMode === 'inline') {
            closeKeptDetachedWindow(keptWindow);
            keptWindow = undefined;
        }
        if (sleeping) {
            this.pagelessTabs.delete(sleeping.tabId);
            // Forces the panel to present the new page even if it polls `detached` unchanged.
            tab.presentationRevision = sleeping.presentationRevision + 1;
        }
        const movedIntoWindow = sleeping && keptWindow ? await this.moveIntoKeptWindow(tab, keptWindow, input.signal) : false;
        // The page may have been closed while it moved: nothing is left to present or select.
        if (this.tabs.get(tab.tabId) !== tab)
            throw miniAppTabClosedDuringRestoreError();
        // A restore (`restoreTabId`) puts the page back into the tab the user already has, selected
        // or not; it never changes the selection. An open the user asked for selects what it opened.
        if (movedIntoWindow && sleeping && keptWindow) {
            this.keepSleepingTabInSession(sleeping, sleepingPosition);
            tab.lastUsedAt = nowMs();
            // Like an `open` of a live pop-out: a request to see it. Unless the user put the window
            // away while the page loaded, or the caller presents later (`present: false`).
            if (input.present !== false &&
                (!reopenedFromWindow || isDetachedWindowInView(keptWindow.window))) {
                revealMiniAppWindow(keptWindow.window);
            }
        }
        else if (input.restoreTabId === undefined && input.present !== false) {
            this.markTabSessionSelected(tab);
        }
        else {
            // `present: false` joins the session without the selection (a first tab still gets it).
            if (input.restoreTabId === undefined)
                this.attachTabToSession(tab);
            tab.lastUsedAt = nowMs();
        }
        if (input.windowMode === 'window' && tab.detachedWindow && !movedIntoWindow)
            onTelemetryDetach(tab);
        this.notifyMiniAppAttention(tab);
        return this.miniAppTabSummary(tab);
    }
    /** False when the page stays inline: the window is gone or could not take the page. */
    async moveIntoKeptWindow(tab, kept, signal) {
        if (kept.window.isDestroyed()) {
            kept.boundsPersistence?.dispose();
            return false;
        }
        try {
            await adoptDetachedWindow(this.detachedWindowHost, tab, kept, signal);
            return true;
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] Mini App pop-out reattach failed tab=${tab.tabId}: ${safeError(error)}`);
            return false;
        }
    }
    /**
     * A failed page of a sleeping tab's reopen leaves the tab in its session, so the selection
     * stays wherever the user has it instead of falling back to the session's first tab.
     */
    failedMiniAppPageDestroyOptions(tab) {
        return {
            revokeMiniAppOperation: false,
            keepSessionPlace: this.pagelessTabs.get(tab.tabId)?.kind === 'miniapp',
        };
    }
    /** Puts a sleeping tab back into its session after a failed reopen dropped it there. */
    keepSleepingTabInSession(record, position) {
        const session = this.getOrCreateSession(record.sessionId);
        if (!session.tabIds.includes(record.tabId)) {
            const index = position < 0 ? session.tabIds.length : Math.min(position, session.tabIds.length);
            session.tabIds.splice(index, 0, record.tabId);
        }
        if (session.selectedTabId === null)
            session.selectedTabId = record.tabId;
        session.updatedAt = nowMs();
    }
    async createOrShow(bounds, sessionId, options) {
        const normalizedSessionId = sessionId ?? null;
        const visible = options?.visible !== false;
        const existingSessionTab = this.resolveTabBySession(normalizedSessionId);
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserLifecycle] restore-request',
            sessionId: normalizedSessionId,
            restoreOnly: options?.restoreOnly === true,
            hasInitialUrl: Boolean(options?.initialUrl),
            existingTabId: existingSessionTab?.tabId ?? null,
            pendingCreation: this.ensuringSessionTabs.has(normalizedSessionId),
            sessionTabIds: typeof normalizedSessionId === 'string'
                ? (this.sessions.get(normalizedSessionId)?.tabIds ?? [])
                : [],
            selectedTabId: typeof normalizedSessionId === 'string'
                ? (this.sessions.get(normalizedSessionId)?.selectedTabId ?? null)
                : null,
            persistedTabId: typeof normalizedSessionId === 'string'
                ? (this.registry.getSelectedTab(normalizedSessionId)?.persistentTabId ?? null)
                : null,
        });
        // A sleeping Mini App selected in the session is the renderer's to reopen. The persisted
        // selection only knows Browser tabs, so it must not stand in and open one in its place.
        if (options?.restoreOnly &&
            typeof normalizedSessionId === 'string' &&
            this.resolvePagelessTab({ sessionId: normalizedSessionId })?.kind === 'miniapp') {
            return this.getState({ sessionId: normalizedSessionId });
        }
        // External links create their own tab after restoration; an empty session
        // must not acquire an unrelated blank tab as a side effect of mounting.
        if (options?.restoreOnly &&
            !existingSessionTab &&
            !this.ensuringSessionTabs.has(normalizedSessionId) &&
            !(typeof normalizedSessionId === 'string' &&
                (this.sessions
                    .get(normalizedSessionId)
                    ?.tabIds.some((tabId) => tabId === this.sessions.get(normalizedSessionId)?.selectedTabId &&
                    this.suspendedBrowserTab(tabId)?.sessionId === normalizedSessionId) ||
                    this.registry.getSelectedTab(normalizedSessionId)))) {
            return this.getState({ sessionId: normalizedSessionId });
        }
        const normalizedBounds = this.normalizeBounds(bounds, options?.viewport, options?.layoutContext);
        const initialUrl = normalizePersistedBrowserUrl(options?.initialUrl);
        // Page execution and FilePanel presentation are independent. Hidden
        // restoration is rendered through BackgroundBrowserRenderHost instead of
        // briefly attaching the tab to the user's foreground window. When another
        // tab is already visible, keep a cold target offscreen through its
        // presentation load and leave it non-selected until the staged handoff
        // commits both native visibility and routing state.
        const hasVisiblePredecessor = !existingSessionTab && Array.from(this.tabs.values()).some(isShownInPanel);
        const restoreBounds = visible && !hasVisiblePredecessor ? normalizedBounds : OFFSCREEN_BOUNDS;
        const tab = await this.ensureTabForSession(restoreBounds, normalizedSessionId, initialUrl && initialUrl !== 'about:blank' ? initialUrl : undefined, 'presentation', !hasVisiblePredecessor);
        const reusedExistingTab = existingSessionTab?.tabId === tab.tabId;
        const explicitInitialUrl = initialUrl && initialUrl !== 'about:blank' ? initialUrl : undefined;
        if (visible) {
            await this.backgroundRenderHost.claimForeground(tab.controller);
        }
        else if (!reusedExistingTab || explicitInitialUrl) {
            // Hidden restore of an existing tab without an explicit navigation only reads metadata;
            // waiting here would stall the panel's restore -> show foreground handoff behind long
            // background actions such as run_script/wait.
            await this.backgroundRenderHost.waitForTarget(tab.controller);
        }
        if (visible) {
            // Existing hidden tabs need to be attached before an explicit navigation;
            // newly restored tabs were already created with real viewport bounds.
            const committed = await this.showTab(tab, normalizedBounds);
            if (!committed) {
                this.markTabSessionSelected(tab);
                return { ...this.tabSummary(tab), deferred: 'presentation-pending' };
            }
        }
        else if (!reusedExistingTab) {
            tab.controller.setBounds(OFFSCREEN_BOUNDS);
            tab.bounds = OFFSCREEN_BOUNDS;
            this.markTabHidden(tab);
        }
        if (explicitInitialUrl && reusedExistingTab) {
            // A newly restored tab already attempted the explicit entry URL inside
            // openTab. Existing tabs re-read it because the same URL can represent
            // updated local content, but a failed cold load must not be retried here.
            tab.lastLoadError = null;
            const result = await this.withTabOperation(tab, tab.url === explicitInitialUrl ? 'initial-reload' : 'initial-navigate', () => tab.controller.loadForPresentation({ url: explicitInitialUrl }));
            tab.lastLoadError = presentationLoadError(tab.lastLoadError, result, explicitInitialUrl);
            this.refreshTabState(tab);
        }
        // adoptSession may have handed this tab to another session while it was restored.
        if (typeof normalizedSessionId === 'string' &&
            tab.sessionId !== normalizedSessionId &&
            tab.sessionId === this.adoptedSessions.get(normalizedSessionId)) {
            return this.tabSummary(tab);
        }
        tab.sessionId = normalizedSessionId;
        // Hidden restore completion must not undo a newer foreground/blank-tab selection.
        if (visible)
            this.markTabSelected(tab);
        return this.tabSummary(tab);
    }
    async setBounds(bounds, sessionId, _viewport, target, layoutOptions) {
        // Session-keyed like hide(): position the calling session's own tab rather
        // than whichever tab happens to be active, so a setBounds from session A can
        // never reposition session B's view. Falls back to the active tab when no
        // sessionId is supplied (resolveTabBySession returns null for undefined).
        let tab;
        try {
            tab = await this.requireBrowserTab({
                ...(target ?? {}),
                ...(sessionId !== undefined ? { sessionId } : {}),
            }, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (tab.detachedWindow) {
            return showDetachedPlaceholder(this.detachedWindowHost, tab, this.normalizeBounds(bounds, _viewport, layoutOptions?.layoutContext));
        }
        if (tab.hiddenAt != null || tab.bounds.x < 0 || tab.bounds.y < 0) {
            return { success: true, tabId: tab.tabId, ignored: 'hidden-tab' };
        }
        // Geometry cannot reveal a hidden page. Ignore it without advancing
        // the visibility command watermark: a show() may currently be waiting for
        // an in-flight background action and must remain authoritative.
        if (!this.claimLayoutCommand(tab, layoutOptions?.layoutCommandId)) {
            return { success: true, tabId: tab.tabId, ignored: 'stale-layout-command' };
        }
        const normalizedBounds = this.normalizeBounds(bounds, _viewport, layoutOptions?.layoutContext);
        const webContents = this.getWebContents(tab);
        const focusedBefore = webContents && typeof webContents.isFocused === 'function' ? webContents.isFocused() : null;
        const nativePreviewLayout = this.toNativePreviewLayout(layoutOptions?.previewLayout, layoutOptions?.layoutContext);
        if (nativePreviewLayout === undefined)
            await tab.controller.setBounds(normalizedBounds);
        else
            await tab.controller.setBounds(normalizedBounds, nativePreviewLayout);
        tab.bounds = normalizedBounds;
        tab.lastForegroundBounds = normalizedBounds;
        if (tab.commentModeEnabled) {
            const focusedAfter = webContents && typeof webContents.isFocused === 'function' ? webContents.isFocused() : null;
            browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserInput] bounds-sync',
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                pageHost: urlHost(tab.url),
                focusedBefore,
                focusedAfter,
                bounds: normalizedBounds,
            });
        }
        this.logBoundsDiagnostic(tab, bounds, _viewport, normalizedBounds, layoutOptions?.layoutContext);
        return { success: true, tabId: tab.tabId };
    }
    async setDevicePreviewMode(mode, target) {
        let tab;
        try {
            tab = await this.requireBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        this.takeOverOnUserPageAction(tab);
        return withDevicePreviewLease(tab, async () => {
            await bestEffortHideAgentCursor(tab);
            return setTabDevicePreviewMode(tab, mode);
        });
    }
    async updateDevicePreview(request, target) {
        let tab;
        try {
            tab = await this.requireBrowserTab(target);
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (tab.miniApp || tab.detachedWindow)
            return { success: false, error: 'Device preview is only available for browser tabs' };
        this.takeOverOnUserPageAction(tab);
        return this.withTabOperation(tab, 'device-preview', () => withDevicePreviewLease(tab, async () => {
            await bestEffortHideAgentCursor(tab);
            return updateTabDevicePreview(tab, request);
        }),
        // Applying emulation changes page state without needing a compositor slot.
        // Closing the picker reveals the page and cancels background render leases;
        // keep this transaction alive until its actual result (including rollback).
        { requiresBackgroundRender: false });
    }
    async show(bounds, target, viewport, layoutContext, layoutCommandId, previewLayout) {
        const normalizedTarget = normalizeBrowserTarget(target);
        const requestedTabId = normalizedTarget.tabId;
        if (!this.claimShowLayoutCommand(layoutCommandId)) {
            return {
                success: true,
                ...(typeof requestedTabId === 'number' ? { tabId: requestedTabId } : {}),
                ignored: 'stale-layout-command',
            };
        }
        let tab;
        try {
            tab = this.resolveBrowserTab(normalizedTarget, { allowLegacyActive: true });
            // The renderer reopens a sleeping page through `miniAppAPI.open`; until then the panel
            // shows the tab's placeholder, so nothing else may keep painting over it. A reopen in
            // progress keeps its record until the new page commits, so its tab is still asleep.
            const pageless = this.resolvePagelessTab(normalizedTarget);
            if (pageless?.kind === 'miniapp')
                return this.selectSleepingMiniAppTab(pageless, true);
            if (!tab && typeof requestedTabId === 'number') {
                tab = await this.resumeSuspendedTab(requestedTabId, normalizedTarget.sessionId);
            }
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        if (!tab.controller.getWebContents())
            await this.ensureWebviewPage(tab);
        if (tab.detachedWindow) {
            if (target?.selectForAgent === true && typeof tab.sessionId === 'string') {
                this.getOrCreateSession(tab.sessionId).agentTabId = null;
            }
            return showDetachedPlaceholder(this.detachedWindowHost, tab, this.normalizeBounds(bounds, viewport, layoutContext));
        }
        if (!this.isLatestShowLayoutCommand(layoutCommandId)) {
            return { success: true, tabId: tab.tabId, ignored: 'stale-layout-command' };
        }
        if (!this.claimLayoutCommand(tab, layoutCommandId)) {
            return { success: true, tabId: tab.tabId, ignored: 'stale-layout-command' };
        }
        const normalizedBounds = this.normalizeBounds(bounds, viewport, layoutContext);
        tab.lastForegroundBounds = normalizedBounds;
        const previousVisibleTabId = typeof tab.sessionId === 'string' ? this.sessions.get(tab.sessionId)?.visibleTabId : null;
        await this.backgroundRenderHost.claimForeground(tab.controller);
        // A failed creation or a close can destroy the target while foreground
        // acquisition awaits. Never reattach that stale tab to its session.
        if (this.tabs.get(tab.tabId) !== tab) {
            return { success: false, tabId: tab.tabId, error: 'Browser tab was closed' };
        }
        // A newer hide/show command can arrive while an in-flight background
        // action drains. Recheck before revealing the page.
        if (!this.claimLayoutCommand(tab, layoutCommandId) ||
            !this.isLatestShowLayoutCommand(layoutCommandId)) {
            return { success: true, tabId: tab.tabId, ignored: 'stale-layout-command' };
        }
        const committed = await this.showTab(tab, normalizedBounds, {
            preserveAgentTarget: target?.selectForAgent !== true,
            previewLayout: this.toNativePreviewLayout(previewLayout, layoutContext),
            shouldCommit: () => this.claimLayoutCommand(tab, layoutCommandId) &&
                this.isLatestShowLayoutCommand(layoutCommandId),
        });
        if (!committed) {
            if (tab.detachedWindow) {
                return { success: true, tabId: tab.tabId, ignored: 'detached-window' };
            }
            return { success: true, tabId: tab.tabId, ignored: 'stale-layout-command' };
        }
        const userPick = target?.selectForAgent === true;
        const session = typeof tab.sessionId === 'string' ? this.sessions.get(tab.sessionId) : undefined;
        const agentReveal = !userPick && session?.agentRevealTabId === tab.tabId;
        if (session && (userPick || agentReveal))
            session.agentRevealTabId = null;
        if (userPick && session)
            session.agentTabId = null;
        // Turn end keeps an Agent page the user switched to while it stays on
        // screen (decision T10). `selectForAgent` marks the user's own pick in the
        // panel tab strip; the strip hides the old page before it shows the picked
        // one, so the pick itself is the switch. Otherwise a change of the visible
        // page counts, unless the Agent asked for it (show_tab, open_tab { show }).
        // The session's first page, shown with no predecessor, does not count.
        if (userPick ||
            (!agentReveal &&
                typeof previousVisibleTabId === 'number' &&
                previousVisibleTabId !== tab.tabId)) {
            this.agentControl.noteUserViewed(tab.tabId);
        }
        this.logBoundsDiagnostic(tab, bounds, viewport, normalizedBounds, layoutContext);
        return { success: true, tabId: tab.tabId };
    }
    hide(params, layoutCommandId) {
        let tab;
        try {
            tab = this.resolveBrowserTab(params, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (params?.select === true) {
            if (params.selectIfAgentTarget === true) {
                const session = typeof params.sessionId === 'string' ? this.sessions.get(params.sessionId) : undefined;
                const agentTabId = session?.agentTabId ?? session?.selectedTabId;
                if (typeof params.tabId !== 'number' || agentTabId !== params.tabId)
                    return { success: true, ignored: 'stale-agent-target' };
            }
            if (!this.claimShowLayoutCommand(layoutCommandId))
                return { success: true, ignored: 'stale-layout-command' };
            if (tab) {
                this.markTabSelected(tab);
                if (typeof tab.sessionId === 'string')
                    this.getOrCreateSession(tab.sessionId).agentTabId = params.selectIfAgentTarget
                        ? tab.tabId
                        : null;
            }
            else if (typeof params.tabId === 'number') {
                const pageless = this.resolvePagelessTab(params);
                if (!pageless)
                    return { success: false, error: 'No embedded tab is available' };
                if (pageless.kind === 'miniapp')
                    return this.selectSleepingMiniAppTab(pageless, false);
                const session = this.sessions.get(pageless.sessionId);
                if (session) {
                    session.agentTabId = params.selectIfAgentTarget ? pageless.tabId : null;
                    session.selectedTabId = pageless.tabId;
                }
                this.registry.selectTab(pageless.sessionId, pageless.persistentTabId);
            }
        }
        if (!tab)
            return { success: true };
        if (tab.detachedWindow)
            return hideDetachedPlaceholder(tab);
        if (!this.claimLayoutCommand(tab, layoutCommandId)) {
            return { success: true, tabId: tab.tabId, ignored: 'stale-layout-command' };
        }
        this.widgetPlacements.delete(tab.tabId);
        tab.controller.setBounds(OFFSCREEN_BOUNDS);
        tab.bounds = OFFSCREEN_BOUNDS;
        this.markTabHidden(tab);
        return { success: true, tabId: tab.tabId };
    }
    /** Hands a session's Browser tabs to another session; the pages keep running untouched. */
    adoptSession(fromSessionId, toSessionId) {
        if (fromSessionId === toSessionId)
            return;
        const source = this.sessions.get(fromSessionId);
        if (source) {
            this.sessions.delete(fromSessionId);
            const target = this.sessions.get(toSessionId);
            if (target) {
                target.tabIds = [...target.tabIds, ...source.tabIds];
                target.selectedTabId = source.selectedTabId ?? target.selectedTabId;
                target.visibleTabId = source.visibleTabId ?? target.visibleTabId;
                target.pendingRevealTabId = source.pendingRevealTabId ?? target.pendingRevealTabId;
                target.updatedAt = nowMs();
            }
            else {
                this.sessions.set(toSessionId, { ...source, sessionId: toSessionId, updatedAt: nowMs() });
            }
        }
        for (const tab of [...this.tabs.values(), ...this.pagelessTabs.values()]) {
            if (tab.sessionId === fromSessionId)
                tab.sessionId = toSessionId;
        }
        for (const creation of this.creatingTabs.values()) {
            if (creation.sessionId === fromSessionId)
                creation.sessionId = toSessionId;
        }
        const pendingCreation = this.ensuringSessionTabs.get(fromSessionId);
        if (pendingCreation) {
            this.ensuringSessionTabs.delete(fromSessionId);
            if (!this.ensuringSessionTabs.has(toSessionId)) {
                this.ensuringSessionTabs.set(toSessionId, pendingCreation);
            }
        }
        this.agentControl.moveSession(fromSessionId, toSessionId);
        this.adoptedSessions.set(fromSessionId, toSessionId);
        const prefix = `${fromSessionId}\u0000`;
        for (const [key, snapshot] of [...this.coldResumeSnapshots]) {
            if (!key.startsWith(prefix))
                continue;
            this.coldResumeSnapshots.delete(key);
            this.coldResumeSnapshots.set(`${toSessionId}\u0000${key.slice(prefix.length)}`, snapshot);
        }
        this.registry.renameSession(fromSessionId, toSessionId);
        this.registry.flush();
    }
    destroy(params, options = {}) {
        const normalized = typeof params === 'number' ? { tabId: params } : (params ?? {});
        let targetIds;
        let pagelessTargetIds = [];
        try {
            if (typeof normalized.tabId === 'number') {
                const creation = this.creatingTabs.get(normalized.tabId);
                if (creation &&
                    typeof normalized.sessionId === 'string' &&
                    creation.sessionId !== normalized.sessionId) {
                    throw new Error(`Embedded browser tab ${normalized.tabId} does not belong to session ${normalized.sessionId}`);
                }
                const tab = this.resolveBrowserTab(normalized, { allowLegacyActive: true });
                targetIds = tab ? [tab.tabId] : [];
                const pageless = this.pagelessTabs.get(normalized.tabId);
                if (pageless) {
                    if (typeof normalized.sessionId === 'string' &&
                        pageless.sessionId !== normalized.sessionId) {
                        throw new Error(`Embedded browser tab ${normalized.tabId} does not belong to session ${normalized.sessionId}`);
                    }
                    pagelessTargetIds = [pageless.tabId];
                }
            }
            else if (normalized.sessionId !== undefined) {
                targetIds = Array.from(this.tabs.values())
                    .filter((tab) => tab.sessionId === normalized.sessionId)
                    .map((tab) => tab.tabId);
                pagelessTargetIds = Array.from(this.pagelessTabs.values())
                    .filter((record) => record.sessionId === normalized.sessionId)
                    .map((record) => record.tabId);
            }
            else {
                targetIds = [this.activeTabId].filter((id) => id !== null);
            }
        }
        catch (error) {
            return { success: false, error: safeError(error), tabIds: [] };
        }
        const targetSessionId = normalized.sessionId !== undefined
            ? normalized.sessionId
            : (this.tabs.get(targetIds[0] ?? -1)?.sessionId ??
                this.pagelessTabs.get(pagelessTargetIds[0] ?? -1)?.sessionId);
        for (const [tabId, creation] of this.creatingTabs) {
            if (typeof normalized.tabId === 'number'
                ? tabId === normalized.tabId
                : normalized.sessionId !== undefined
                    ? creation.sessionId === normalized.sessionId
                    : tabId === this.activeTabId) {
                creation.cancelled = true;
                creation.controller?.cancelPendingCreation?.();
            }
        }
        if (normalized.sessionId !== undefined && normalized.tabId === undefined) {
            this.ensuringSessionTabs.delete(normalized.sessionId);
        }
        if (options.closedByUser === true && typeof normalized.tabId === 'number') {
            // Closing the web page the Agent is working in is a takeover.
            const closingTabId = normalized.tabId;
            const closingSessionId = this.tabs.get(closingTabId)?.sessionId ?? this.pagelessTabs.get(closingTabId)?.sessionId;
            if (typeof closingSessionId === 'string' && !this.agentClosingTabIds.has(closingTabId)) {
                this.userClosingTabIds.add(closingTabId);
                this.takeOverOnUserClose(closingSessionId, closingTabId);
            }
        }
        for (const targetId of targetIds) {
            const tab = this.tabs.get(targetId);
            if (tab)
                this.destroyTab(tab, 'explicit');
        }
        for (const targetId of pagelessTargetIds) {
            const record = this.pagelessTabs.get(targetId);
            if (record)
                this.destroyPagelessTab(record, 'explicit');
        }
        const sessionClosed = this.isBrowserSessionClosed(targetSessionId);
        for (const targetId of [...targetIds, ...pagelessTargetIds]) {
            this.userClosingTabIds.delete(targetId);
        }
        if (typeof targetSessionId === 'string' && sessionClosed) {
            this.ensuringSessionTabs.delete(targetSessionId);
            // Keep a takeover lock alive until the turn ends; otherwise forget the session.
            if (this.agentControl.peekSession(targetSessionId)?.mode === 'idle') {
                this.agentControl.dropSession(targetSessionId);
            }
            this.registry.removeSession(targetSessionId);
            const prefix = `${targetSessionId}\u0000`;
            for (const key of this.coldResumeSnapshots.keys()) {
                if (key.startsWith(prefix))
                    this.coldResumeSnapshots.delete(key);
            }
        }
        this.registry.flush();
        return {
            success: true,
            tabIds: [...new Set([...targetIds, ...pagelessTargetIds])],
            sessionClosed,
            ...(targetSessionId === undefined
                ? {}
                : { state: this.getState({ sessionId: targetSessionId }) }),
        };
    }
    isBrowserSessionClosed(sessionId) {
        return (sessionId !== undefined &&
            ![...this.tabs.values(), ...this.pagelessTabs.values()].some((tab) => tab.sessionId === sessionId) &&
            ![...this.creatingTabs.values()].some((creation) => creation.sessionId === sessionId && !creation.cancelled));
    }
    /** Closes a tab that has no live page, as closing its page would. */
    destroyPagelessTab(record, reason) {
        if (record.kind === 'miniapp')
            this.dropSleepingMiniAppTab(record);
        else
            this.destroySuspendedTab(record, reason);
    }
    destroySuspendedTab(tab, reason) {
        this.pagelessTabs.delete(tab.tabId);
        this.forgetAgentTab(tab.tabId);
        this.coldResumeSnapshots.delete(this.coldResumeKey(tab));
        this.removeTabFromSession(tab.sessionId, tab.tabId);
        if (reason === 'explicit')
            this.registry.removeTab(tab.sessionId, tab.persistentTabId);
    }
    destroyTab(tab, reason = 'explicit', options = {}) {
        if (this.destroyingTabIds.has(tab.tabId))
            return;
        this.destroyingTabIds.add(tab.tabId);
        const endedPage = tab.controller.getWebContents();
        if (endedPage)
            this.miniAppDevicePermissions.forgetPage(endedPage.id);
        this.revokeMiniAppLoopbackAuth(tab);
        if (options.revokeMiniAppOperation !== false &&
            tab.miniApp &&
            typeof tab.sessionId === 'string') {
            this.revokeMiniAppTargetOperations(tab.miniApp.miniApp.pluginId, tab.sessionId);
        }
        this.widgetPlacements.delete(tab.tabId);
        this.widgetOwners.delete(tab.tabId);
        this.browserResourceDiagnostics.onTabDestroying();
        if (reason === 'explicit')
            this.deleteColdResumeSnapshot(tab);
        else if (typeof tab.sessionId === 'string' && typeof tab.persistentTabId === 'string') {
            const key = this.coldResumeKey(tab);
            if (!this.coldResumeSnapshots.has(key)) {
                this.coldResumeSnapshots.set(key, {
                    navigationHistory: this.captureNavigationSnapshot(tab),
                    pageResume: null,
                });
            }
        }
        this.clearTabOverlayBeforeDestroy(tab, reason);
        this.clearAgentKeepaliveTimer(tab);
        this.navigationDiagnostics.delete(tab.tabId);
        // A suspended tab keeps its id, and a search may still be waiting for it.
        if (!options.preserveLogicalTab)
            this.findGenerations.delete(tab.tabId);
        this.logTabLifecycle('destroyed', tab, { reason });
        for (const dispose of tab.disposers.splice(0)) {
            try {
                dispose();
            }
            catch {
                // Ignore listener cleanup races during WebContents teardown.
            }
        }
        try {
            tab.controller.destroy();
            this.tabs.delete(tab.tabId);
            if (options.preserveLogicalTab || options.keepSessionPlace) {
                if (typeof tab.sessionId === 'string') {
                    const session = this.sessions.get(tab.sessionId);
                    if (session?.visibleTabId === tab.tabId)
                        session.visibleTabId = null;
                }
            }
            else {
                this.detachTabFromSession(tab);
            }
            if (reason === 'explicit' &&
                typeof tab.sessionId === 'string' &&
                typeof tab.persistentTabId === 'string') {
                this.registry.removeTab(tab.sessionId, tab.persistentTabId);
            }
            if (this.activeTabId === tab.tabId) {
                this.activeTabId =
                    Array.from(this.tabs.values()).find((candidate) => !this.isUncommittedMiniAppTab(candidate))?.tabId ?? null;
            }
        }
        finally {
            // Even when controller teardown throws, the window must not outlive its tab.
            closeDetachedWindow(tab);
            this.destroyingTabIds.delete(tab.tabId);
        }
        this.stopHiddenSweepTimerIfIdle();
        this.browserResourceDiagnostics.onTabDestroyed();
        onTelemetryTabDestroyed(tab, Boolean(options.preserveLogicalTab));
        this.notifyMiniAppAttention(tab);
    }
    destroyAllTabs() {
        this.revokeMiniAppTargetOperations();
        for (const creation of this.creatingTabs.values())
            creation.cancelled = true;
        this.ensuringSessionTabs.clear();
        for (const tab of Array.from(this.tabs.values())) {
            this.destroyTab(tab, 'host-teardown');
        }
        const sleeping = this.sleepingMiniAppRecords();
        for (const record of sleeping)
            this.closeSleepingMiniAppWindow(record);
        this.pagelessTabs.clear();
        if (sleeping.length > 0)
            this.notifyMiniAppAttention();
        this.resumingTabs.clear();
        this.activeTabId = null;
        this.sessions.clear();
        this.registry.flush();
        this.stopHiddenSweepTimerIfIdle();
    }
    clearTabOverlayBeforeDestroy(tab, reason) {
        tab.commentModeEnabled = false;
        if (tab.commentEvents.length > 0) {
            this.logCommentEventsCleared(tab, `destroy:${reason}`, tab.commentEvents.length);
            tab.commentEvents = [];
        }
        const wc = this.getWebContents(tab);
        if (!wc || wc.isDestroyed())
            return;
        void this.installCommentBridge(tab)
            .then(() => Promise.all([
            this.postCommentBridgeMessage(tab, { type: 'set-enabled', enabled: false }),
            this.postCommentBridgeMessage(tab, { type: 'clear-comments' }),
        ]))
            .catch((error) => {
            logger.warn(`[EmbeddedBrowser] overlay clear before destroy failed: ${safeError(error)}`);
        });
    }
    /** Feedback-only per-page state; includes the page host (never sent remotely). */
    getFeedbackDiagnostics() {
        const metrics = new Map();
        try {
            for (const metric of app.getAppMetrics())
                metrics.set(metric.pid, {
                    memoryKb: metric.memory.workingSetSize,
                    cpu: metric.cpu.percentCPUUsage,
                });
        }
        catch {
            // Metrics are optional context.
        }
        const pages = [];
        for (const page of this.listDiagnosticPages()) {
            const { tabId } = page;
            const live = this.tabs.get(tabId);
            let pid;
            try {
                pid = live?.controller.getWebContents()?.getOSProcessId();
            }
            catch {
                pid = undefined;
            }
            const metric = pid ? metrics.get(pid) : undefined;
            const url = live?.url ?? this.suspendedBrowserTab(tabId)?.url ?? '';
            pages.push({
                tabId,
                surfaceKind: page.surfaceKind,
                suspended: page.suspended,
                detached: page.detached,
                guestGeneration: page.guestGeneration,
                urlScheme: browserUrlScheme(url),
                host: browserUrlHost(url) ?? null,
                ageMs: live ? Math.max(0, nowMs() - live.createdAt) : null,
                visible: live ? live.bounds.x >= 0 && live.bounds.y >= 0 : false,
                operationCount: live?.operationCount ?? 0,
                lastLoadError: live?.lastLoadError
                    ? { code: live.lastLoadError.code, ts: live.lastLoadError.ts }
                    : null,
                rendererPid: pid ?? null,
                memoryMb: metric ? Math.round(metric.memoryKb / 1024) : null,
                cpuPct: metric ? Math.round(metric.cpu * 10) / 10 : null,
            });
        }
        return pages;
    }
    /** OS process ids of live Browser/Mini App pages, for resource telemetry. */
    getBrowserProcessIds() {
        const pids = new Set();
        for (const tab of this.tabs.values()) {
            try {
                const pid = tab.controller.getWebContents()?.getOSProcessId();
                if (typeof pid === 'number' && pid > 0)
                    pids.add(pid);
            }
            catch {
                // A renderer can exit between enumeration and the pid read.
            }
        }
        return pids;
    }
    /** Every committed live or suspended Browser/Mini App page, ordered by tab id. */
    listDiagnosticPages() {
        const live = Array.from(this.tabs.values())
            .filter((tab) => !this.isUncommittedMiniAppTab(tab))
            .map((tab) => ({
            tabId: tab.tabId,
            surfaceKind: tab.miniApp ? 'miniapp' : 'browser',
            suspended: false,
            detached: tab.detachedWindow !== undefined,
            guestGeneration: tab.guestGeneration ?? 1,
        }));
        const suspended = Array.from(this.pagelessTabs.values())
            .filter((tab) => tab.kind === 'browser')
            .map((tab) => ({
            tabId: tab.tabId,
            surfaceKind: 'browser',
            suspended: true,
            detached: false,
            guestGeneration: tab.guestGeneration ?? 1,
        }));
        return [...live, ...suspended].sort((a, b) => a.tabId - b.tabId);
    }
    getState(params) {
        const startedAt = nowMs();
        const hasRequestedSession = params && Object.prototype.hasOwnProperty.call(params, 'sessionId');
        let tab;
        try {
            tab = this.resolveBrowserTab(params, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error), activeTabId: null, tabs: [] };
        }
        if (tab && this.isUncommittedMiniAppTab(tab))
            tab = null;
        const afterEventId = typeof params?.afterEventId === 'number' ? params.afterEventId : 0;
        const commentEvents = tab
            ? tab.commentEvents.filter((event) => event.eventId > afterEventId)
            : [];
        const requestedSessionId = typeof params?.sessionId === 'string'
            ? params.sessionId
            : typeof tab?.sessionId === 'string'
                ? tab.sessionId
                : undefined;
        const sessionState = requestedSessionId ? this.sessions.get(requestedSessionId) : undefined;
        const liveTabs = Array.from(this.tabs.values()).filter((item) => {
            if (this.isUncommittedMiniAppTab(item))
                return false;
            if (!hasRequestedSession)
                return true;
            return item.sessionId === params?.sessionId;
        });
        const pagelessTabs = Array.from(this.pagelessTabs.values()).filter((item) => {
            if (!hasRequestedSession)
                return true;
            return item.sessionId === params?.sessionId;
        });
        const liveById = new Map(liveTabs.map((item) => [item.tabId, item]));
        const pagelessById = new Map(pagelessTabs.map((item) => [item.tabId, item]));
        const orderedTabIds = sessionState?.tabIds ?? [
            ...liveTabs.map((item) => item.tabId),
            ...pagelessTabs.map((item) => item.tabId),
        ];
        this.logGetStateDiagnostic({
            requestedSessionId: hasRequestedSession ? params.sessionId : undefined,
            tab,
            commentEvents,
            durationMs: nowMs() - startedAt,
        });
        const stateTabs = orderedTabIds.flatMap((tabId) => {
            const live = liveById.get(tabId);
            if (live)
                return [this.tabSummary(live)];
            const pageless = pagelessById.get(tabId);
            if (!pageless)
                return [];
            return [
                pageless.kind === 'miniapp'
                    ? sleepingMiniAppTabSummary(pageless)
                    : this.suspendedTabSummary(pageless),
            ];
        });
        const requestedPagelessTab = typeof params?.tabId === 'number' ? this.pagelessTabs.get(params.tabId) : undefined;
        const browserHandoff = requestedSessionId && this.describeQuestionnaireHandoff(requestedSessionId);
        return {
            success: true,
            activeTabId: tab?.tabId ?? requestedPagelessTab?.tabId ?? null,
            selectedTabId: sessionState?.selectedTabId ?? tab?.tabId ?? null,
            agentTabId: sessionState?.agentTabId ?? sessionState?.selectedTabId ?? null,
            pendingRevealTabId: sessionState?.pendingRevealTabId ?? null,
            visibleTabId: typeof tab?.sessionId === 'string'
                ? (sessionState?.visibleTabId ?? null)
                : (tab?.tabId ?? null),
            tabs: stateTabs,
            ...(requestedSessionId
                ? { browserControl: this.agentControl.snapshot(requestedSessionId) }
                : {}),
            ...(browserHandoff ? { browserHandoff } : {}),
            annotationEnabled: tab?.commentModeEnabled ?? false,
            annotationModeId: tab?.commentModeId,
            commentEvents,
            maxCommentEventId: tab
                ? tab.commentEvents.reduce((max, event) => Math.max(max, event.eventId), 0)
                : 0,
            zoomFactor: tab?.controller.getZoomFactor() ?? 1,
        };
    }
    async goBack(target, signal, origin = 'user') {
        const tab = await this.requireBrowserTab(target, {
            allowLegacyActive: true,
            createIfMissing: true,
            bounds: OFFSCREEN_BOUNDS,
        });
        if (origin === 'user')
            this.takeOverOnUserPageAction(tab);
        tab.lastLoadError = null;
        this.historyRecorder.noteNavigationIntent(tab, 'forward-back');
        try {
            return await this.withTabOperation(tab, 'go-back', () => tab.controller.goBack(), {
                signal,
                userNavigation: origin === 'user',
            });
        }
        finally {
            this.historyRecorder.clearNavigationIntent(tab, 'forward-back');
        }
    }
    async goForward(target, signal, origin = 'user') {
        const tab = await this.requireBrowserTab(target, {
            allowLegacyActive: true,
            createIfMissing: true,
            bounds: OFFSCREEN_BOUNDS,
        });
        if (origin === 'user')
            this.takeOverOnUserPageAction(tab);
        tab.lastLoadError = null;
        this.historyRecorder.noteNavigationIntent(tab, 'forward-back');
        try {
            return await this.withTabOperation(tab, 'go-forward', () => tab.controller.goForward(), {
                signal,
                userNavigation: origin === 'user',
            });
        }
        finally {
            this.historyRecorder.clearNavigationIntent(tab, 'forward-back');
        }
    }
    async reload(target, signal, origin = 'user') {
        const tab = await this.requireBrowserTab(target, {
            allowLegacyActive: true,
            createIfMissing: true,
            bounds: OFFSCREEN_BOUNDS,
        });
        if (origin === 'user')
            this.takeOverOnUserPageAction(tab);
        tab.lastLoadError = null;
        return this.withTabOperation(tab, 'reload', () => tab.controller.reload(), {
            signal,
            userNavigation: origin === 'user',
        });
    }
    async forceReload(target) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        try {
            await this.ensureWebviewPage(tab);
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        const wc = this.getWebContents(tab);
        if (!wc)
            return { success: false, error: 'WebContents not available' };
        this.takeOverOnUserPageAction(tab);
        tab.lastLoadError = null;
        this.noteUserBrowserTakeover(tab);
        wc.reloadIgnoringCache();
        return { success: true, tabId: tab.tabId };
    }
    async setZoom(factor, target) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        this.takeOverOnUserPageAction(tab);
        const nextFactor = Math.min(3, Math.max(0.25, factor));
        const result = await tab.controller.setZoomFactor(nextFactor);
        return {
            ...result,
            tabId: tab.tabId,
            zoomFactor: tab.controller.getZoomFactor(),
        };
    }
    /**
     * Find in a Browser tab page for the shared search bar; results arrive as
     * FIND_RESULT events. The bar searches the tab just selected, so a suspended
     * page or a missing webview guest is restored first, like other page actions.
     */
    async findInPage(request, target) {
        const requestedTabId = normalizeBrowserTarget(target).tabId;
        const generation = typeof requestedTabId === 'number' ? this.nextFindGeneration(requestedTabId) : null;
        let tab;
        try {
            tab = await this.requireBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        // Another search or a stop for this tab came in while its page was restored.
        if (generation !== null && this.findGenerations.get(tab.tabId) !== generation) {
            return { success: true, tabId: tab.tabId, superseded: true };
        }
        const wc = this.getWebContents(tab);
        if (!wc || wc.isDestroyed())
            return { success: false, error: 'WebContents not available' };
        // Finding scrolls and selects in the page.
        this.takeOverOnUserPageAction(tab);
        tab.findInPage = runFindInPage(wc, request);
        return { success: true, tabId: tab.tabId, requestId: tab.findInPage.requestId };
    }
    stopFindInPage(action, target) {
        const requestedTabId = normalizeBrowserTarget(target).tabId;
        // Also drops a search still waiting for this tab's page to be restored.
        if (typeof requestedTabId === 'number')
            this.nextFindGeneration(requestedTabId);
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        tab.findInPage = undefined;
        const wc = this.getWebContents(tab);
        if (wc && !wc.isDestroyed())
            wc.stopFindInPage(action);
        return { success: true, tabId: tab.tabId };
    }
    nextFindGeneration(tabId) {
        const generation = ++this.findGenerationSequence;
        this.findGenerations.set(tabId, generation);
        return generation;
    }
    /**
     * Clearing all browsing history also drops every Browser tab's back and
     * forward entries; each tab keeps the page it shows now.
     */
    clearAllNavigationHistory() {
        this.navigationHistoryClearEpoch += 1;
        try {
            this.registry.trimNavigationHistoryToActiveEntry();
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] saved navigation history trim failed: ${safeError(error)}`);
        }
        for (const snapshot of this.coldResumeSnapshots.values()) {
            const history = snapshot.navigationHistory;
            if (!history || history.entries.length <= 1)
                continue;
            snapshot.navigationHistory = trimNavigationSnapshotToActiveEntry(history);
        }
        for (const tab of this.tabs.values()) {
            if (tab.miniApp)
                continue;
            const wc = this.getWebContents(tab);
            if (!wc || wc.isDestroyed())
                continue;
            try {
                // Chromium keeps the last committed entry, so the page itself stays.
                wc.navigationHistory.clear();
            }
            catch (error) {
                logger.warn(`[EmbeddedBrowser] navigation history clear failed tab=${tab.tabId}: ${safeError(error)}`);
            }
        }
        try {
            this.registry.flush();
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] saved navigation history flush failed: ${safeError(error)}`);
        }
    }
    async clearCookies(target) {
        let tab;
        try {
            tab = await this.requireBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        const wc = this.getWebContents(tab);
        if (!wc)
            return { success: false, error: 'WebContents not available' };
        // The Browser session is shared: every page the Agent controls loses its sign-in.
        this.takeOverAllAgentControl();
        await this.withTabOperation(tab, 'clear-cookies', () => wc.session.clearStorageData({ storages: ['cookies'] }));
        return { success: true, tabId: tab.tabId };
    }
    async clearCache(target) {
        let tab;
        try {
            tab = await this.requireBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        const wc = this.getWebContents(tab);
        if (!wc)
            return { success: false, error: 'WebContents not available' };
        this.takeOverAllAgentControl();
        await this.withTabOperation(tab, 'clear-cache', () => wc.session.clearCache());
        return { success: true, tabId: tab.tabId };
    }
    async setCommentMode(enabled, placeholder, options) {
        let tab;
        try {
            tab = this.resolveBrowserTab(options, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserInput] comment-mode-request',
            requestedTabId: options?.tabId ?? null,
            requestedSessionId: options?.sessionId ?? null,
            resolvedTabId: tab?.tabId ?? null,
            resolvedSessionId: tab?.sessionId ?? null,
            globalActiveTabId: this.activeTabId,
            enabled,
            targetAvailable: Boolean(tab),
            targetSuspended: typeof options?.tabId === 'number'
                ? this.suspendedBrowserTab(options.tabId) !== undefined
                : false,
        });
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        if (typeof placeholder === 'string' && placeholder.trim()) {
            tab.commentPlaceholder = placeholder;
        }
        if (options?.selectionMode) {
            tab.commentSelectionMode = normalizeCommentSelectionMode(options.selectionMode);
        }
        if (options?.theme) {
            tab.commentTheme = options.theme;
        }
        if (options?.palette) {
            tab.commentThemePalette = options.palette;
        }
        if (options?.strings)
            tab.commentStrings = options.strings;
        if (options?.locale)
            tab.commentLocale = options.locale;
        if (options?.pageKind)
            tab.commentPageKind = options.pageKind;
        if (options?.quota)
            tab.commentQuota = options.quota;
        const hasHint = typeof options?.hint === 'string';
        const hint = enabled && hasHint ? options.hint.trim().slice(0, 200) : '';
        if (typeof options?.propsExpanded === 'boolean' && !this.propsPanelPreferenceKnown) {
            this.propsPanelExpanded = options.propsExpanded;
        }
        // Runtime defence in depth: the typed `commentKeys?: string[]` is
        // trusted, but a non-array runtime value must never silently turn
        // into a full clear. The shared helper fails closed: an explicit
        // malformed array is rejected with an error, while a missing field
        // keeps the legacy full-clear path.
        let selectiveKeys;
        if (options && 'commentKeys' in options) {
            const result = normalizeCommentKeys(options.commentKeys);
            if (!result.ok)
                return { success: false, error: result.error };
            if (result.selective)
                selectiveKeys = result.keys;
        }
        const generation = tab.navigationGeneration ?? 0;
        await this.withTabOperation(tab, 'install-comment-bridge', () => this.installCommentBridge(tab));
        if (generation !== (tab.navigationGeneration ?? 0)) {
            return { success: false, error: 'Browser navigated before comment mode could be changed' };
        }
        if (!enabled && !options?.clearComments && tab.commentModeEnabled) {
            // A comment the user already saved must finish delivering before the mode
            // turns off: a mutation whose task starts after the flip is rejected, so
            // a host toggle (shortcut, toolbar, menu, Escape) would silently drop it.
            await this.drainCommentQueueBeforeDisable(tab);
            if (generation !== (tab.navigationGeneration ?? 0)) {
                return { success: false, error: 'Browser navigated before comment mode could be changed' };
            }
        }
        if (options?.clearComments) {
            this.recordCommentClear(tab, selectiveKeys);
            // Selective path is taken whenever the host supplies `commentKeys`,
            // even if the list is empty. Only the absence of the field falls
            // back to the legacy full clear. The selective path filters out
            // only events about the listed keys, so a comment the user just
            // created or edited while a send was in flight survives untouched;
            // the legacy path drops the entire queue because the page has been
            // wiped.
            const selective = Array.isArray(options.commentKeys);
            if (selective && selectiveKeys && selectiveKeys.length > 0) {
                const clearedKeys = new Set(selectiveKeys);
                const before = tab.commentEvents.length;
                tab.commentEvents = tab.commentEvents.filter((event) => {
                    if (event.type === 'comment-added') {
                        const key = event.payload?.commentKey;
                        return !(typeof key === 'string' && clearedKeys.has(key));
                    }
                    if (event.type === 'comment-removed') {
                        return !(typeof event.commentKey === 'string' && clearedKeys.has(event.commentKey));
                    }
                    // `comments-renumbered` events apply to all survivors; keep
                    // them so the host's projection stays consistent.
                    return true;
                });
                this.logCommentEventsCleared(tab, 'set-comment-mode-selective', before - tab.commentEvents.length);
            }
            else if (!selective) {
                this.logCommentEventsCleared(tab, 'set-comment-mode', tab.commentEvents.length);
                tab.commentEvents = [];
            }
            else {
                // Explicit empty commentKeys is a no-op selective clear: the
                // queue and any in-flight events are preserved so the host's
                // projection stays consistent with the page.
                this.logCommentEventsCleared(tab, 'set-comment-mode-empty-selective', 0);
            }
            await this.withTabOperation(tab, 'clear-comment-overlay', () => this.postCommentBridgeMessage(tab, {
                type: 'clear-comments',
                ...(options.markSent ? { sent: true } : {}),
                ...(selective ? { commentKeys: selectiveKeys ?? [] } : {}),
            }));
        }
        tab.commentModeId = enabled
            ? (options?.modeId ??
                (tab.commentModeEnabled ? tab.commentModeId : undefined) ??
                randomUUID())
            : undefined;
        tab.commentModeEnabled = enabled;
        await this.withTabOperation(tab, 'set-comment-mode', () => this.postCommentBridgeMessage(tab, {
            type: 'set-enabled',
            enabled,
            selectionMode: tab.commentSelectionMode ?? 'dom_node',
            modeId: tab.commentModeId,
            theme: tab.commentTheme ?? 'system',
            ...(tab.commentThemePalette ? { palette: tab.commentThemePalette } : {}),
            ...(tab.commentPlaceholder ? { placeholder: tab.commentPlaceholder } : {}),
            ...(tab.commentStrings ? { strings: tab.commentStrings } : {}),
            ...(tab.commentLocale ? { locale: tab.commentLocale } : {}),
            ...(hasHint || !enabled ? { hint } : {}),
            ...(tab.commentPageKind ? { pageKind: tab.commentPageKind } : {}),
            ...(tab.commentQuota ? { quota: tab.commentQuota } : {}),
            propsExpanded: this.propsPanelExpanded,
        }));
        return {
            success: true,
            tabId: tab.tabId,
            annotationEnabled: enabled,
            propsExpanded: this.propsPanelExpanded,
        };
    }
    /** Chromium DevTools for this tab's page, in a window of its own. */
    async openDevTools(target) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        const contents = this.getWebContents(tab);
        if (!contents || contents.isDestroyed()) {
            return { success: false, error: 'The page is not available' };
        }
        contents.openDevTools({ mode: 'detach', activate: true });
        return { success: true, tabId: tab.tabId };
    }
    /** Asks the host renderer to act on this tab's comment layer. */
    sendCommentHostRequest(tab, action) {
        const renderer = this.getHostRenderer();
        if (!renderer)
            return false;
        renderer.send(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_HOST_REQUEST, {
            sessionId: tab.sessionId ?? null,
            tabId: tab.tabId,
            action,
        });
        return true;
    }
    /** Relays the app's ASR state/transcript into the page composer. */
    async updateCommentVoice(update, target) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        await this.postCommentBridgeMessage(tab, {
            type: 'voice-update',
            state: update.state,
            ...(typeof update.text === 'string' ? { text: update.text } : {}),
        });
        return { success: true, tabId: tab.tabId };
    }
    /**
     * Host UI layered over the page (the app's floating chat), in the host's
     * pixels over the page box. The page composer opens clear of it.
     */
    async setCommentHostObstacle(obstacle, target) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        await this.postCommentBridgeMessage(tab, {
            type: 'set-host-obstacle',
            rect: obstacle?.rect ?? null,
            viewport: obstacle?.viewport ?? null,
        });
        return { success: true, tabId: tab.tabId };
    }
    /** The Agent turn that received the sent comments ended: settle their bubbles. */
    async resolveSentComments(status, target, options) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        // Runtime validation: a malformed key must never silently widen the
        // operation into a full resolve. The shared helper fails closed and
        // only a missing field opts into the legacy full resolve path.
        let selectiveKeys;
        if (options && 'commentKeys' in options) {
            const result = normalizeCommentKeys(options.commentKeys);
            if (!result.ok)
                return { success: false, error: result.error };
            if (result.selective)
                selectiveKeys = result.keys;
        }
        let revisions;
        if (options && 'commentRevisions' in options) {
            const result = normalizeCommentRevisions(options.commentRevisions, selectiveKeys);
            if (!result.ok)
                return { success: false, error: result.error };
            revisions = result.revisions;
        }
        const resolvedTab = tab;
        await this.withTabOperation(resolvedTab, 'resolve-sent-comments', () => this.postCommentBridgeMessage(resolvedTab, {
            type: 'resolve-sent',
            status,
            ...(selectiveKeys ? { commentKeys: selectiveKeys } : {}),
            ...(revisions ? { commentRevisions: revisions } : {}),
        }));
        return { success: true, tabId: resolvedTab.tabId };
    }
    /** The chat composer dropped one comment: remove it and roll back its preview. */
    async removeComment(comment, target) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        // Runtime validation: a malformed commentKey must not be forwarded
        // to the page where it could silently no-op (or, worse, be coerced
        // into a different key). The IPC layer already rejects bad input
        // at the boundary; this is defence in depth for direct callers.
        if ('commentKey' in comment) {
            if (typeof comment.commentKey !== 'string') {
                return { success: false, error: 'commentKey must be a string' };
            }
            if (comment.commentKey.length === 0 || comment.commentKey.length > 200) {
                return { success: false, error: 'commentKey must be a non-empty ≤200 char string' };
            }
            if (comment.commentKey !== comment.commentKey.trim()) {
                return { success: false, error: 'commentKey must not have surrounding whitespace' };
            }
        }
        const resolvedTab = tab;
        await this.withTabOperation(resolvedTab, 'remove-comment', () => this.postCommentBridgeMessage(resolvedTab, { type: 'remove-comment', ...comment }));
        return { success: true, tabId: resolvedTab.tabId };
    }
    /**
     * Clear comment overlay state without touching annotation intent.
     *
     * Three paths share this entry point:
     * 1. **Legacy full clear** (no `options`, or `options` with no
     *    `commentKeys` field): drops the whole event queue, posts a bare
     *    `clear-comments` to the page, and keeps the existing semantics
     *    that other code paths rely on.
     * 2. **Selective clear** (`options.commentKeys` is an array): the
     *    queue is filtered to the listed keys, the bridge gets a
     *    `clear-comments` with `commentKeys` plus an optional `sent` flag,
     *    and unrelated events (sibling comments, renumber rows) survive.
     *    An explicit empty array is a no-op on both sides.
     * 3. **Fail-closed malformed keys**: an explicit but malformed
     *    `commentKeys` returns `{ success: false, error }` without ever
     *    mutating state.
     *
     * Crucially, this method MUST NOT change `tab.commentModeEnabled`,
     * MUST NOT post a `set-enabled` message, and MUST NOT touch the
     * selection mode. The accepted-send path uses it to settle just the
     * sent bubbles while a sibling composer keeps its own draft — flipping
     * the mode to disabled here would destroy the sibling draft.
     */
    async clearComments(target, options) {
        let tab;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        // Runtime defence in depth, shared with the IPC layer: a malformed
        // explicit array must never silently widen into a full clear.
        let selectiveKeys;
        let selective = null;
        if (options && 'commentKeys' in options) {
            const result = normalizeCommentKeys(options.commentKeys);
            if (!result.ok)
                return { success: false, error: result.error };
            selective = result.selective;
            if (result.selective)
                selectiveKeys = result.keys;
        }
        let revisions;
        if (options && 'commentRevisions' in options) {
            const result = normalizeCommentRevisions(options.commentRevisions, selectiveKeys);
            if (!result.ok)
                return { success: false, error: result.error };
            revisions = result.revisions;
        }
        const generation = tab.navigationGeneration ?? 0;
        await this.withTabOperation(tab, 'install-comment-bridge', () => this.installCommentBridge(tab));
        if (generation !== (tab.navigationGeneration ?? 0)) {
            return { success: false, error: 'Browser navigated before comments could be cleared' };
        }
        if (selective === true && selectiveKeys && selectiveKeys.length > 0) {
            // Fence asynchronous screenshots and later IPC deliveries before changing either projection.
            // A newer saved revision remains editable on the page and can still enter the event queue.
            this.recordCommentClear(tab, selectiveKeys, revisions);
            const clearedKeys = new Set(selectiveKeys);
            const before = tab.commentEvents.length;
            tab.commentEvents = tab.commentEvents.filter((event) => {
                if (event.type === 'comment-added') {
                    return !event.payload || !this.isCommentRevisionCleared(tab, event.payload);
                }
                if (event.type === 'comment-removed') {
                    // A real page deletion can belong to a newer revision; keep it for versioned sends.
                    const key = event.commentKey;
                    return !(typeof key === 'string' &&
                        clearedKeys.has(key) &&
                        !(revisions && Object.prototype.hasOwnProperty.call(revisions, key)));
                }
                return true;
            });
            this.logCommentEventsCleared(tab, 'clear-comments-selective', before - tab.commentEvents.length);
            await this.withTabOperation(tab, 'clear-comment-overlay', () => this.postCommentBridgeMessage(tab, {
                type: 'clear-comments',
                ...(options?.markSent === true ? { sent: true } : {}),
                commentKeys: selectiveKeys,
                ...(revisions ? { commentRevisions: revisions } : {}),
            }));
        }
        else if (selective === true) {
            // Explicit empty commentKeys: the queue and the page are left
            // untouched so a sibling composer's in-flight edits are preserved.
            this.logCommentEventsCleared(tab, 'clear-comments-empty-selective', 0);
        }
        else {
            // Legacy full clear also invalidates messages admitted before this boundary.
            this.recordCommentClear(tab);
            this.logCommentEventsCleared(tab, 'clear-comments', tab.commentEvents.length);
            tab.commentEvents = [];
            await this.withTabOperation(tab, 'clear-comment-overlay', () => this.postCommentBridgeMessage(tab, {
                type: 'clear-comments',
                ...(options?.markSent === true ? { sent: true } : {}),
            }));
        }
        return { success: true, tabId: tab.tabId };
    }
    ackCommentEvents(params) {
        let tab;
        try {
            tab = this.resolveBrowserTab(params, { allowLegacyActive: true });
        }
        catch (error) {
            return { success: false, error: safeError(error) };
        }
        if (!tab)
            return { success: false, error: 'No embedded tab is available' };
        const throughEventId = Math.max(0, Math.floor(params?.throughEventId ?? 0));
        if (throughEventId <= 0) {
            return {
                success: true,
                tabId: tab.tabId,
                throughEventId,
                ackedCount: 0,
                pendingCount: tab.commentEvents.length,
            };
        }
        const before = tab.commentEvents.length;
        tab.commentEvents = tab.commentEvents.filter((event) => event.eventId > throughEventId);
        const ackedCount = before - tab.commentEvents.length;
        logger.info({
            msg: '[EmbeddedBrowserComment] comment-events-acked',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            throughEventId,
            ackedCount,
            pendingCount: tab.commentEvents.length,
            pageHost: urlHost(tab.url),
        });
        if (ackedCount > 0) {
            this.ensureHiddenSweepTimer();
        }
        return {
            success: true,
            tabId: tab.tabId,
            throughEventId,
            ackedCount,
            pendingCount: tab.commentEvents.length,
        };
    }
    /**
     * User navigation from the Browser UI (address bar, retry, links opened in a tab); never
     * Agent control. Only `typed` navigations count as address bar input in history.
     */
    async navigate(url, target, options) {
        const typed = options?.typed === true;
        let tab = null;
        try {
            tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
        }
        catch {
            // executeTool reports the unresolved target.
        }
        if (tab) {
            this.takeOverOnUserPageAction(tab);
            tab.userNavigationCount = (tab.userNavigationCount ?? 0) + 1;
            this.noteUserBrowserTakeover(tab);
            if (typed)
                this.historyRecorder.noteNavigationIntent(tab, 'typed');
        }
        try {
            return await this.executeTool('navigate', { ...(target ?? {}), url: normalizeUrl(url) });
        }
        finally {
            if (tab) {
                tab.userNavigationCount = Math.max(0, (tab.userNavigationCount ?? 1) - 1);
                if (typed)
                    this.historyRecorder.clearNavigationIntent(tab, 'typed');
            }
        }
    }
    getActiveTab() {
        return this.activeTabId === null ? null : (this.tabs.get(this.activeTabId) ?? null);
    }
    async withTabOperation(tab, label, operation, options = {}) {
        if (tab.windowTransferPhase === 'preparing') {
            throw Object.assign(new Error('Mini App window is changing'), { code: 'busy' });
        }
        if (!tab.controller.getWebContents())
            await this.ensureWebviewPage(tab);
        const previousOperationCount = Math.max(0, tab.operationCount ?? 0);
        tab.operationCount = previousOperationCount + 1;
        const userNavigation = options.userNavigation === true || (tab.userNavigationCount ?? 0) > 0;
        const agentOperation = this.agentToolScope.getStore()?.active === true && !userNavigation;
        if (agentOperation) {
            tab.agentOperationCount = Math.max(0, tab.agentOperationCount ?? 0) + 1;
            tab.lastAgentOperationAt = nowMs();
            this.clearAgentKeepaliveTimer(tab);
        }
        else if (options.userNavigation === true) {
            this.noteUserBrowserTakeover(tab);
        }
        if (previousOperationCount === 0) {
            tab.controller.setBackgroundThrottlingAllowed(false);
        }
        tab.lastUsedAt = nowMs();
        const startedAt = nowMs();
        const hiddenAtStart = tab.hiddenAt != null || tab.bounds.x < 0 || tab.bounds.y < 0;
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserOperation] start',
            label,
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            hidden: hiddenAtStart,
            operationCount: tab.operationCount,
        });
        let outcome = 'success';
        let operationPromise;
        let operationSettled = true;
        let releaseWhenSettled = false;
        let operationReleased = false;
        const pageLoss = new AbortController();
        const pageLossAborts = this.tabOperationAborts.get(tab.tabId) ?? new Set();
        pageLossAborts.add(pageLoss);
        this.tabOperationAborts.set(tab.tabId, pageLossAborts);
        const operationSignal = options.signal
            ? AbortSignal.any([options.signal, pageLoss.signal])
            : pageLoss.signal;
        const releaseOperation = () => {
            if (operationReleased)
                return;
            operationReleased = true;
            pageLossAborts.delete(pageLoss);
            if (pageLossAborts.size === 0 && this.tabOperationAborts.get(tab.tabId) === pageLossAborts)
                this.tabOperationAborts.delete(tab.tabId);
            tab.operationCount = Math.max(0, (tab.operationCount ?? 1) - 1);
            if (agentOperation) {
                tab.agentOperationCount = Math.max(0, (tab.agentOperationCount ?? 1) - 1);
            }
            const withinAgentKeepalive = tab.operationCount === 0 && isWithinAgentKeepalive(tab);
            if (tab.operationCount === 0 && !withinAgentKeepalive) {
                tab.controller.setBackgroundThrottlingAllowed(true);
                // The keepalive lapsed while this operation ran, so its expiry timer
                // skipped the hand-back: return a dialog the Agent left to the user now.
                this.releaseHeldJsDialogToUser(tab);
            }
            browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserOperation] settled',
                label,
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                hidden: hiddenAtStart,
                outcome,
                durationMs: nowMs() - startedAt,
                operationCount: tab.operationCount,
                agentKeepalive: withinAgentKeepalive,
            });
            if (tab.operationCount === 0) {
                if (withinAgentKeepalive) {
                    // Keep the tab responsive between consecutive agent actions:
                    // suspending here destroys the WebContents and cold-resumes the
                    // page, which drops SPA state and invalidates element refs the
                    // model still holds; re-throttling freezes page timers while the
                    // panel is hidden or the host window is occluded.
                    this.scheduleAgentKeepaliveExpiry(tab);
                }
                else if (!userNavigation && tab.hiddenAt != null && this.activeTabId !== tab.tabId) {
                    // A user navigation in a hidden tab (a new tab opening its URL before
                    // show) leaves reclaiming to the hidden-tab sweep.
                    void this.suspendTab(tab, 'background-tab-operation-settled');
                }
            }
            this.ensureHiddenSweepTimer();
        };
        const markOperationSettled = () => {
            operationSettled = true;
            if (releaseWhenSettled)
                releaseOperation();
        };
        try {
            if (options.signal?.aborted)
                throw new Error('ABORTED: Browser action was cancelled');
            // A minimized pop-out is hidden only for memory management; its page never leaves its window.
            const hidden = !tab.detachedWindow && (tab.hiddenAt != null || tab.bounds.x < 0 || tab.bounds.y < 0);
            if (hidden && options.requiresBackgroundRender !== false) {
                const lastForegroundBounds = tab.lastForegroundBounds;
                const renderOptions = {
                    signal: operationSignal,
                    schedulingKey: typeof tab.sessionId === 'string' ? tab.sessionId : `browser-tab:${tab.tabId}`,
                    ...(options.operationTimeoutMs ? { operationTimeoutMs: options.operationTimeoutMs } : {}),
                    ...(lastForegroundBounds
                        ? {
                            bounds: {
                                x: 0,
                                y: 0,
                                width: lastForegroundBounds.width,
                                height: lastForegroundBounds.height,
                            },
                        }
                        : {}),
                };
                // The action follows every abort of its render request except a
                // foreground claim. A panel reveal only takes the page off the shared
                // background compositor; the page is now on screen and the action
                // continues there under the caller's signal and the same deadline.
                // The claim never restarts the operation.
                const action = new AbortController();
                const abortAction = (source) => {
                    if (!action.signal.aborted)
                        action.abort(source.reason);
                };
                operationSignal.addEventListener('abort', () => abortAction(operationSignal), {
                    once: true,
                });
                const render = {
                    startedAt,
                };
                const run = (signal) => {
                    render.signal = signal;
                    render.startedAt = nowMs();
                    signal.addEventListener('abort', () => {
                        if (!isBackgroundRenderForegroundClaim(signal))
                            abortAction(signal);
                    }, { once: true });
                    operationSettled = false;
                    operationPromise = Promise.resolve().then(() => operation(action.signal));
                    render.operation = operationPromise;
                    void operationPromise.then(markOperationSettled, markOperationSettled);
                    return operationPromise;
                };
                try {
                    return await this.backgroundRenderHost.run(tab.controller, run, renderOptions);
                }
                catch (renderError) {
                    const handedOff = render.operation;
                    // A request claimed before its operation started had no effect; it fails as before.
                    if (!handedOff || !isBackgroundRenderForegroundClaim(render.signal))
                        throw renderError;
                    browserInputDiagnosticLogger.info({
                        msg: '[EmbeddedBrowserOperation] foreground-handoff',
                        label,
                        tabId: tab.tabId,
                        sessionId: tab.sessionId,
                        durationMs: nowMs() - startedAt,
                    });
                    const deadlineMs = options.operationTimeoutMs ?? BROWSER_TIMEOUTS.tabOperation;
                    return await withTimeout((timeoutSignal) => {
                        timeoutSignal.addEventListener('abort', () => abortAction(timeoutSignal), {
                            once: true,
                        });
                        return handedOff;
                    }, Math.max(1, deadlineMs - (nowMs() - render.startedAt)), `withTabOperation[${label}]`, { signal: operationSignal });
                }
            }
            const operationTimeoutMs = options.operationTimeoutMs ?? BROWSER_TIMEOUTS.tabOperation;
            return await withTimeout((timeoutSignal) => {
                operationSettled = false;
                operationPromise = Promise.resolve().then(() => operation(timeoutSignal));
                void operationPromise.then(markOperationSettled, markOperationSettled);
                return operationPromise;
            }, operationTimeoutMs, `withTabOperation[${label}]`, { signal: operationSignal });
        }
        catch (caught) {
            outcome = 'error';
            const error = pageLoss.signal.aborted ? browserPageDestroyedError(label) : caught;
            browserInputDiagnosticLogger.warn({
                msg: '[EmbeddedBrowserOperation] failed',
                label,
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                hidden: hiddenAtStart,
                durationMs: nowMs() - startedAt,
                error: safeError(error),
            });
            throw error;
        }
        finally {
            // A deadline settles the caller before a non-cooperative task necessarily stops. Keep the
            // tab lease and throttling state until that task acknowledges abort and actually settles.
            if (operationPromise && !operationSettled)
                releaseWhenSettled = true;
            else
                releaseOperation();
        }
    }
    isAgentCursorVisible(tab) {
        return isAgentCursorVisible({
            tab,
            activeTabId: this.activeTabId,
            session: typeof tab.sessionId === 'string' ? this.sessions.get(tab.sessionId) : undefined,
            hostWindow: this.hostWindow,
        });
    }
    getOrCreateSession(sessionId) {
        const existing = this.sessions.get(sessionId);
        if (existing)
            return existing;
        const now = nowMs();
        const session = {
            sessionId,
            tabIds: [],
            selectedTabId: null,
            visibleTabId: null,
            createdAt: now,
            updatedAt: now,
        };
        this.sessions.set(sessionId, session);
        return session;
    }
    attachTabToSession(tab) {
        if (typeof tab.sessionId !== 'string')
            return;
        const session = this.getOrCreateSession(tab.sessionId);
        if (!session.tabIds.includes(tab.tabId))
            session.tabIds.push(tab.tabId);
        if (session.selectedTabId === null)
            session.selectedTabId = tab.tabId;
        session.updatedAt = nowMs();
    }
    detachTabFromSession(tab) {
        this.forgetAgentTab(tab.tabId);
        if (typeof tab.sessionId === 'string')
            this.removeTabFromSession(tab.sessionId, tab.tabId);
    }
    /**
     * The one place a tab leaves its session's bookkeeping: every per-session
     * pointer at it is cleared here, so a new pointer field is added once.
     */
    removeTabFromSession(sessionId, tabId) {
        const session = this.sessions.get(sessionId);
        if (!session)
            return;
        session.tabIds = session.tabIds.filter((id) => id !== tabId);
        if (session.selectedTabId === tabId)
            session.selectedTabId = session.tabIds[0] ?? null;
        if (session.agentTabId === tabId)
            session.agentTabId = null;
        if (session.visibleTabId === tabId)
            session.visibleTabId = null;
        if (session.pendingRevealTabId === tabId)
            session.pendingRevealTabId = null;
        if (session.agentRevealTabId === tabId)
            session.agentRevealTabId = null;
        session.updatedAt = nowMs();
        if (session.tabIds.length === 0)
            this.sessions.delete(sessionId);
    }
    markTabSelected(tab, preserveAgentTarget = false) {
        this.activeTabId = tab.tabId;
        this.markTabSessionSelected(tab, preserveAgentTarget);
    }
    markTabSessionSelected(tab, preserveAgentTarget = false) {
        tab.lastUsedAt = nowMs();
        if (typeof tab.sessionId !== 'string')
            return;
        const session = this.getOrCreateSession(tab.sessionId);
        if (!session.tabIds.includes(tab.tabId))
            session.tabIds.push(tab.tabId);
        if (!preserveAgentTarget && session.selectedTabId !== tab.tabId)
            session.agentTabId = null;
        session.selectedTabId = tab.tabId;
        session.updatedAt = nowMs();
        if (tab.persistentTabId)
            this.registry.selectTab(tab.sessionId, tab.persistentTabId);
    }
    markTabVisible(tab, preserveAgentTarget = false) {
        const previousHiddenAt = tab.hiddenAt ?? null;
        const hiddenMs = previousHiddenAt === null ? 0 : nowMs() - previousHiddenAt;
        this.markTabSelected(tab, preserveAgentTarget);
        tab.controller.setAudioMuted(false);
        tab.hiddenAt = null;
        if (previousHiddenAt !== null)
            this.notifyMiniAppAttention(tab);
        if (typeof tab.sessionId !== 'string')
            return;
        const session = this.getOrCreateSession(tab.sessionId);
        session.visibleTabId = tab.tabId;
        if (session.pendingRevealTabId === tab.tabId)
            session.pendingRevealTabId = null;
        session.updatedAt = nowMs();
        if (hiddenMs > 0)
            this.logTabLifecycle('shown', tab, { hiddenMs });
        this.notifyMiniAppVisibility();
    }
    markTabHidden(tab) {
        tab.controller.setAudioMuted(true);
        this.backgroundRenderHost.releaseForeground(tab.controller);
        void tab.controller.hideAgentCursor?.();
        const wasVisible = tab.hiddenAt == null;
        tab.hiddenAt = tab.hiddenAt ?? nowMs();
        if (typeof tab.sessionId === 'string') {
            const session = this.sessions.get(tab.sessionId);
            if (session) {
                if (session.visibleTabId === tab.tabId)
                    session.visibleTabId = null;
                session.updatedAt = nowMs();
            }
        }
        if (wasVisible) {
            this.logTabLifecycle('hidden', tab);
            this.notifyMiniAppAttention(tab);
        }
        this.notifyMiniAppVisibility();
        this.ensureHiddenSweepTimer();
    }
    claimLayoutCommand(tab, layoutCommandId) {
        if (typeof layoutCommandId !== 'number')
            return true;
        const previousCommandId = tab.lastLayoutCommandId ?? 0;
        if (layoutCommandId < previousCommandId) {
            logger.info({
                msg: '[EmbeddedBrowserBounds] stale-layout-command-ignored',
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                layoutCommandId,
                previousCommandId,
            });
            return false;
        }
        tab.lastLayoutCommandId = layoutCommandId;
        return true;
    }
    claimShowLayoutCommand(layoutCommandId) {
        if (typeof layoutCommandId !== 'number')
            return true;
        if (layoutCommandId < this.latestShowLayoutCommandId)
            return false;
        this.latestShowLayoutCommandId = layoutCommandId;
        return true;
    }
    isLatestShowLayoutCommand(layoutCommandId) {
        return (typeof layoutCommandId !== 'number' || layoutCommandId === this.latestShowLayoutCommandId);
    }
    ensureHiddenSweepTimer() {
        if (this.hiddenSweepTimer)
            return;
        if (!Array.from(this.tabs.values()).some((tab) => tab.hiddenAt != null))
            return;
        const timer = setInterval(() => void this.sweepHiddenTabs(), HIDDEN_SWEEP_INTERVAL_MS);
        timer.unref?.();
        this.hiddenSweepTimer = timer;
    }
    stopHiddenSweepTimerIfIdle() {
        if (!this.hiddenSweepTimer)
            return;
        if (Array.from(this.tabs.values()).some((tab) => tab.hiddenAt != null))
            return;
        clearInterval(this.hiddenSweepTimer);
        this.hiddenSweepTimer = null;
    }
    sweepHiddenTabs() {
        const hiddenTabs = Array.from(this.tabs.values()).filter((tab) => tab.hiddenAt != null);
        if (hiddenTabs.length === 0) {
            this.stopHiddenSweepTimerIfIdle();
            return;
        }
        const budget = this.adaptiveBudget.sample(hiddenTabs.map((tab) => ({ tabId: tab.tabId, webContents: this.getWebContents(tab) })));
        if (budget.pressure !== this.lastResourceDiagnosticPressure) {
            this.lastResourceDiagnosticPressure = budget.pressure;
            this.browserResourceDiagnostics.sample(`memory-pressure:${budget.pressure}`);
        }
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserResource] adaptive-budget',
            pressure: budget.pressure,
            deviceCap: budget.deviceCap,
            hiddenTabBudget: budget.hiddenTabBudget,
            hiddenTabCount: hiddenTabs.length,
            availableMemoryMiB: Math.round(budget.availableBytes / 1024 ** 2),
            totalMemoryGiB: Math.round((budget.totalBytes / 1024 ** 3) * 10) / 10,
        });
        // Reclaim order follows Codex: other chats' background pages first, then
        // other chats' selected pages (once their 30-minute protection ends), the
        // chat the user is on last; least recently used first within each group.
        const currentSessionId = this.activeTabId === null ? undefined : this.tabs.get(this.activeTabId)?.sessionId;
        const reclaimRank = (tab) => {
            if (typeof tab.sessionId !== 'string')
                return 0;
            if (tab.sessionId === currentSessionId)
                return 2;
            return this.sessions.get(tab.sessionId)?.selectedTabId === tab.tabId ? 1 : 0;
        };
        hiddenTabs.sort((a, b) => reclaimRank(a) - reclaimRank(b) ||
            (a.lastUsedAt ?? a.hiddenAt ?? 0) - (b.lastUsedAt ?? b.hiddenAt ?? 0));
        const reclaimableTabs = hiddenTabs.filter((tab) => this.canDestroyHiddenTab(tab));
        const hiddenTabBudget = Math.min(MAX_HIDDEN_TABS, budget.hiddenTabBudget);
        const overBudgetCount = Math.max(0, reclaimableTabs.length - hiddenTabBudget);
        const overBudgetTabIds = new Set(reclaimableTabs.slice(0, overBudgetCount).map((tab) => tab.tabId));
        // Hidden pages are reclaimed only when they exceed the budget; time alone
        // never destroys a page the user may come back to.
        for (const tab of hiddenTabs) {
            if (!overBudgetTabIds.has(tab.tabId))
                continue;
            // Protection state can change between candidate selection and teardown.
            // Recheck immediately before destruction so a newly-started action/load
            // always wins the race against the periodic sweep.
            if (!this.canDestroyHiddenTab(tab))
                continue;
            void this.suspendTab(tab, `hidden-tab-limit:${budget.pressure}`);
        }
        this.stopHiddenSweepTimerIfIdle();
    }
    async suspendTab(tab, reason) {
        if (this.suspendingTabIds.has(tab.tabId) || !this.canDestroyHiddenTab(tab))
            return;
        const canColdResume = typeof tab.sessionId === 'string' && typeof tab.persistentTabId === 'string';
        if (!canColdResume) {
            // Sessionless hidden tabs (e.g. settings maintenance targets) keep no cold-resume
            // state; destroy them synchronously so a back-to-back create never reuses a dying tab.
            this.destroyTab(tab, reason, { preserveLogicalTab: false });
            return;
        }
        this.suspendingTabIds.add(tab.tabId);
        try {
            const pageResume = await Promise.race([
                capturePageResume(tab.controller),
                new Promise((resolve) => {
                    const timer = setTimeout(() => resolve(null), 250);
                    timer.unref?.();
                }),
            ]).catch(() => null);
            // A crash during the wait may already have replaced this tab with a rebuilt one.
            if (this.tabs.get(tab.tabId) !== tab || !this.canDestroyHiddenTab(tab))
                return;
            const navigationHistory = this.captureNavigationSnapshot(tab);
            if (typeof tab.sessionId === 'string' && typeof tab.persistentTabId === 'string') {
                this.coldResumeSnapshots.set(this.coldResumeKey(tab), {
                    navigationHistory,
                    pageResume,
                });
                this.rememberSuspendedBrowserTab(tab, tab.sessionId, tab.persistentTabId);
            }
            if (this.pagelessTabs.has(tab.tabId))
                onTelemetryTabSuspended(tab);
            this.destroyTab(tab, reason, { preserveLogicalTab: this.pagelessTabs.has(tab.tabId) });
        }
        finally {
            this.suspendingTabIds.delete(tab.tabId);
        }
    }
    /** Keep a Browser tab in its session without a page; its next use rebuilds the page. */
    rememberSuspendedBrowserTab(tab, sessionId, persistentTabId) {
        this.pagelessTabs.set(tab.tabId, {
            kind: 'browser',
            guestGeneration: tab.guestGeneration,
            tabId: tab.tabId,
            persistentTabId,
            sessionId,
            createdAt: tab.createdAt,
            lastUsedAt: tab.lastUsedAt,
            title: tab.title,
            url: tab.url,
            ...(tab.requestedUrl ? { requestedUrl: tab.requestedUrl } : {}),
            ...(tab.faviconUrl ? { faviconUrl: tab.faviconUrl } : {}),
            ...(tab.lastForegroundBounds ? { lastForegroundBounds: tab.lastForegroundBounds } : {}),
            lastLoadError: tab.lastLoadError,
            zoomFactor: tab.controller.getZoomFactor(),
            devicePreviewMode: tab.controller.getDevicePreviewMode(),
            devicePreviewState: tab.controller.getDevicePreviewState(),
        });
    }
    /**
     * Only a tab the user is looking at rebuilds right after its renderer dies, and at most
     * once per CRASHED_TAB_REBUILD_WINDOW_MS; other crashed tabs recover on next use.
     */
    claimCrashedTabRebuild(tab) {
        if (tab.hiddenAt != null || tab.bounds.x < 0 || tab.bounds.y < 0)
            return false;
        const now = nowMs();
        const lastRebuildAt = this.crashedTabRebuildAt.get(tab.tabId);
        if (lastRebuildAt !== undefined && now - lastRebuildAt < CRASHED_TAB_REBUILD_WINDOW_MS)
            return false;
        this.crashedTabRebuildAt.set(tab.tabId, now);
        return true;
    }
    releaseHeldJsDialogToUser(tab) {
        const webContents = this.getWebContents(tab);
        if (webContents)
            getBrowserJsDialogGate(webContents)?.releaseToUser();
    }
    /** The user drove the page from the host UI: a dialog the Agent held goes to the native box. */
    noteUserBrowserTakeover(tab) {
        const webContents = this.getWebContents(tab);
        if (webContents)
            getBrowserJsDialogGate(webContents)?.noteUserTakeover();
    }
    clearAgentKeepaliveTimer(tab) {
        if (tab.agentKeepaliveTimer) {
            clearTimeout(tab.agentKeepaliveTimer);
            tab.agentKeepaliveTimer = null;
        }
    }
    scheduleAgentKeepaliveExpiry(tab) {
        this.clearAgentKeepaliveTimer(tab);
        const elapsedMs = tab.lastAgentOperationAt == null
            ? AGENT_OPERATION_KEEPALIVE_MS
            : nowMs() - tab.lastAgentOperationAt;
        const delayMs = Math.max(0, AGENT_OPERATION_KEEPALIVE_MS - elapsedMs);
        const timer = setTimeout(() => {
            tab.agentKeepaliveTimer = null;
            if (this.tabs.get(tab.tabId) !== tab)
                return;
            if ((tab.operationCount ?? 0) > 0)
                return;
            if (isWithinAgentKeepalive(tab)) {
                // A newer agent operation refreshed the window after this timer was armed.
                this.scheduleAgentKeepaliveExpiry(tab);
                return;
            }
            // Agent control ended: a dialog it left open goes back to the user's native box.
            this.releaseHeldJsDialogToUser(tab);
            tab.controller.setBackgroundThrottlingAllowed(true);
            // Time alone never suspends a page the Agent used: only the hidden-tab
            // budget does, in the sweep.
            this.ensureHiddenSweepTimer();
        }, delayMs);
        timer.unref?.();
        tab.agentKeepaliveTimer = timer;
    }
    canDestroyHiddenTab(tab) {
        if (tab.miniApp)
            return false;
        const handoff = tab.sessionId ? this.questionnaireHandoffs.get(tab.sessionId) : undefined;
        if (handoff?.tab === tab)
            return false;
        if (tab.hiddenAt == null || (tab.operationCount ?? 0) > 0 || tab.commentEvents.length > 0) {
            return false;
        }
        const webContents = this.getWebContents(tab);
        // Keep the initiating page alive until its download settles.
        if (this.downloads.hasActiveDownload(webContents))
            return false;
        // Destroying a page blocked on a dialog would lose the user's answer.
        if (webContents && getBrowserJsDialogGate(webContents)?.hasOpenDialog())
            return false;
        // An agent mid-turn still holds refs into this page; destroying it would
        // cold-resume the tab and silently invalidate every outstanding handle.
        if (isWithinAgentKeepalive(tab))
            return false;
        // The page the Agent controls stays live for the whole turn (Codex keeps
        // pages in active Browser use the same way).
        const controllingSession = this.agentControl.sessionOfControlledTab(tab.tabId);
        const controlMode = controllingSession === undefined
            ? undefined
            : this.agentControl.peekSession(controllingSession)?.mode;
        if (controlMode === 'agent')
            return false;
        const hiddenMs = nowMs() - tab.hiddenAt;
        if (typeof tab.sessionId === 'string' &&
            this.sessions.get(tab.sessionId)?.selectedTabId === tab.tabId &&
            hiddenMs < SELECTED_TAB_PROTECTION_MS) {
            return false;
        }
        try {
            return tab.controller.getState().isLoading !== true || hiddenMs >= HIDDEN_LOADING_GRACE_MS;
        }
        catch {
            // Reclamation is optional. If the renderer state cannot be read, keep
            // the tab and retry on a later sweep instead of racing its teardown.
            return false;
        }
    }
    logTabLifecycle(event, tab, extra) {
        browserInputDiagnosticLogger.info({
            msg: `[EmbeddedBrowserLifecycle] ${event}`,
            guestGeneration: tab.guestGeneration ?? 1,
            event,
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            pageHost: urlHost(tab.url),
            webContentsId: this.getWebContents(tab)?.id ?? null,
            aliveMs: nowMs() - tab.createdAt,
            hiddenMs: extra?.hiddenMs ?? (tab.hiddenAt == null ? 0 : nowMs() - tab.hiddenAt),
            operationCount: tab.operationCount ?? 0,
            pendingCommentEventCount: tab.commentEvents.length,
            reason: extra?.reason ?? null,
        });
    }
    bindWebContentsResourceAudit(tab) {
        const contents = this.getWebContents(tab);
        if (!contents)
            return;
        const webContentsId = contents.id;
        let rendererPid = null;
        try {
            rendererPid = contents.getOSProcessId();
        }
        catch {
            // A renderer can disappear between creation and diagnostic binding.
        }
        const onRenderProcessGone = (_event, details) => {
            this.browserResourceDiagnostics.onRenderProcessGone();
            if (this.tabs.get(tab.tabId) === tab && tab.controller.getWebContents() === contents)
                onTelemetryPageCrash(tab, details, tab.operationCount > 0);
            browserInputDiagnosticLogger.warn({
                msg: '[EmbeddedBrowserLifecycle] render-process-gone',
                event: 'render-process-gone',
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                webContentsId,
                rendererPid,
                reason: details?.reason ?? null,
            });
            this.browserResourceDiagnostics.sample('render-process-gone');
            if (this.tabs.get(tab.tabId) === tab && tab.controller.getWebContents() === contents) {
                if (!tab.miniApp && !tab.detachedWindow && this.claimCrashedTabRebuild(tab))
                    this.crashedWebviewRebuildTabIds.add(tab.tabId);
                closeBrowserGuest(contents);
            }
        };
        this.addTabListener(tab, contents, 'render-process-gone', onRenderProcessGone);
        bindTelemetryResponsiveness(tab, (event, listener) => this.addTabListener(tab, contents, event, listener), () => tab.operationCount > 0);
        const once = contents.once;
        if (typeof once !== 'function')
            return;
        once.call(contents, 'destroyed', () => {
            const rebuildCrashedPage = this.crashedWebviewRebuildTabIds.delete(tab.tabId);
            const currentPage = tab.controller.getWebContents();
            const expected = this.destroyingTabIds.has(tab.tabId) ||
                this.tabs.get(tab.tabId) !== tab ||
                Boolean(currentPage && currentPage !== contents);
            this.browserResourceDiagnostics.onWebContentsDestroyed();
            browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserLifecycle] web-contents-destroyed',
                event: 'web-contents-destroyed',
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                webContentsId,
                rendererPid,
                expected,
            });
            if (!expected &&
                tab.controller.getWebContents() !== contents &&
                tab.controller.getWebContents())
                return;
            if (!expected) {
                this.revokeMiniAppLoopbackAuth(tab);
                this.miniAppDevicePermissions.forgetPage(webContentsId);
                tab.lastLoadError = {
                    code: -2,
                    description: 'Browser page needs recovery',
                    url: '',
                    ts: nowMs(),
                };
                // Operations still holding this page cannot complete; release the tab
                // now so recovery does not wait behind their deadlines.
                this.abortTabOperations(tab, 'page-destroyed');
                if (rebuildCrashedPage) {
                    void this.ensureWebviewPage(tab, 'crash').catch((error) => {
                        browserInputDiagnosticLogger.warn({
                            msg: '[EmbeddedBrowserLifecycle] crashed-tab-rebuild-failed',
                            tabId: tab.tabId,
                            sessionId: tab.sessionId,
                            error: safeError(error),
                        });
                    });
                }
                return;
            }
            this.browserResourceDiagnostics.sample('web-contents-destroyed');
        });
    }
    getHostWindow() {
        if (this.hostWindow && !this.hostWindow.isDestroyed())
            return this.hostWindow;
        return this.resolveParentWindow();
    }
    getHostRendererViewOffset(hostWebContentsId) {
        const bounds = this.getHostRendererViewBounds(hostWebContentsId);
        return {
            x: bounds ? (finiteNumber(bounds.x) ?? 0) : 0,
            y: bounds ? (finiteNumber(bounds.y) ?? 0) : 0,
        };
    }
    getHostRendererViewBounds(hostWebContentsIdOverride) {
        const hostWindow = this.getHostWindow();
        if (!hostWindow || hostWindow.isDestroyed())
            return null;
        const hostWebContentsId = hostWebContentsIdOverride ?? this.hostWebContentsId ?? hostWindow.webContents.id;
        const children = hostWindow.contentView?.children ?? [];
        for (const child of children) {
            const view = child;
            if (view.webContents?.id !== hostWebContentsId || typeof view.getBounds !== 'function') {
                continue;
            }
            return view.getBounds();
        }
        return null;
    }
    logBoundsDiagnostic(tab, rendererBounds, viewport, nativeBounds, layoutContext) {
        const hostWindow = this.getHostWindow();
        const hostWebContentsId = layoutContext?.hostWebContentsId ??
            this.hostWebContentsId ??
            hostWindow?.webContents.id ??
            null;
        const hostZoomFactor = layoutContext?.hostZoomFactor ?? this.hostZoomFactor;
        const hostRendererBounds = this.getHostRendererViewBounds(hostWebContentsId);
        const offset = this.getHostRendererViewOffset(hostWebContentsId);
        const key = JSON.stringify({
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            rendererBounds,
            nativeBounds,
            viewportWidth: viewport?.width ?? null,
            viewportHeight: viewport?.height ?? null,
            visualViewportWidth: viewport?.visualViewport?.width ?? null,
            visualViewportHeight: viewport?.visualViewport?.height ?? null,
            hostWebContentsId,
            hostZoomFactor,
            hostRendererBounds,
        });
        if (this.lastBoundsDiagnosticKey === key)
            return;
        this.lastBoundsDiagnosticKey = key;
        logger.info({
            msg: '[EmbeddedBrowserBounds] set-bounds',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            activeTabId: this.activeTabId,
            hostWindowId: hostWindow?.id ?? null,
            hostWindowWebContentsId: hostWindow?.webContents.id ?? null,
            hostWebContentsId,
            hostZoomFactor,
            rendererBounds,
            viewport: viewport ?? null,
            hostRendererBounds,
            coordinateSpace: 'renderer-css-to-native-dip',
            offset,
            nativeBounds,
        });
    }
    toNativePreviewLayout(layout, context) {
        if (!layout)
            return layout;
        const zoom = context?.hostZoomFactor ?? this.hostZoomFactor;
        return {
            offset: { x: Math.round(layout.offset.x * zoom), y: Math.round(layout.offset.y * zoom) },
            available: { width: layout.available.width * zoom, height: layout.available.height * zoom },
            hostZoomFactor: zoom,
        };
    }
    toContentViewBounds(bounds, layoutContext) {
        if (bounds.x < 0 || bounds.y < 0)
            return bounds;
        const scale = layoutContext?.hostZoomFactor ?? this.hostZoomFactor;
        const offset = this.getHostRendererViewOffset(layoutContext?.hostWebContentsId);
        if (scale === 1 && offset.x === 0 && offset.y === 0)
            return bounds;
        return {
            ...bounds,
            x: bounds.x * scale + offset.x,
            y: bounds.y * scale + offset.y,
            width: bounds.width * scale,
            height: bounds.height * scale,
        };
    }
    normalizeBounds(bounds, _viewport, layoutContext) {
        const contentViewBounds = this.toContentViewBounds(bounds, layoutContext);
        return {
            x: Math.round(contentViewBounds.x),
            y: Math.round(contentViewBounds.y),
            width: Math.max(1, Math.round(contentViewBounds.width)),
            height: Math.max(1, Math.round(contentViewBounds.height)),
        };
    }
    /**
     * Sweeps every other inline (non-detached) tab that is still occupying the
     * panel offscreen and returns the tabs it parked. Used both when committing
     * a normal tab switch and when the
     * selected target turns out to be a detached Mini App: a detached window's
     * page is display-owned by its own BrowserWindow, but the File Panel's page
     * for the *previous* inline tab is still attached and must not keep painting
     * over the panel's placeholder. Parking only hides and
     * mutes the page; reclamation is left to the hidden-tab sweep's idle and
     * budget limits so switching back stays a live, stateful handoff.
     * The target may be a sleeping Mini App tab that has no live page yet.
     */
    parkOtherVisibleInlineTabs(target, reason) {
        const previouslyVisibleTabs = Array.from(this.tabs.values()).filter((other) => other.tabId !== target.tabId &&
            !other.detachedWindow &&
            !(other.bounds.x === OFFSCREEN_BOUNDS.x && other.bounds.y === OFFSCREEN_BOUNDS.y));
        for (const other of previouslyVisibleTabs) {
            other.controller.setBounds(OFFSCREEN_BOUNDS);
            other.bounds = OFFSCREEN_BOUNDS;
            this.markTabHidden(other);
            browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserLifecycle] parked',
                event: 'parked',
                reason,
                tabId: other.tabId,
                targetTabId: target.tabId,
                sessionId: other.sessionId,
            });
        }
        return previouslyVisibleTabs;
    }
    /**
     * Single-visible invariant: stage the target at its real bounds, then sweep
     * other tabs offscreen unless the caller is placing independent Pad widgets. A
     * stale or duplicate setBounds for one session can therefore never leave
     * another session's page painted over the panel.
     */
    async showTab(target, bounds, options = {}) {
        if (this.tabs.get(target.tabId) !== target || target.detachedWindow)
            return false;
        if (!target.controller.getWebContents())
            await this.ensureWebviewPage(target);
        const handoffStartedAt = nowMs();
        const targetWasHidden = target.bounds.x === OFFSCREEN_BOUNDS.x && target.bounds.y === OFFSCREEN_BOUNDS.y;
        const foregroundHost = this.getHostWindow();
        if (foregroundHost)
            target.controller.addToParent(foregroundHost);
        if (options.previewLayout === undefined)
            await target.controller.setBounds(bounds);
        else
            await target.controller.setBounds(bounds, options.previewLayout);
        // A detach can finish while the bounds write is in flight; the page now
        // belongs to its own window and panel coordinates must not reach it.
        if (this.tabs.get(target.tabId) !== target || target.detachedWindow)
            return false;
        if (options.shouldCommit && !options.shouldCommit()) {
            if (targetWasHidden) {
                await target.controller.setBounds(OFFSCREEN_BOUNDS);
                target.bounds = OFFSCREEN_BOUNDS;
                this.markTabHidden(target);
            }
            return false;
        }
        target.bounds = bounds;
        target.lastForegroundBounds = bounds;
        this.markTabVisible(target, options.preserveAgentTarget);
        // Keep the previous page in place until the target has accepted its real
        // bounds. This avoids a blank compositor gap without adding a fixed sleep
        // to the live-to-live switch path.
        const previouslyVisibleTabs = options.parkOtherTabs === false
            ? []
            : this.parkOtherVisibleInlineTabs(target, 'background-tab-switch');
        if (previouslyVisibleTabs.length > 0) {
            browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserLifecycle] staged-handoff',
                event: 'staged-handoff',
                sourceTabIds: previouslyVisibleTabs.map((tab) => tab.tabId),
                targetTabId: target.tabId,
                sessionId: target.sessionId,
                durationMs: nowMs() - handoffStartedAt,
            });
        }
        try {
            this.getWebContents(target)?.invalidate();
        }
        catch {
            // The tab may be destroyed between foreground attachment and repaint.
        }
        return true;
    }
    async ensureActiveTab(bounds, sessionId) {
        const existing = this.getActiveTab();
        if (existing) {
            if (sessionId)
                existing.sessionId = sessionId;
            return existing;
        }
        return this.openTab({ active: true, bounds, sessionId });
    }
    async ensureTabForSession(bounds, sessionId, initialUrl, loadMode = 'agent', active = true) {
        const pending = this.ensuringSessionTabs.get(sessionId);
        if (pending)
            return pending;
        const existing = this.resolveTabBySession(sessionId);
        if (existing) {
            if (!existing.controller.getWebContents())
                await this.ensureWebviewPage(existing);
            return existing;
        }
        if (typeof sessionId === 'string') {
            const selectedTabId = this.sessions.get(sessionId)?.selectedTabId;
            if (typeof selectedTabId === 'number' && this.suspendedBrowserTab(selectedTabId)) {
                const resumed = await this.resumeSuspendedTab(selectedTabId, sessionId);
                if (resumed)
                    return resumed;
            }
        }
        return this.ensureSessionTabCreation(sessionId, () => this.openPersistedOrBlankTab({ active, bounds, sessionId, initialUrl, loadMode }));
    }
    async ensureSessionTabCreation(sessionId, create) {
        const pending = this.ensuringSessionTabs.get(sessionId);
        if (pending)
            return pending;
        const creation = create();
        this.ensuringSessionTabs.set(sessionId, creation);
        try {
            return await creation;
        }
        finally {
            // adoptSession may have moved the pending entry to another session key.
            for (const [key, pendingCreation] of this.ensuringSessionTabs) {
                if (pendingCreation === creation)
                    this.ensuringSessionTabs.delete(key);
            }
        }
    }
    async openPersistedOrBlankTab(args) {
        const clearEpoch = this.navigationHistoryClearEpoch;
        const persisted = typeof args.sessionId === 'string' ? this.registry.getSelectedTab(args.sessionId) : null;
        const coldResume = persisted && typeof args.sessionId === 'string'
            ? this.coldResumeSnapshots.get(this.coldResumeKey({
                sessionId: args.sessionId,
                persistentTabId: persisted.persistentTabId,
            }))
            : undefined;
        const navigationHistory = args.initialUrl
            ? undefined
            : (coldResume?.navigationHistory ??
                (persisted?.navigationHistory
                    ? {
                        activeIndex: persisted.navigationHistory.activeIndex,
                        entries: persisted.navigationHistory.entries.map((entry) => ({ ...entry })),
                    }
                    : undefined));
        const tab = await this.openTab({
            ...args,
            ...(navigationHistory ? { navigationHistory, navigationHistoryClearEpoch: clearEpoch } : {}),
            ...(!args.initialUrl && coldResume?.pageResume ? { pageResume: coldResume.pageResume } : {}),
            ...(persisted
                ? {
                    persistentTabId: persisted.persistentTabId,
                    ...(persisted.requestedUrl ? { requestedUrl: persisted.requestedUrl } : {}),
                    url: args.initialUrl ?? persisted.url,
                    ...(args.initialUrl ? {} : { restoredPage: true }),
                }
                : args.initialUrl
                    ? { url: args.initialUrl }
                    : {}),
        });
        if (coldResume) {
            this.coldResumeSnapshots.delete(this.coldResumeKey({
                sessionId: args.sessionId,
                persistentTabId: persisted?.persistentTabId ?? null,
            }));
        }
        return tab;
    }
    consumeMiniAppLinkGesture(tab) {
        const gesture = tab.externalLinkGesture;
        delete tab.externalLinkGesture;
        return (gesture !== undefined &&
            gesture.navigationGeneration === tab.navigationGeneration &&
            gesture.webContents === this.getWebContents(tab) &&
            nowMs() - gesture.at <= MINI_APP_EXTERNAL_LINK_ACTIVATION_MS);
    }
    async notifyMiniAppLinkBlocked(tab) {
        const parent = tab.detachedWindow ?? this.getHostWindow();
        if (!parent ||
            this.isUncommittedMiniAppTab(tab) ||
            !isDetachedWindowInView(parent) ||
            (!tab.detachedWindow && !isShownInPanel(tab)) ||
            !this.consumeMiniAppLinkGesture(tab)) {
            return;
        }
        try {
            const { getIsEn } = await import('../../utils/tool');
            if (!isDetachedWindowInView(parent) || this.tabs.get(tab.tabId) !== tab)
                return;
            const isEn = getIsEn();
            await dialog.showMessageBox(parent, {
                type: 'info',
                message: isEn
                    ? 'This link can only be opened inside the Mini App.'
                    : '此链接只能在轻应用内打开。',
                buttons: [isEn ? 'Close' : '关闭'],
                noLink: true,
            });
        }
        catch {
            logger.warn({ msg: '[EmbeddedBrowser] Mini App link notice failed', tabId: tab.tabId });
        }
    }
    async openPageTab(source, rawUrl) {
        const url = normalizePersistedBrowserUrl(rawUrl);
        if (!url ||
            this.tabs.get(source.tabId) !== source ||
            (url.startsWith('file:') && !source.url.startsWith('file:'))) {
            return;
        }
        // Do not let a slow page open override a newer user selection or a hide.
        const showLayoutCommandId = this.latestShowLayoutCommandId;
        // During an Agent action, or shortly after an Agent click: a target=_blank
        // page may start opening after the click returned. Only a page of the
        // Agent's in agent mode counts: the tab it controls, or its own page the
        // user has not used. A page the user opens from their own tab (also while
        // the Agent reads it), after a takeover or after the turn ended is the user's.
        const sourceSessionId = source.sessionId;
        const sourceRecord = this.agentControl.tab(source.tabId);
        const openedByAgent = typeof sourceSessionId === 'string' &&
            this.agentControl.peekSession(sourceSessionId)?.mode === 'agent' &&
            (this.agentControl.controlledTabId(sourceSessionId) === source.tabId ||
                (sourceRecord?.owner === 'agent' &&
                    sourceRecord.sessionId === sourceSessionId &&
                    sourceRecord.userTouched !== true)) &&
            ((source.agentExecutionGlowLeases ?? 0) > 0 || (source.agentClickGraceUntil ?? 0) > nowMs());
        // One click owns one page-open attempt, even when the host blocks it.
        if (openedByAgent)
            delete source.agentClickGraceUntil;
        if (source.miniApp && new URL(url).origin === source.miniApp.origin) {
            if (openedByAgent) {
                this.agentTabOutcomes.set(sourceSessionId, {
                    ...this.agentTabOutcomes.get(sourceSessionId),
                    blockedMiniAppLink: true,
                });
            }
            else {
                await this.notifyMiniAppLinkBlocked(source);
            }
            return;
        }
        const canRevealDetachedPanel = () => {
            if (!source.detachedPanelVisible || !source.lastForegroundBounds)
                return false;
            const host = this.getHostWindow();
            return host !== null && isDetachedWindowInView(host);
        };
        // A detached page needs a currently visible panel to reveal a Browser tab.
        if (!openedByAgent && source.miniApp && source.detachedWindow && !canRevealDetachedPanel()) {
            const target = new URL(url);
            if (this.isUncommittedMiniAppTab(source) ||
                !isDetachedWindowInView(source.detachedWindow) ||
                (target.protocol !== 'http:' && target.protocol !== 'https:')) {
                return;
            }
            if (!this.consumeMiniAppLinkGesture(source))
                return;
            try {
                await openExternalTarget(target.href);
            }
            catch {
                logger.warn({
                    msg: '[EmbeddedBrowser] external link open failed',
                    sourceTabId: source.tabId,
                });
            }
            return;
        }
        // The Agent action that opened this page waits for it, so its result and
        // the renderer event already see the new target.
        const settleAgentPageOpen = openedByAgent && typeof source.sessionId === 'string'
            ? this.trackAgentPageOpen(source.sessionId)
            : undefined;
        let opened;
        // A detached source's own bounds are window-local (always >= 0); reveal
        // the new page into the panel at the position the source last held there.
        const panelBounds = () => source.detachedWindow ? source.lastForegroundBounds : source.bounds;
        const canReveal = () => !openedByAgent &&
            opened !== undefined &&
            this.tabs.get(opened.tabId) === opened &&
            this.tabs.get(source.tabId) === source &&
            // A detached source has no panel-visible bounds/hiddenAt of its own; the
            // panel slot's own visibility is tracked separately (bot P1 regression).
            (source.detachedWindow ? canRevealDetachedPanel() : isShownInPanel(source)) &&
            this.activeTabId === source.tabId &&
            (typeof source.sessionId !== 'string' ||
                this.sessions.get(source.sessionId)?.selectedTabId === source.tabId) &&
            this.latestShowLayoutCommandId === showLayoutCommandId;
        try {
            opened = await this.openTab({
                active: false,
                bounds: OFFSCREEN_BOUNDS,
                sessionId: source.sessionId,
                requestedUrl: url,
            });
            const target = opened;
            // A page the Agent's action opened is a temporary Agent page; one the user opened is theirs.
            if (openedByAgent)
                this.registerAgentTab(target, source.tabId);
            else if (typeof source.sessionId === 'string')
                this.agentControl.noteUserTouched(source.tabId);
            // Hold the new tab through the foreground handoff; finishing its load
            // must not make the hidden-tab sweeper reclaim it between awaits.
            target.operationCount += 1;
            target.controller.setBackgroundThrottlingAllowed(false);
            // A user-opened page takes the foreground before it loads, so a slow load
            // cannot switch tabs later while the user keeps working on the source.
            const reveal = async () => {
                if (!canReveal())
                    return false;
                await this.backgroundRenderHost.claimForeground(target.controller);
                const bounds = panelBounds();
                const revealed = canReveal() && bounds
                    ? await this.showTab(target, bounds, { shouldCommit: canReveal })
                    : false;
                // An uncommitted reveal must not keep the hidden page foreground-owned,
                // or its background load is rejected and the new tab is destroyed.
                if (!revealed && !isShownInPanel(target)) {
                    this.backgroundRenderHost.releaseForeground(target.controller);
                }
                return revealed;
            };
            const revealedBeforeLoad = await reveal();
            const result = await this.withTabOperation(target, 'page-open', () => target.controller.loadForPresentation({ url }));
            target.lastLoadError = presentationLoadError(target.lastLoadError, result, url);
            this.refreshTabState(target);
            if (openedByAgent && result.success !== false && typeof source.sessionId === 'string') {
                // The Agent's click opened it: the lease follows into the new tab.
                if (this.agentControl.controlledTabId(source.sessionId) === source.tabId) {
                    target.lastAgentOperationAt = nowMs();
                    this.scheduleAgentKeepaliveExpiry(target);
                    if (!this.agentControl.isEphemeral(source.sessionId))
                        this.adoptAgentOpenedTab(target);
                    this.agentControl.grantLease(source.sessionId, target.tabId);
                    this.agentTabOutcomes.set(source.sessionId, {
                        openedTabId: target.tabId,
                        previousTabId: source.tabId,
                    });
                }
            }
            // A native overlay may have blocked the early reveal; retry once it is gone.
            if (!revealedBeforeLoad)
                await reveal();
        }
        catch {
            if (opened && this.tabs.get(opened.tabId) === opened)
                this.destroyTab(opened, 'explicit');
            logger.warn({
                msg: '[EmbeddedBrowser] page-open failed',
                sourceTabId: source.tabId,
                sessionId: source.sessionId,
            });
        }
        finally {
            if (opened) {
                opened.operationCount = Math.max(0, opened.operationCount - 1);
                if (this.tabs.get(opened.tabId) === opened &&
                    !this.tabs.has(source.tabId) &&
                    !this.suspendedBrowserTab(source.tabId)) {
                    this.destroyTab(opened, 'explicit');
                }
                if (opened.operationCount === 0 &&
                    this.tabs.get(opened.tabId) === opened &&
                    !isWithinAgentKeepalive(opened)) {
                    opened.controller.setBackgroundThrottlingAllowed(true);
                    if (opened.hiddenAt != null)
                        void this.suspendTab(opened, 'page-open-background');
                }
            }
            settleAgentPageOpen?.();
        }
    }
    async openTab(args) {
        args.signal?.throwIfAborted();
        args.operationSignal?.throwIfAborted();
        const telemetryRequestedAt = nowMs();
        // Only a resumed tab carries the guest generation of its earlier page.
        const telemetryRestored = Boolean(args.navigationHistory || args.guestGeneration !== undefined);
        const parentWindow = this.resolveParentWindow();
        if (!parentWindow)
            throw new Error('Main window not found');
        const tabId = args.tabId ?? this.nextTabId++;
        if (this.tabs.has(tabId))
            throw new Error(`Embedded browser tab already exists: tabId=${tabId}`);
        this.nextTabId = Math.max(this.nextTabId, tabId + 1);
        const creation = { sessionId: args.sessionId ?? null, cancelled: false };
        this.creatingTabs.set(tabId, creation);
        const controller = this.controllerFactory();
        creation.controller = controller;
        const bounds = args.bounds ?? DEFAULT_BOUNDS;
        try {
            const created = await controller
                .create(parentWindow, bounds, {
                webviewAnchorKey: browserWebviewAnchorKey(tabId),
                ...(args.signal || args.operationSignal
                    ? {
                        signal: args.signal && args.operationSignal
                            ? AbortSignal.any([args.signal, args.operationSignal])
                            : (args.signal ?? args.operationSignal),
                    }
                    : {}),
                skipInitialLoad: Boolean(args.navigationHistory),
                devicePreviewMode: args.devicePreviewMode,
                devicePreviewState: args.devicePreviewState,
                surfaceKind: args.miniApp ? 'miniapp' : 'browser',
                ...(args.miniApp ? { miniAppSurfaceId: args.miniApp.surfaceId } : {}),
                onOpenTab: (url) => {
                    const source = this.tabs.get(tabId);
                    if (source?.controller === controller)
                        return this.openPageTab(source, url);
                },
            })
                .catch((error) => {
                controller.destroy();
                throw error;
            });
            if (!created.success) {
                controller.destroy();
                if (!creation.cancelled && !args.signal?.aborted && !args.operationSignal?.aborted)
                    onTelemetryTabCreateFailed({ surfaceKind: args.miniApp ? 'miniapp' : 'browser' }, { requestedAt: telemetryRequestedAt, restored: telemetryRestored });
                throw new Error(created.error ?? 'Failed to create embedded browser');
            }
            if (creation.cancelled || args.signal?.aborted || args.operationSignal?.aborted) {
                controller.destroy();
                args.operationSignal?.throwIfAborted();
                args.signal?.throwIfAborted();
                throw new Error('Embedded browser tab creation was cancelled');
            }
            // adoptSession may have moved this tab to another session while it was created.
            const normalizedSessionId = creation.sessionId;
            // A sub-Agent's pages are never saved: they end with it.
            const persistedTab = typeof normalizedSessionId === 'string' &&
                !args.miniApp &&
                !this.agentControl.isEphemeral(normalizedSessionId)
                ? this.registry.createTab(normalizedSessionId, {
                    ...(args.persistentTabId ? { persistentTabId: args.persistentTabId } : {}),
                    ...(args.requestedUrl ? { requestedUrl: args.requestedUrl } : {}),
                })
                : null;
            const tab = {
                guestGeneration: args.guestGeneration ?? 1,
                tabId,
                persistentTabId: persistedTab?.persistentTabId ?? null,
                controller,
                createdAt: nowMs(),
                lastUsedAt: nowMs(),
                hiddenAt: bounds.x === OFFSCREEN_BOUNDS.x && bounds.y === OFFSCREEN_BOUNDS.y ? nowMs() : null,
                operationCount: 0,
                presentationRevision: 0,
                sessionId: normalizedSessionId,
                bounds,
                ...(bounds.x >= 0 && bounds.y >= 0 ? { lastForegroundBounds: bounds } : {}),
                title: '',
                url: 'about:blank',
                ...(args.requestedUrl ? { requestedUrl: args.requestedUrl } : {}),
                commentModeEnabled: false,
                commentSelectionMode: 'dom_node',
                commentTheme: 'system',
                commentEvents: [],
                navigationGeneration: 0,
                devicePreviewTaskTail: Promise.resolve(),
                commentTaskTail: Promise.resolve(),
                inFlightCommentMessages: new Map(),
                processedCommentMessageIds: new Set(),
                disposers: [],
                lastLoadError: null,
                ...(args.pageResume ? { pendingPageResume: args.pageResume } : {}),
                ...(args.miniApp ? { miniApp: args.miniApp } : {}),
            };
            controller.configureAgentCursor?.({
                isEnabled: () => this.isAgentCursorEnabled(),
                identity: () => typeof tab.sessionId === 'string' ? { sessionId: tab.sessionId, tabId: tab.tabId } : null,
                isVisible: () => this.isAgentCursorVisible(tab),
                diagnose: (reason) => browserInputDiagnosticLogger.info({
                    msg: '[EmbeddedBrowserAgentCursor] degraded',
                    reason,
                    tabId: tab.tabId,
                    sessionId: tab.sessionId,
                    pageHost: urlHost(tab.url),
                }),
            });
            this.bindMiniAppPageReload(tab);
            this.tabs.set(tabId, tab);
            // A restored page the Agent opened is still its temporary page.
            if (typeof normalizedSessionId === 'string' &&
                persistedTab?.owner === 'agent' &&
                !this.agentControl.tab(tabId)) {
                this.agentControl.registerTab(normalizedSessionId, tabId, 'agent');
            }
            // Register before the first navigation so the initial page load is authenticated.
            if (args.miniApp)
                this.syncMiniAppLoopbackAuth(tab);
            // MiniApps join the Session after their first load succeeds. Keep the
            // internal record above so stop and teardown can still find them.
            if (!args.miniApp) {
                this.attachTabToSession(tab);
                if (args.active !== false)
                    this.markTabSelected(tab);
                else if (args.selectInSession === true)
                    this.markTabSessionSelected(tab);
            }
            this.bindWebContentsEvents(tab);
            this.bindWebContentsResourceAudit(tab);
            this.logTabLifecycle('created', tab);
            this.ensureHiddenSweepTimer();
            this.browserResourceDiagnostics.onTabCreated();
            onTelemetryTabCreated(tab, {
                requestedAt: telemetryRequestedAt,
                restored: telemetryRestored,
            });
            // Reopening a page the tab already showed is not a new history visit.
            const restoringPage = Boolean(args.navigationHistory) || args.restoredPage === true;
            const reopenedUrl = args.navigationHistory?.entries[args.navigationHistory.activeIndex]?.url ?? args.url;
            if (restoringPage && reopenedUrl)
                this.historyRecorder.noteRestoredPage(tab, reopenedUrl);
            const historyRestored = args.navigationHistory
                ? await this.restoreNavigationSnapshot(tab, args.navigationHistory, args.navigationHistoryClearEpoch)
                : false;
            if (args.url && !historyRestored) {
                const url = normalizeUrl(args.url);
                if (restoringPage)
                    this.historyRecorder.noteRestoredPage(tab, url);
                try {
                    if (args.miniApp && args.initialMiniAppWindow) {
                        const signal = args.operationSignal ?? args.signal ?? new AbortController().signal;
                        await openDetachedWindow(this.detachedWindowHost, tab, signal, undefined, true, args.initialMiniAppWindow.reveal);
                    }
                    const result = await this.withTabOperation(tab, 'open-navigate', (operationSignal) => args.loadMode === 'presentation'
                        ? tab.controller.loadForPresentation({ url })
                        : tab.controller.navigate({ url }, miniAppNavigationOptions(args.miniApp ? args.signal : undefined, operationSignal)), args.operationSignal ? { signal: args.operationSignal } : {});
                    if (args.miniApp)
                        assertMiniAppNavigationSucceeded(result);
                    if (args.loadMode === 'presentation') {
                        tab.lastLoadError = presentationLoadError(tab.lastLoadError, result, url);
                    }
                    this.refreshTabState(tab);
                }
                catch (error) {
                    if (args.miniApp && this.tabs.has(tab.tabId)) {
                        this.destroyTab(tab, 'explicit', this.failedMiniAppPageDestroyOptions(tab));
                    }
                    throw error;
                }
            }
            if (creation.cancelled)
                throw new Error('Embedded browser tab creation was cancelled');
            return tab;
        }
        finally {
            if (this.creatingTabs.get(tabId) === creation)
                this.creatingTabs.delete(tabId);
        }
    }
    /** The tab's page, cold-resuming a suspended Browser tab; refuses a sleeping Mini App tab. */
    async resumeSuspendedTab(tabId, requestedSessionId) {
        const pageless = this.pagelessTabs.get(tabId);
        // A Mini App reopen in progress keeps its record until the new page commits: still asleep.
        const live = pageless?.kind === 'miniapp' ? undefined : this.tabs.get(tabId);
        if (live)
            return live;
        if (!pageless)
            return null;
        if (typeof requestedSessionId === 'string' && pageless.sessionId !== requestedSessionId) {
            throw new Error(`Embedded browser tab ${tabId} does not belong to session ${requestedSessionId}`);
        }
        if (pageless.kind === 'miniapp')
            throw miniAppTabAsleepError();
        const existingResume = this.resumingTabs.get(tabId);
        if (existingResume)
            return existingResume;
        const resume = this.rehydrateSuspendedTab(pageless);
        this.resumingTabs.set(tabId, resume);
        try {
            return await resume;
        }
        finally {
            if (this.resumingTabs.get(tabId) === resume)
                this.resumingTabs.delete(tabId);
        }
    }
    async rehydrateSuspendedTab(suspended) {
        const persisted = this.registry
            .getSession(suspended.sessionId)
            ?.tabs.find((tab) => tab.persistentTabId === suspended.persistentTabId);
        const resumeKey = this.coldResumeKey(suspended);
        const clearEpoch = this.navigationHistoryClearEpoch;
        const coldResume = this.coldResumeSnapshots.get(resumeKey);
        const navigationHistory = coldResume?.navigationHistory ??
            (persisted?.navigationHistory
                ? {
                    activeIndex: persisted.navigationHistory.activeIndex,
                    entries: persisted.navigationHistory.entries.map((entry) => ({ ...entry })),
                }
                : undefined);
        const fallbackUrl = persisted?.url ?? suspended.url;
        const tab = await this.openTab({
            tabId: suspended.tabId,
            guestGeneration: (suspended.guestGeneration ?? 1) + 1,
            active: false,
            bounds: OFFSCREEN_BOUNDS,
            sessionId: suspended.sessionId,
            persistentTabId: suspended.persistentTabId,
            devicePreviewMode: suspended.devicePreviewMode,
            devicePreviewState: suspended.devicePreviewState,
            ...(suspended.requestedUrl || persisted?.requestedUrl
                ? { requestedUrl: suspended.requestedUrl ?? persisted?.requestedUrl }
                : {}),
            ...(navigationHistory
                ? { navigationHistory, navigationHistoryClearEpoch: clearEpoch }
                : fallbackUrl && fallbackUrl !== 'about:blank'
                    ? { url: fallbackUrl, loadMode: 'presentation' }
                    : {}),
            ...(coldResume?.pageResume ? { pageResume: coldResume.pageResume } : {}),
        });
        if (this.pagelessTabs.get(suspended.tabId) !== suspended) {
            this.destroyTab(tab, 'explicit');
            throw new Error(`Embedded browser tab was closed while resuming: tabId=${suspended.tabId}`);
        }
        this.pagelessTabs.delete(suspended.tabId);
        this.coldResumeSnapshots.delete(resumeKey);
        onTelemetryTabResumed(tab);
        return tab;
    }
    coldResumeKey(tab) {
        return `${tab.sessionId ?? ''}\u0000${tab.persistentTabId ?? ''}`;
    }
    deleteColdResumeSnapshot(tab) {
        if (typeof tab.sessionId !== 'string' || typeof tab.persistentTabId !== 'string')
            return;
        this.coldResumeSnapshots.delete(this.coldResumeKey(tab));
    }
    captureNavigationSnapshot(tab, includePageState = true) {
        if (typeof tab.sessionId !== 'string' || typeof tab.persistentTabId !== 'string')
            return null;
        const wc = this.getWebContents(tab);
        if (!wc || wc.isDestroyed())
            return null;
        try {
            const entries = wc.navigationHistory.getAllEntries();
            if (entries.length === 0)
                return null;
            const sourceActiveIndex = Math.max(0, Math.min(entries.length - 1, wc.navigationHistory.getActiveIndex()));
            const start = Math.min(Math.max(0, sourceActiveIndex - Math.floor(MAX_PERSISTED_BROWSER_HISTORY_ENTRIES / 2)), Math.max(0, entries.length - MAX_PERSISTED_BROWSER_HISTORY_ENTRIES));
            const boundedEntries = entries.slice(start, start + MAX_PERSISTED_BROWSER_HISTORY_ENTRIES);
            const activeIndex = sourceActiveIndex - start;
            this.registry.updateNavigationHistory(tab.sessionId, tab.persistentTabId, {
                activeIndex,
                entries: boundedEntries.map((entry) => ({ url: entry.url, title: entry.title })),
            });
            if (!includePageState)
                return null;
            let remainingPageStateBytes = MAX_IN_MEMORY_HISTORY_PAGE_STATE_BYTES;
            return {
                activeIndex,
                entries: boundedEntries.map((entry) => {
                    const pageStateBytes = typeof entry.pageState === 'string' ? Buffer.byteLength(entry.pageState, 'utf8') : 0;
                    if (pageStateBytes === 0 || pageStateBytes <= remainingPageStateBytes) {
                        remainingPageStateBytes -= pageStateBytes;
                        return { ...entry };
                    }
                    return { url: entry.url, title: entry.title };
                }),
            };
        }
        catch {
            return null;
        }
    }
    async restoreNavigationSnapshot(tab, snapshot, clearEpoch) {
        const wc = this.getWebContents(tab);
        if (!wc || wc.isDestroyed() || snapshot.entries.length === 0)
            return false;
        try {
            await this.withTabOperation(tab, 'restore-navigation-history', async () => {
                // An all-time clear while the page was being created drops back/forward entries here too.
                const current = clearEpoch !== undefined && this.navigationHistoryClearEpoch !== clearEpoch
                    ? trimNavigationSnapshotToActiveEntry(snapshot)
                    : snapshot;
                if (!current || current.entries.length === 0)
                    return;
                const epochBeforeRestore = this.navigationHistoryClearEpoch;
                await wc.navigationHistory.restore({
                    entries: current.entries.map((entry) => ({ ...entry })),
                    index: current.activeIndex,
                });
                if (this.navigationHistoryClearEpoch !== epochBeforeRestore &&
                    !wc.isDestroyed() &&
                    current.entries.length > 1) {
                    wc.navigationHistory.clear();
                }
            });
            await tab.controller.completeDeferredInitialization();
            this.refreshTabState(tab);
            return true;
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] navigation history restore failed: ${safeError(error)}`);
            try {
                if (!wc.isDestroyed() && !wc.getURL())
                    await wc.loadURL('about:blank');
                await tab.controller.completeDeferredInitialization();
            }
            catch (initializationError) {
                logger.warn(`[EmbeddedBrowser] history fallback initialization failed: ${safeError(initializationError)}`);
            }
            return false;
        }
    }
    /**
     * Remember the renderer window that drives the FilePanel browser UI so
     * tabs attach to it regardless of the active window type (main/archon).
     */
    setHostWindow(window, hostWebContentsId, hostZoomFactor) {
        const nextWindow = window && !window.isDestroyed() ? window : null;
        const nextZoomFactor = typeof hostZoomFactor === 'number' &&
            Number.isFinite(hostZoomFactor) &&
            hostZoomFactor > 0.25 &&
            hostZoomFactor < 4
            ? hostZoomFactor
            : 1;
        if (this.hostWindow === nextWindow) {
            if (hostWebContentsId !== undefined)
                this.hostWebContentsId = hostWebContentsId;
            this.hostZoomFactor = nextZoomFactor;
            return;
        }
        this.clearHostWindowListeners();
        this.hostWindow = nextWindow;
        this.hostWebContentsId = hostWebContentsId ?? null;
        this.hostZoomFactor = nextZoomFactor;
        if (!nextWindow)
            return;
        for (const tab of this.tabs.values()) {
            if (!isShownInPanel(tab))
                continue;
            if (!tab.controller.getWebContents()) {
                tab.bounds = OFFSCREEN_BOUNDS;
                this.markTabHidden(tab);
                continue;
            }
            tab.controller.addToParent(nextWindow);
        }
        // A webview lives in the Host document. When that document goes away (navigation, crash) the
        // webview goes with it, so only the bookkeeping is updated. A window `close` fires while the
        // document is alive and keeps it alive when the window only hides to the tray, so webviews are
        // parked offscreen as well; otherwise they stay painted and swallow clicks on later pages.
        const disposeForHostTeardown = (hostDocumentSurvives = false) => {
            this.clearHostWindowListeners();
            for (const tab of this.tabs.values()) {
                if (!isShownInPanel(tab))
                    continue;
                if (hostDocumentSurvives)
                    tab.controller.setBounds(OFFSCREEN_BOUNDS);
                tab.bounds = OFFSCREEN_BOUNDS;
                this.markTabHidden(tab);
            }
            if (this.hostWindow === nextWindow) {
                this.hostWindow = null;
                this.hostWebContentsId = null;
                this.hostZoomFactor = 1;
            }
        };
        const onDidStartNavigation = (...args) => {
            if (isMainDocumentNavigation(args))
                disposeForHostTeardown();
        };
        const onWillNavigate = () => disposeForHostTeardown();
        const onRenderProcessGone = () => disposeForHostTeardown();
        const onClose = () => disposeForHostTeardown(true);
        this.addHostWindowListener(nextWindow.webContents, 'did-start-navigation', onDidStartNavigation);
        this.addHostWindowListener(nextWindow.webContents, 'will-navigate', onWillNavigate);
        this.addHostWindowListener(nextWindow.webContents, 'render-process-gone', onRenderProcessGone);
        this.addHostWindowListener(nextWindow, 'close', onClose);
    }
    /** Observe committed Host document endings independently of early native-view detachment. */
    observeHostDocumentEnd(host, onEnd) {
        const dispose = () => {
            host.removeListener('did-navigate', end);
            host.removeListener('destroyed', end);
            host.removeListener('render-process-gone', end);
        };
        const end = () => {
            dispose();
            onEnd();
        };
        host.on('did-navigate', end);
        host.on('destroyed', end);
        host.on('render-process-gone', end);
        return dispose;
    }
    /** Observing document endings must not block a window move the user has confirmed. */
    observeMiniAppPageEnd(page, onEnd) {
        let disposed = false;
        const onNavigation = (...args) => {
            if (isMainDocumentNavigation(args))
                end();
        };
        const dispose = () => {
            if (disposed)
                return;
            disposed = true;
            page.removeListener('did-start-navigation', onNavigation);
            page.removeListener('destroyed', end);
            page.removeListener('render-process-gone', end);
        };
        const end = () => {
            dispose();
            onEnd();
        };
        page.on('did-start-navigation', onNavigation);
        page.on('destroyed', end);
        page.on('render-process-gone', end);
        return dispose;
    }
    /** Host subscriptions end with either their document or their serving Runtime run. */
    observeMiniAppHostEnd(page, onEnd) {
        const listeners = this.miniAppHostEndListeners.get(page) ?? new Set();
        this.miniAppHostEndListeners.set(page, listeners);
        let disposed = false;
        let stopDocument = () => { };
        const dispose = () => {
            if (disposed)
                return;
            disposed = true;
            stopDocument();
            listeners.delete(end);
            if (listeners.size === 0)
                this.miniAppHostEndListeners.delete(page);
        };
        const end = () => {
            if (disposed)
                return;
            dispose();
            onEnd();
        };
        listeners.add(end);
        stopDocument = this.observeMiniAppPageEnd(page, end);
        return dispose;
    }
    addHostWindowListener(source, event, listener) {
        source.on(event, listener);
        this.hostWindowDisposers.push(() => {
            try {
                source.removeListener(event, listener);
            }
            catch {
                // Ignore listener cleanup races while the host window is navigating away.
            }
        });
    }
    clearHostWindowListeners() {
        for (const dispose of this.hostWindowDisposers.splice(0)) {
            dispose();
        }
    }
    resolveParentWindow() {
        if (this.hostWindow && !this.hostWindow.isDestroyed())
            return this.hostWindow;
        return windowManager.getWindowByType('archon') || getMainWindow();
    }
    /** The renderer that hosts the File Panel (and the shared search bar). */
    getHostRenderer() {
        const host = this.getHostWindow();
        if (!host || host.isDestroyed())
            return null;
        const renderer = this.hostWebContentsId == null || this.hostWebContentsId === host.webContents.id
            ? host.webContents
            : electronWebContents.fromId(this.hostWebContentsId);
        return renderer && !renderer.isDestroyed() ? renderer : null;
    }
    bindFindInPageEvents(tab, wc) {
        const identity = () => ({ sessionId: tab.sessionId ?? null, tabId: tab.tabId });
        const send = (result) => this.getHostRenderer()?.send(IPC_CHANNELS.EMBEDDED_BROWSER_FIND_RESULT, result);
        const reporter = createEmbeddedBrowserFindReporter({
            current: () => tab.findInPage,
            emit: send,
        });
        tab.disposers.push(reporter.cancel);
        this.addTabListener(tab, wc, 'found-in-page', (_event, raw) => {
            const result = toEmbeddedBrowserFindResult(identity(), tab.findInPage, raw);
            if (result)
                reporter.report(result);
        });
        // A committed document replaces the searched one; search the new page once
        // it has loaded (or failed into an error page) with the same text.
        this.addTabListener(tab, wc, 'did-navigate', () => {
            if (!tab.findInPage)
                return;
            reporter.cancel();
            send(pendingEmbeddedBrowserFindResult(identity(), tab.findInPage));
        });
        const rerun = () => {
            const find = tab.findInPage;
            if (!find || wc.isDestroyed())
                return;
            tab.findInPage = runFindInPage(wc, { text: find.text, forward: true, findNext: false });
        };
        this.addTabListener(tab, wc, 'did-finish-load', rerun);
        this.addTabListener(tab, wc, 'did-fail-load', (...args) => {
            // Electron: (event, errorCode, errorDescription, validatedURL, isMainFrame)
            if (args[4] !== false)
                rerun();
        });
        // Page key events never reach the host document. Cmd/Ctrl+F inside a page
        // or Mini App opens the shared search bar on it instead of doing nothing.
        // A page in its own window has no shared bar and keeps the shortcut.
        this.addTabListener(tab, wc, 'before-input-event', (event, input) => {
            if (tab.detachedWindow)
                return;
            if (!isEmbeddedBrowserFindShortcut(input, this.getShortcutOverrides()))
                return;
            const renderer = this.getHostRenderer();
            if (!renderer)
                return;
            event.preventDefault();
            renderer.focus();
            renderer.send(IPC_CHANNELS.EMBEDDED_BROWSER_FIND_REQUESTED, identity());
        });
    }
    /**
     * Cmd/Ctrl+R inside a page reloads that page instead of the whole app
     * window. The page claims the key in its own `before-input-event`, which
     * also cancels the app menu accelerator, so one keypress never reaches both
     * paths. A page in its own window keeps the app menu behavior.
     */
    bindPageReloadEvents(tab, wc) {
        // Mini App pages wire `onRequestPageReload` in `bindMiniAppPageReload` so
        // both plain and Shift reloads re-read the loopback credential once.
        if (tab.miniApp)
            return;
        // Claim BrowserController's fallback reload slot so one keypress never
        // runs both BrowserController's raw reload and the manager's tab operation.
        tab.controller.setOnRequestPageReload?.(() => undefined);
        this.addTabListener(tab, wc, 'before-input-event', (event, input) => {
            if (tab.detachedWindow)
                return;
            const overrides = this.getShortcutOverrides();
            if (!claimsEmbeddedBrowserReloadShortcut(input, process.platform, overrides)) {
                return;
            }
            event.preventDefault();
            if (!isEmbeddedBrowserReloadShortcut(input, process.platform, overrides))
                return;
            // Keys typed into the Agent-controlled page are blocked, shortcuts included.
            if (this.blockPageShortcutOnControlledTab(tab))
                return;
            tab.lastLoadError = null;
            runEmbeddedBrowserPageReload(input, wc, () => {
                void this.withTabOperation(tab, 'reload', () => tab.controller.reload(), {
                    userNavigation: true,
                }).catch(() => undefined);
            });
        });
    }
    /**
     * While the Agent controls this page the user cannot type or click in it
     * (the panel offers "take over"); elsewhere their input marks the page as used.
     */
    bindAgentControlInputGuard(tab, wc) {
        // A rebuilt page and every newly loaded document or frame needs the scroll guard again.
        this.syncUserScrollGuard(tab);
        for (const event of ['dom-ready', 'did-frame-finish-load']) {
            this.addTabListener(tab, wc, event, () => {
                if (this.getWebContents(tab) === wc)
                    this.syncUserScrollGuard(tab, { reinstall: true });
            });
        }
        this.addTabListener(tab, wc, 'before-input-event', (event, input) => {
            const key = input;
            this.handleUserPageInput(tab, wc, event, key.type === 'keyDown' || key.type === 'rawKeyDown', !key.isAutoRepeat &&
                (key.type === 'keyDown' || key.type === 'rawKeyDown') &&
                (key.key === 'Enter' || key.key === ' '));
        });
        this.addTabListener(tab, wc, 'before-mouse-event', (event, input) => {
            const mouse = input;
            // Hover moves stay harmless; presses and releases are the user acting. Wheel
            // scrolling never arrives here; agent-scroll-guard blocks it in the page.
            if (mouse.type === 'mouseMove' ||
                mouse.type === 'mouseEnter' ||
                mouse.type === 'mouseLeave') {
                return;
            }
            this.handleUserPageInput(tab, wc, event, mouse.type === 'mouseDown' || mouse.type === 'mouseWheel', mouse.type === 'mouseUp' && (mouse.button === 'left' || mouse.button === 'middle'));
        });
    }
    bindWebContentsEvents(tab) {
        const wc = this.getWebContents(tab);
        if (!wc)
            return;
        this.downloads.watch(wc.session);
        this.bindAgentControlInputGuard(tab, wc);
        this.bindFindInPageEvents(tab, wc);
        this.bindPageReloadEvents(tab, wc);
        this.addTabListener(tab, wc, 'page-title-updated', (...args) => {
            this.refreshTabState(tab);
            if (typeof args[1] === 'string')
                this.historyRecorder.onTitleUpdated(tab, args[1]);
        });
        this.addTabListener(tab, wc, 'page-favicon-updated', (_event, favicons) => {
            const faviconUrl = Array.isArray(favicons)
                ? (favicons.map(safeEmbeddedBrowserFaviconUrl).find(Boolean) ?? null)
                : null;
            if (faviconUrl) {
                tab.faviconUrl = faviconUrl;
                this.historyRecorder.onFaviconUpdated(tab, faviconUrl);
            }
        });
        if (!tab.miniApp) {
            this.addTabListener(tab, wc, 'will-navigate', (...args) => {
                if (isMainDocumentNavigation(args))
                    this.clearRequestedUrl(tab);
            });
        }
        this.addTabListener(tab, wc, 'did-navigate', (...args) => {
            tab.controller.handleAgentSurfaceNavigationCommitted?.();
            this.refreshTabState(tab);
            if (typeof args[1] === 'string')
                this.historyRecorder.onMainDocumentCommitted(tab, args[1]);
            const state = this.navigationDiagnostics.get(tab.tabId);
            const rawUrl = typeof args[1] === 'string' ? args[1] : tab.url;
            const status = typeof args[2] === 'number' ? args[2] : undefined;
            if (state && state.generation === tab.navigationGeneration) {
                state.url = sanitizeBrowserNavigationUrl(rawUrl);
                if (status !== undefined)
                    state.status = status;
            }
        });
        this.addTabListener(tab, wc, 'did-navigate-in-page', (...args) => {
            this.refreshTabState(tab);
            // args: event, url, isMainFrame, frameProcessId, frameRoutingId
            if (typeof args[1] === 'string' && args[2] !== false) {
                this.historyRecorder.onSameDocumentNavigation(tab, args[1], {
                    title: tab.title,
                    faviconUrl: tab.faviconUrl ?? null,
                });
            }
        });
        this.addTabListener(tab, wc, 'did-start-navigation', (...args) => {
            if (!isMainDocumentNavigation(args))
                return;
            if (tab.miniApp)
                this.miniAppDevicePermissions.forgetPage(wc.id);
            tab.controller.handleAgentSurfaceNavigationStarted?.();
            void tab.controller.resetAgentCursor?.();
            tab.navigationGeneration = (tab.navigationGeneration ?? 0) + 1;
            const details = asRecord(args[1]);
            const rawUrl = typeof args[1] === 'string' ? args[1] : asString(details.url, tab.url || 'about:blank');
            const diagnosticState = {
                generation: tab.navigationGeneration,
                startedAt: nowMs(),
                url: sanitizeBrowserNavigationUrl(rawUrl),
                userAgent: typeof wc.getUserAgent === 'function' ? wc.getUserAgent().slice(0, 512) : null,
            };
            this.navigationDiagnostics.set(tab.tabId, diagnosticState);
            tab.commentTaskTail = Promise.resolve();
            tab.clearedCommentRevisions?.clear();
            tab.commentClearEpoch = 0;
            tab.processedCommentMessageIds?.clear();
            tab.agentSnapshots?.clear();
            tab.agentSnapshots = undefined;
            // Reloads and same-site navigation may not emit a new favicon event.
            // Keep the current site icon until a replacement arrives.
            try {
                const next = new URL(rawUrl);
                const previous = new URL(tab.url);
                if (next.href !== previous.href &&
                    (next.origin === 'null' || next.origin !== previous.origin)) {
                    delete tab.faviconUrl;
                }
            }
            catch {
                delete tab.faviconUrl;
            }
        });
        this.addTabListener(tab, wc, 'did-finish-load', () => {
            // did-finish-load is Electron's successful main-document completion signal.
            // Clear a failure retained from an earlier navigation only here; clearing on
            // did-start-loading would hide the failure while Chromium renders its
            // internal error page. The error page itself also ends with did-finish-load in
            // the same navigation, so a failure recorded for this generation stays.
            if (tab.loadFailedGeneration !== (tab.navigationGeneration ?? 0))
                tab.lastLoadError = null;
            this.refreshTabState(tab);
            onTelemetryTabLoaded(tab);
            const diagnosticState = this.navigationDiagnostics.get(tab.tabId);
            if (diagnosticState && diagnosticState.generation === tab.navigationGeneration) {
                const completeNavigation = (challenge) => {
                    const current = this.navigationDiagnostics.get(tab.tabId);
                    if (!current || current.generation !== diagnosticState.generation)
                        return;
                    this.navigationDiagnostics.delete(tab.tabId);
                    const payload = {
                        msg: '[EmbeddedBrowserNavigation] navigation-complete',
                        tabId: tab.tabId,
                        sessionId: tab.sessionId,
                        navigationGeneration: diagnosticState.generation,
                        url: diagnosticState.url,
                        status: diagnosticState.status ?? null,
                        durationMs: Math.max(0, nowMs() - diagnosticState.startedAt),
                        userAgent: diagnosticState.userAgent,
                        outcome: challenge.detected ? 'security-challenge' : 'success',
                        ...(challenge.detected
                            ? {
                                signal: challenge.signal ?? null,
                                requestId: challenge.requestId ?? null,
                            }
                            : {}),
                    };
                    if (challenge.detected) {
                        browserNavigationDiagnosticLogger.warn(payload);
                    }
                    else {
                        browserNavigationDiagnosticLogger.info(payload);
                    }
                };
                void readBrowserSecurityChallengeSummary(wc, tab.title)
                    .then(completeNavigation)
                    .catch(() => completeNavigation({ detected: false }));
            }
            const pageResume = tab.pendingPageResume;
            if (pageResume) {
                delete tab.pendingPageResume;
                void restorePageResume(tab.controller, pageResume).catch((error) => {
                    logger.warn(`[EmbeddedBrowser] page resume failed: ${safeError(error)}`);
                });
            }
            if (!tab.miniApp &&
                (this.isAgentCursorEnabled() ||
                    (tab.agentExecutionGlowLeases ?? 0) > 0 ||
                    tab.agentProgramGlow === true)) {
                void tab.controller.installAgentCursorBridge?.();
            }
            if (tab.hiddenAt == null && tab.bounds.x >= 0 && tab.bounds.y >= 0) {
                try {
                    wc.invalidate();
                }
                catch {
                    // The view may be torn down between did-finish-load and repaint.
                }
            }
            if (tab.commentModeEnabled || ENABLE_BROWSER_INPUT_DIAGNOSTICS) {
                browserInputDiagnosticLogger.info({
                    msg: '[EmbeddedBrowserInput] page-load',
                    tabId: tab.tabId,
                    sessionId: tab.sessionId,
                    pageHost: urlHost(tab.url),
                    commentModeEnabled: tab.commentModeEnabled,
                    diagnosticsEnabled: ENABLE_BROWSER_INPUT_DIAGNOSTICS,
                });
                void this.installCommentBridge(tab)
                    .then(() => {
                    if (tab.controller.getWebContents() !== wc)
                        return;
                    if (!tab.commentModeEnabled)
                        return;
                    return this.postCommentBridgeMessage(tab, {
                        type: 'set-enabled',
                        enabled: true,
                        selectionMode: tab.commentSelectionMode ?? 'dom_node',
                        modeId: tab.commentModeId,
                        theme: tab.commentTheme ?? 'system',
                        ...(tab.commentThemePalette ? { palette: tab.commentThemePalette } : {}),
                        ...(tab.commentPlaceholder ? { placeholder: tab.commentPlaceholder } : {}),
                        ...(tab.commentStrings ? { strings: tab.commentStrings } : {}),
                        ...(tab.commentLocale ? { locale: tab.commentLocale } : {}),
                        ...(tab.commentPageKind ? { pageKind: tab.commentPageKind } : {}),
                        ...(tab.commentQuota ? { quota: tab.commentQuota } : {}),
                    });
                })
                    .catch((error) => {
                    logger.warn(`[EmbeddedBrowser] comment bridge reapply failed: ${safeError(error)}`);
                });
            }
        });
        this.addTabListener(tab, wc, 'devtools-opened', () => {
            void tab.controller.hideAgentCursor?.();
        });
        // NOTE: lastLoadError is cleared by explicit navigation actions or a later
        // successful did-finish-load, not by did-start-loading. After a failure,
        // Chromium loads its internal chrome-error page and fires did-start-loading;
        // clearing there would wipe the error before the UI ever saw it.
        this.addTabListener(tab, wc, 'did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            // ERR_ABORTED (-3) covers cancelled/replaced loads; only main-frame
            // failures should surface as the UI error page.
            if (isMainFrame && errorCode !== -3 && errorCode !== 0) {
                tab.loadFailedGeneration = tab.navigationGeneration ?? 0;
                tab.lastLoadError = {
                    code: errorCode,
                    description: String(errorDescription ?? ''),
                    url: String(validatedURL ?? ''),
                    ts: nowMs(),
                };
                onTelemetryLoadFailed(tab, errorCode, String(validatedURL ?? ''));
                const diagnosticState = this.navigationDiagnostics.get(tab.tabId);
                if (diagnosticState?.generation === tab.navigationGeneration) {
                    this.navigationDiagnostics.delete(tab.tabId);
                }
                browserNavigationDiagnosticLogger.warn({
                    msg: '[EmbeddedBrowserNavigation] navigation-complete',
                    tabId: tab.tabId,
                    sessionId: tab.sessionId,
                    navigationGeneration: tab.navigationGeneration,
                    url: sanitizeBrowserNavigationUrl(String(validatedURL ?? diagnosticState?.url ?? '')),
                    status: diagnosticState?.status ?? null,
                    userAgent: diagnosticState?.userAgent ??
                        (typeof wc.getUserAgent === 'function' ? wc.getUserAgent().slice(0, 512) : null),
                    outcome: 'load-failed',
                    errorCode,
                    errorDescription: String(errorDescription ?? '').slice(0, 256),
                    durationMs: diagnosticState ? Math.max(0, nowMs() - diagnosticState.startedAt) : null,
                });
            }
        });
    }
    getWebContents(tab) {
        return tab.controller.getWebContents();
    }
    abortTabOperations(tab, reason) {
        const aborts = this.tabOperationAborts.get(tab.tabId);
        if (!aborts || aborts.size === 0)
            return;
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserLifecycle] operations-aborted',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            reason,
            count: aborts.size,
        });
        for (const abort of aborts)
            abort.abort(reason);
    }
    async waitForTabOperationsToSettle(tab, timeoutMs) {
        const deadline = nowMs() + timeoutMs;
        while (tab.operationCount > 0) {
            if (nowMs() >= deadline || this.tabs.get(tab.tabId) !== tab)
                return false;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return this.tabs.get(tab.tabId) === tab;
    }
    /**
     * The main window's webview host finished (re)loading. Inline webview pages
     * do not survive a host document reload, so rebuild every tab that lost its
     * page instead of waiting for the panel to ask, and tell the renderer which
     * tabs came back so a panel that already showed an error can refresh.
     */
    async recoverInlineWebviews(host) {
        const parent = this.resolveParentWindow();
        const isMainHost = Boolean(parent && !parent.isDestroyed() && parent.webContents === host);
        const candidates = isMainHost
            ? Array.from(this.tabs.values()).filter((tab) => !tab.detachedWindow && !tab.controller.getWebContents())
            : [];
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserLifecycle] webview-host-ready',
            hostWebContentsId: host.id,
            isMainHost,
            lostTabIds: candidates.map((tab) => tab.tabId),
        });
        for (const tab of candidates) {
            // ensureWebviewPage announces a successful rebuild to the renderer.
            await this.ensureWebviewPage(tab, 'host_reset').catch((error) => {
                browserInputDiagnosticLogger.warn({
                    msg: '[EmbeddedBrowserLifecycle] host-ready-recovery-failed',
                    tabId: tab.tabId,
                    sessionId: tab.sessionId,
                    error: safeError(error),
                });
            });
        }
    }
    /** Tell the panel an inline tab has a live page again, so a failed create can retry. */
    notifyTabRecovered(tab) {
        const renderer = this.getHostRenderer();
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserLifecycle] tab-recovery-notified',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            delivered: Boolean(renderer),
        });
        renderer?.send(IPC_CHANNELS.EMBEDDED_BROWSER_TAB_RECOVERED, {
            sessionId: tab.sessionId ?? null,
            tabId: tab.tabId,
            recovered: true,
        });
    }
    async recoverDetachedWebviews(host) {
        for (const tab of this.tabs.values()) {
            const window = tab.detachedWindow;
            if (!window ||
                window.isDestroyed() ||
                !('webContents' in window) ||
                window.webContents !== host ||
                tab.controller.getWebContents())
                continue;
            try {
                await this.ensureWebviewPage(tab);
            }
            catch {
                tab.lastLoadError = {
                    code: -2,
                    description: 'Mini App page could not be restored',
                    url: '',
                    ts: nowMs(),
                };
            }
        }
    }
    async ensureWebviewPage(tab, trigger) {
        if (tab.controller.getWebContents())
            return;
        if (tab.windowTransferPhase) {
            throw Object.assign(new Error('Mini App window is changing'), { code: 'busy' });
        }
        const pending = this.recoveringWebviewTabs.get(tab.tabId);
        if (pending)
            return pending;
        if (tab.operationCount > 0) {
            // Operations on the lost page were aborted when it was destroyed; give
            // them a short window to unwind before replacing the controller.
            this.abortTabOperations(tab, 'recovery-requested');
            const settled = await this.waitForTabOperationsToSettle(tab, WEBVIEW_RECOVERY_OPERATION_SETTLE_MS);
            browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserLifecycle] recovery-waited-for-operations',
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                settled,
                operationCount: tab.operationCount,
            });
            if (!settled)
                throw new Error('BROWSER_WEBVIEW_RECOVERY_BUSY');
            if (tab.controller.getWebContents())
                return;
            const concurrent = this.recoveringWebviewTabs.get(tab.tabId);
            if (concurrent)
                return concurrent;
        }
        const host = tab.detachedWindow ?? this.resolveParentWindow();
        if (!host || !('webContents' in host))
            throw new Error('BROWSER_WEBVIEW_HOST_UNAVAILABLE');
        const recovery = this.rebuildWebviewTab(tab, host, tab.bounds, undefined, trigger ??
            (tab.lastLoadError?.description === 'Browser page needs recovery' ? 'crash' : 'on_demand'));
        this.recoveringWebviewTabs.set(tab.tabId, recovery);
        try {
            await recovery;
            if (!tab.detachedWindow && this.tabs.get(tab.tabId) === tab)
                this.notifyTabRecovered(tab);
        }
        finally {
            if (this.recoveringWebviewTabs.get(tab.tabId) === recovery)
                this.recoveringWebviewTabs.delete(tab.tabId);
        }
    }
    async rebuildWebviewTab(tab, host, bounds, signal, trigger = 'on_demand') {
        if (tab.transferringPage) {
            onTelemetryGuestRebuild(tab, trigger, 'busy', 0);
            throw Object.assign(new Error('Mini App page is moving'), { code: 'busy' });
        }
        tab.transferringPage = true;
        const startedAt = nowMs();
        let replacement;
        let committed = false;
        let loadFailed = false;
        const discardReplacement = () => {
            if (!replacement)
                return;
            // After commit the replacement is the tab's only page. Destroying it resets its
            // controller, so keep its device preview for the rebuild that recovers the tab.
            if (committed &&
                !tab.pendingDevicePreview &&
                this.tabs.get(tab.tabId) === tab &&
                tab.controller === replacement) {
                tab.pendingDevicePreview = {
                    mode: replacement.getDevicePreviewMode(),
                    state: replacement.getDevicePreviewState(),
                };
            }
            replacement.destroy();
        };
        const cancel = () => discardReplacement();
        signal?.addEventListener('abort', cancel, { once: true });
        try {
            signal?.throwIfAborted();
            const old = tab.controller;
            const navigationGeneration = tab.navigationGeneration;
            const url = old.getWebContents()?.getURL() || tab.url;
            const persistedHistory = tab.sessionId && tab.persistentTabId
                ? this.registry
                    .getSession(tab.sessionId)
                    ?.tabs.find((item) => item.persistentTabId === tab.persistentTabId)?.navigationHistory
                : undefined;
            const clearEpoch = this.navigationHistoryClearEpoch;
            const history = this.captureNavigationSnapshot(tab) ?? persistedHistory ?? null;
            const geometry = old.getWebContents()
                ? await withTimeout(() => capturePageResume(old), 250, 'webview-resume-capture').catch(() => null)
                : null;
            signal?.throwIfAborted();
            replacement = this.controllerFactory();
            replacement.setShortcutHost?.(this.resolveParentWindow());
            const created = await replacement.create(host, OFFSCREEN_BOUNDS, {
                webviewAnchorKey: browserWebviewAnchorKey(tab.tabId),
                transparentBackground: host === tab.detachedWindow && tab.miniApp?.window?.transparent === true,
                skipInitialLoad: true,
                signal,
                devicePreviewState: tab.pendingDevicePreview?.state ?? old.getDevicePreviewState(),
                devicePreviewMode: tab.pendingDevicePreview?.mode ?? old.getDevicePreviewMode(),
                surfaceKind: tab.miniApp ? 'miniapp' : 'browser',
                ...(tab.miniApp ? { miniAppSurfaceId: tab.miniApp.surfaceId } : {}),
                onOpenTab: (target) => {
                    if (this.tabs.get(tab.tabId) === tab && tab.controller === replacement)
                        void this.openPageTab(tab, target);
                },
            });
            if (!created.success)
                throw new Error(created.error ?? 'BROWSER_WEBVIEW_REBUILD_FAILED');
            signal?.throwIfAborted();
            if (this.tabs.get(tab.tabId) !== tab || tab.controller !== old || host.isDestroyed())
                throw new Error('BROWSER_WEBVIEW_STALE_REBUILD');
            if ((trigger === 'detach' || trigger === 'attach') &&
                tab.navigationGeneration !== navigationGeneration) {
                throw new Error('BROWSER_WEBVIEW_STALE_TRANSFER');
            }
            for (const dispose of tab.disposers.splice(0))
                dispose();
            this.revokeMiniAppLoopbackAuth(tab);
            const oldPage = old.getWebContents();
            if (oldPage)
                this.miniAppDevicePermissions.forgetPage(oldPage.id);
            tab.controller = replacement;
            delete tab.windowTransferPhase;
            tab.webviewWindowMode = host === tab.detachedWindow ? 'window' : 'inline';
            tab.rebuildingPage = true;
            tab.guestGeneration = (tab.guestGeneration ?? 1) + 1;
            tab.navigationGeneration += 1;
            tab.agentSnapshots?.clear();
            delete tab.pendingDevicePreview;
            old.destroy();
            this.browserResourceDiagnostics.onGuestRebuilt();
            committed = true;
            tab.transferringPage = false;
            if (tab.miniApp)
                this.syncMiniAppLoopbackAuth(tab);
            if (tab.detachedWindow && host === tab.detachedWindow)
                replacement.setOnRequestCloseDetached(() => this.detachedWindowHost.requestClose?.(tab));
            this.bindMiniAppPageReload(tab);
            this.bindWebContentsEvents(tab);
            this.bindWebContentsResourceAudit(tab);
            replacement.configureAgentCursor?.({
                isEnabled: () => this.isAgentCursorEnabled(),
                identity: () => (tab.sessionId ? { sessionId: tab.sessionId, tabId: tab.tabId } : null),
                isVisible: () => this.isAgentCursorVisible(tab),
                diagnose: () => undefined,
            });
            if (geometry)
                tab.pendingPageResume = geometry;
            replacement.setBackgroundThrottlingAllowed(false);
            // The rebuilt page reloads what the tab already showed; that is not a new history visit.
            this.historyRecorder.noteRestoredPage(tab, url);
            const restored = !tab.miniApp && history
                ? await this.restoreNavigationSnapshot(tab, history, clearEpoch)
                : false;
            let loadError = null;
            if (!restored) {
                await replacement.completeDeferredInitialization();
                const presentationUrl = url || 'about:blank';
                // Another page may have taken the tab over while it restored; its load error is
                // not ours to clear.
                if (this.tabs.get(tab.tabId) !== tab || tab.controller !== replacement)
                    throw new Error('BROWSER_WEBVIEW_STALE_REBUILD');
                tab.lastLoadError = null;
                const navigation = await replacement.loadForPresentation({ url: presentationUrl });
                if (!navigation.success) {
                    // The old page is already gone. A page that exists but failed to load stays on
                    // the tab like any failed load, so the user sees the error and can reload it;
                    // only a page that no longer exists needs another rebuild.
                    const page = replacement.getWebContents();
                    if (!page || page.isDestroyed())
                        throw new Error('BROWSER_WEBVIEW_REBUILD_LOAD_FAILED');
                    loadFailed = true;
                    loadError = presentationLoadError(tab.lastLoadError, navigation, presentationUrl);
                }
            }
            if (this.tabs.get(tab.tabId) !== tab || tab.controller !== replacement)
                throw new Error('BROWSER_WEBVIEW_STALE_REBUILD');
            signal?.throwIfAborted();
            await replacement.setBounds(bounds);
            tab.bounds = bounds;
            tab.presentationRevision += 1;
            tab.lastLoadError = loadError;
            tab.rebuildingPage = false;
            this.refreshTabState(tab);
        }
        catch (error) {
            const ownsReplacement = committed && this.tabs.get(tab.tabId) === tab && tab.controller === replacement;
            browserInputDiagnosticLogger.warn({
                msg: '[EmbeddedBrowserLifecycle] guest-rebuild-failed',
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                trigger,
                committed,
                ownsReplacement,
                error: safeError(error),
            });
            discardReplacement();
            // A committed tab has no other page left: leave it in the same state as a page whose
            // renderer exited, so the next show or Agent call rebuilds it instead of failing.
            if (ownsReplacement)
                tab.lastLoadError = {
                    code: -2,
                    description: 'Browser page needs recovery',
                    url: '',
                    ts: nowMs(),
                };
            throw error;
        }
        finally {
            signal?.removeEventListener('abort', cancel);
            tab.transferringPage = false;
            tab.rebuildingPage = false;
            replacement?.setBackgroundThrottlingAllowed(true);
            const recovered = committed && !tab.lastLoadError && Boolean(replacement?.getWebContents());
            browserInputDiagnosticLogger.info({
                msg: '[EmbeddedBrowserLifecycle] guest-rebuild',
                tabId: tab.tabId,
                guestGeneration: tab.guestGeneration ?? 1,
                committed,
                recovered,
                loadFailed,
                durationMs: nowMs() - startedAt,
            });
            onTelemetryGuestRebuild(tab, trigger, recovered ? 'recovered' : signal?.aborted ? 'cancelled' : 'failed', nowMs() - startedAt);
        }
    }
    refreshTabState(tab) {
        if (tab.rebuildingPage)
            return;
        if (!tab.controller.getWebContents())
            return;
        const state = tab.controller.getState();
        const changed = tab.url !== state.url || tab.title !== state.title;
        tab.url = state.url;
        tab.title = state.title;
        if (changed)
            this.commitTabState(tab);
    }
    clearRequestedUrlForNavigation(tab, nextUrl) {
        if (!tab.requestedUrl || normalizeUrl(tab.requestedUrl) === nextUrl)
            return;
        this.clearRequestedUrl(tab);
    }
    clearRequestedUrl(tab) {
        if (!tab.requestedUrl)
            return;
        delete tab.requestedUrl;
        if (typeof tab.sessionId !== 'string' || typeof tab.persistentTabId !== 'string')
            return;
        this.registry.updateTab(tab.sessionId, tab.persistentTabId, { requestedUrl: null });
    }
    commitTabState(tab) {
        if (typeof tab.sessionId !== 'string' || typeof tab.persistentTabId !== 'string')
            return;
        const persistedSession = this.registry.getSession(tab.sessionId);
        const persistedTab = persistedSession?.tabs.find((item) => item.persistentTabId === tab.persistentTabId);
        const normalizedUrl = normalizePersistedBrowserUrl(tab.url);
        const keepRestorableUrl = normalizedUrl === 'about:blank' && persistedTab && persistedTab.url !== 'about:blank';
        this.registry.updateTab(tab.sessionId, tab.persistentTabId, {
            ...(!keepRestorableUrl && normalizedUrl ? { url: normalizedUrl } : {}),
            title: tab.title,
        });
        // Chromium can temporarily expose an about:blank stack after a failed
        // history restore. Keep both the last restorable URL and its matching
        // persisted history so the next cold open does not prefer a blank stack.
        if (!keepRestorableUrl)
            this.captureNavigationSnapshot(tab, false);
    }
    async installPropsPanel(tab) {
        const controller = tab.controller;
        const script = loadEmbeddedPropsPanelScript();
        if (!script)
            return;
        try {
            const result = await controller.evaluateInIsolatedWorld(EMBEDDED_COMMENT_WORLD_ID, script);
            if (result.success === false) {
                logger.warn({
                    msg: '[EmbeddedBrowserComment] props-panel-install-failed',
                    tabId: tab.tabId,
                    error: asString(result.error).slice(0, 240),
                });
            }
        }
        catch (error) {
            logger.warn({
                msg: '[EmbeddedBrowserComment] props-panel-install-failed',
                tabId: tab.tabId,
                error: String(error).slice(0, 240),
            });
        }
    }
    async installCommentBridge(tab) {
        const controller = tab.controller;
        // The property inspector is optional: annotations keep working without it.
        await this.installPropsPanel(tab);
        if (tab.controller !== controller)
            return;
        const result = await controller.evaluateInIsolatedWorld(EMBEDDED_COMMENT_WORLD_ID, EMBEDDED_COMMENT_BRIDGE_SCRIPT);
        const resultPayload = asRecord(result.result);
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserInput] bridge-install',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            pageHost: urlHost(tab.url),
            commentModeEnabled: tab.commentModeEnabled,
            success: result.success !== false,
            bridgeVersion: asString(resultPayload.bridgeVersion, 'unknown'),
            error: result.success === false ? asString(result.error).slice(0, 240) : null,
        });
        if (result.success === false) {
            throw new Error(result.error ?? 'Failed to install browser comment bridge');
        }
        logger.info({
            msg: '[EmbeddedBrowserComment] comment-bridge-installed',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            pageHost: urlHost(tab.url),
            bridgeVersion: asString(asRecord(result.result).bridgeVersion, 'unknown'),
        });
    }
    async postCommentBridgeMessage(tab, message) {
        const result = await tab.controller.evaluateInIsolatedWorld(EMBEDDED_COMMENT_WORLD_ID, `(() => {
        const control = globalThis[${JSON.stringify(EMBEDDED_COMMENT_CONTROL_NAME)}];
        if (typeof control !== 'function') return false;
        return control(${JSON.stringify(message)});
      })()`);
        if (result.success === false) {
            throw new Error(result.error ?? 'Failed to post browser comment bridge message');
        }
    }
    recordCommentClear(tab, keys, revisions) {
        if (!keys) {
            tab.commentClearEpoch = (tab.commentClearEpoch ?? 0) + 1;
            return;
        }
        if (keys.length === 0)
            return;
        tab.clearedCommentRevisions ?? (tab.clearedCommentRevisions = new Map());
        for (const key of keys) {
            const revision = revisions && Object.prototype.hasOwnProperty.call(revisions, key)
                ? (revisions[key] ?? Number.POSITIVE_INFINITY)
                : Number.POSITIVE_INFINITY;
            tab.clearedCommentRevisions.set(key, Math.max(tab.clearedCommentRevisions.get(key) ?? 0, revision));
        }
    }
    isCommentRevisionCleared(tab, payload) {
        const cleared = payload.commentKey
            ? tab.clearedCommentRevisions?.get(payload.commentKey)
            : undefined;
        return cleared !== undefined && (payload.commentRevision ?? 0) <= cleared;
    }
    async handleCommentBridgeMessage(tab, message, generation, clearEpoch) {
        if (message.type === 'diagnostic') {
            this.logBrowserInputDiagnostic(tab, message.payload);
            return {};
        }
        if (message.type === 'ready')
            return {};
        if (message.type === 'mode-exited') {
            const modeId = asRecord(message.payload).modeId;
            if (!tab.commentModeEnabled || typeof modeId !== 'string' || modeId !== tab.commentModeId) {
                return { dropped: 'stale-comment-mode' };
            }
            tab.commentModeEnabled = false;
            tab.commentModeId = undefined;
            const host = this.getHostWindow();
            if (host && !host.isDestroyed() && !host.webContents.isDestroyed()) {
                host.webContents.send(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_MODE_EXITED, {
                    sessionId: tab.sessionId ?? null,
                    tabId: tab.tabId,
                    modeId,
                });
            }
            return {};
        }
        if (message.type === 'props-preference') {
            this.propsPanelExpanded = asRecord(message.payload).expanded === true;
            this.propsPanelPreferenceKnown = true;
            return {};
        }
        if (message.type === 'voice-request') {
            const action = asRecord(message.payload).action;
            if (action !== 'start' && action !== 'stop' && action !== 'cancel')
                return {};
            // The ASR session lives in the app window that owns this tab.
            const host = this.getHostWindow();
            if (host && !host.isDestroyed() && !host.webContents.isDestroyed()) {
                host.webContents.send(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_VOICE_REQUEST, {
                    sessionId: tab.sessionId ?? null,
                    tabId: tab.tabId,
                    action,
                });
            }
            return {};
        }
        if (message.type === 'host-request') {
            // The page cannot reach the app's composer; it asks the host to focus it.
            const action = asRecord(message.payload).action;
            if (action !== 'compose')
                return {};
            this.sendCommentHostRequest(tab, action);
            return {};
        }
        if (message.type === 'comments-renumbered') {
            const payload = asRecord(message.payload);
            const comments = asCommentRenumberMap(payload.comments);
            if (comments.length === 0)
                return {};
            const event = {
                eventId: this.nextCommentEventId++,
                type: 'comments-renumbered',
                tabId: tab.tabId,
                pageUrl: tab.url,
                comments,
                ts: nowMs(),
            };
            this.enqueueCommentEvent(tab, event);
            return {};
        }
        if (message.type === 'comment-removed') {
            const payload = asRecord(message.payload);
            const commentId = asNumber(payload.commentId);
            if (!commentId)
                return {};
            const commentKey = typeof payload.commentKey === 'string' && payload.commentKey
                ? payload.commentKey.slice(0, 200)
                : null;
            const event = {
                eventId: this.nextCommentEventId++,
                type: 'comment-removed',
                tabId: tab.tabId,
                commentId,
                ...(commentKey ? { commentKey } : {}),
                pageUrl: tab.url,
                ts: nowMs(),
            };
            this.enqueueCommentEvent(tab, event);
            return {};
        }
        const payload = normalizeCommentPayload(message.payload);
        if (!payload) {
            logger.info({
                msg: '[EmbeddedBrowserComment] comment-event-dropped',
                reason: 'invalid-payload',
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                globalActiveTabId: this.activeTabId,
                pageHost: urlHost(tab.url),
            });
            return {};
        }
        if (clearEpoch !== (tab.commentClearEpoch ?? 0) ||
            this.isCommentRevisionCleared(tab, payload)) {
            return { dropped: 'comment-cleared' };
        }
        payload.pageUrl = tab.url;
        const screenshotStartedAt = nowMs();
        const screenshotDataUrl = await this.withTabOperation(tab, 'comment-screenshot', () => this.captureCommentScreenshot(tab, payload));
        const screenshotMs = nowMs() - screenshotStartedAt;
        if (generation !== tab.navigationGeneration)
            return { dropped: 'stale-navigation' };
        // Leaving comment mode without clearing comments (host/page Cmd+E, toolbar
        // button, or Escape) keeps saved comments; an already-admitted comment whose
        // screenshot was in flight is dropped only on navigation or an explicit clear.
        if (clearEpoch !== (tab.commentClearEpoch ?? 0) ||
            this.isCommentRevisionCleared(tab, payload)) {
            return { dropped: 'comment-cleared' };
        }
        const eventPayload = {
            ...payload,
            ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
        };
        const event = {
            eventId: this.nextCommentEventId++,
            type: 'comment-added',
            tabId: tab.tabId,
            commentId: eventPayload.commentId,
            ...(eventPayload.commentKey ? { commentKey: eventPayload.commentKey } : {}),
            pageUrl: eventPayload.pageUrl,
            payload: eventPayload,
            ts: nowMs(),
        };
        this.enqueueCommentEvent(tab, event, {
            screenshotMs,
            hasScreenshot: Boolean(screenshotDataUrl),
        });
        return {};
    }
    /**
     * Waits until the page transport has delivered every comment event it still
     * holds, including one waiting out a retryable backpressure gap, so nothing
     * the user already saved can be rejected for arriving after comment mode
     * turned off. Best effort and bounded: a page without the transport, or one
     * that never drains, still falls through to the flip.
     */
    async drainCommentQueueBeforeDisable(tab) {
        let pageOutcome = 'unavailable';
        try {
            const result = await this.withTabOperation(tab, 'drain-comment-queue', () => tab.controller.evaluateInIsolatedWorld(EMBEDDED_COMMENT_WORLD_ID, `(() => {
            const bridge = globalThis[${JSON.stringify(EMBEDDED_COMMENT_BRIDGE_API_KEY)}];
            if (!bridge || typeof bridge.whenCommentQueueIdle !== 'function') return 'unavailable';
            return Promise.race([
              Promise.resolve(bridge.whenCommentQueueIdle()).then(() => 'idle'),
              new Promise((resolve) => setTimeout(() => resolve('timeout'), ${COMMENT_QUEUE_DRAIN_TIMEOUT_MS})),
            ]);
          })()`));
            pageOutcome =
                result.success === false ? 'unavailable' : asString(result.result, 'unknown').slice(0, 32);
        }
        catch {
            pageOutcome = 'unavailable';
        }
        logger.info({
            msg: '[EmbeddedBrowserComment] comment-queue-drained',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            pageOutcome,
            pageHost: urlHost(tab.url),
        });
    }
    /**
     * A modified key the page itself left unhandled, reported by the page preload
     * after dispatch. Page-first host shortcuts (page comments, browsing history)
     * act in the host only then, so a site that uses the same key keeps it. Keys
     * typed while the Agent controls the page never reach it, and a page in its
     * own window has no host panel to target.
     */
    handlePageShortcutKey(sender, report) {
        const tab = Array.from(this.tabs.values()).find((candidate) => {
            const webContents = this.getWebContents(candidate);
            return Boolean(sender && webContents && webContents === sender);
        });
        if (!tab || tab.detachedWindow || this.blocksUserInput(tab))
            return false;
        const overrides = this.getShortcutOverrides();
        if (matchesEmbeddedBrowserPageShortcutAction(report, 'browser.toggleComment', overrides)) {
            // If comment mode is turning off while a committed comment screenshot is
            // still draining on this tab, wait for the task tail so the exit does not
            // overtake the screenshot and drop the comment on comment-mode-disabled.
            if (tab.commentModeEnabled &&
                tab.commentTaskTail &&
                tab.inFlightCommentMessages &&
                tab.inFlightCommentMessages.size > 0) {
                const expectedGeneration = tab.navigationGeneration;
                const expectedModeId = tab.commentModeId;
                void tab.commentTaskTail
                    .catch(() => undefined)
                    .then(() => {
                    if (tab.navigationGeneration !== expectedGeneration ||
                        !tab.commentModeEnabled ||
                        tab.commentModeId !== expectedModeId) {
                        return;
                    }
                    this.sendCommentHostRequest(tab, 'toggle');
                });
                return true;
            }
            return this.sendCommentHostRequest(tab, 'toggle');
        }
        if (tab.miniApp)
            return false;
        return forwardEmbeddedBrowserPageShortcut(report, this.getHostRenderer(), overrides);
    }
    async handleCommentBridgeEvent(sender, envelope) {
        const tab = Array.from(this.tabs.values()).find((candidate) => {
            const webContents = this.getWebContents(candidate);
            return Boolean(sender && webContents && webContents === sender);
        });
        if (!tab)
            return { success: false, error: 'Invalid embedded browser event sender' };
        const message = normalizeCommentBridgeMessage(envelope);
        if (!message)
            return { success: false, error: 'Invalid embedded browser event envelope' };
        let envelopeSize = Number.POSITIVE_INFINITY;
        try {
            envelopeSize = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
        }
        catch {
            // Non-serializable input is not a valid IPC envelope.
        }
        if (envelopeSize > 256 * 1024) {
            return { success: false, error: 'Embedded browser event envelope is too large' };
        }
        tab.navigationGeneration ?? (tab.navigationGeneration = 0);
        const generation = tab.navigationGeneration;
        const clearEpoch = tab.commentClearEpoch ?? 0;
        const messageKey = `${generation}:${message.messageId ?? `unkeyed-${nowMs()}`}`;
        tab.commentTaskTail ?? (tab.commentTaskTail = Promise.resolve());
        tab.inFlightCommentMessages ?? (tab.inFlightCommentMessages = new Map());
        tab.processedCommentMessageIds ?? (tab.processedCommentMessageIds = new Set());
        if (tab.processedCommentMessageIds.has(messageKey)) {
            return { success: true, tabId: tab.tabId, duplicate: true };
        }
        const inFlight = tab.inFlightCommentMessages.get(messageKey);
        if (inFlight)
            return inFlight;
        const task = tab.commentTaskTail
            .catch(() => undefined)
            .then(async () => {
            if (generation !== tab.navigationGeneration) {
                return { success: true, tabId: tab.tabId, dropped: 'stale-navigation' };
            }
            const mutation = message.type === 'comment-added' || message.type === 'comment-removed';
            // A renumber is a notification, not a user mutation. The page emits
            // it synchronously from clear-comments and the trailing event is
            // delivered after the manager has flipped commentModeEnabled to
            // false; accepting the renumber keeps the host's display numbers
            // in sync with whatever survived the selective clear.
            if (mutation && !tab.commentModeEnabled) {
                return { success: false, tabId: tab.tabId, error: 'Browser comment mode is disabled' };
            }
            try {
                this.logCommentBridgeMessage(tab, message, 'preload-ipc');
                const outcome = await this.handleCommentBridgeMessage(tab, message, generation, clearEpoch);
                tab.processedCommentMessageIds.add(messageKey);
                if (tab.processedCommentMessageIds.size > 1000) {
                    tab.processedCommentMessageIds = new Set(Array.from(tab.processedCommentMessageIds).slice(-500));
                }
                return { success: true, tabId: tab.tabId, ...outcome };
            }
            catch (error) {
                logger.warn({
                    msg: '[EmbeddedBrowserComment] preload bridge event failed',
                    tabId: tab.tabId,
                    sessionId: tab.sessionId,
                    pageHost: urlHost(tab.url),
                    error: safeError(error),
                });
                return {
                    success: false,
                    tabId: tab.tabId,
                    error: safeError(error),
                    ...(error instanceof BrowserCommentBackpressureError ? { retryable: true } : {}),
                };
            }
        });
        tab.commentTaskTail = task.then(() => undefined, () => undefined);
        tab.inFlightCommentMessages.set(messageKey, task);
        void task.finally(() => {
            if (tab.inFlightCommentMessages.get(messageKey) === task) {
                tab.inFlightCommentMessages.delete(messageKey);
            }
        });
        return task;
    }
    async handleAgentCursorBridgeEvent(sender, envelope) {
        return handleAgentCursorBridgeEvent({
            sender,
            envelope,
            getTab: (tabId) => this.tabs.get(tabId),
            getWebContents: (tab) => this.getWebContents(tab),
        });
    }
    enqueueCommentEvent(tab, event, extra) {
        if (tab.commentEvents.length >= PENDING_COMMENT_EVENT_LIMIT) {
            logger.error({
                msg: '[EmbeddedBrowserComment] comment-event-dropped',
                reason: 'pending-limit-exceeded',
                eventId: event.eventId,
                type: event.type,
                tabId: tab.tabId,
                sessionId: tab.sessionId,
                pendingCount: tab.commentEvents.length,
                pageHost: urlHost(event.pageUrl ?? tab.url),
            });
            throw new BrowserCommentBackpressureError('Browser comment event backlog is full');
        }
        tab.commentEvents = [...tab.commentEvents, event];
        this.logCommentEventEnqueued(tab, event, extra);
    }
    logCommentEventEnqueued(tab, event, extra) {
        logger.info({
            msg: '[EmbeddedBrowserComment] comment-event-enqueued',
            eventId: event.eventId,
            type: event.type,
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            globalActiveTabId: this.activeTabId,
            commentId: event.commentId ?? null,
            eventCount: tab.commentEvents.length,
            pageHost: urlHost(event.pageUrl ?? tab.url),
            ...(extra?.screenshotMs !== undefined ? { screenshotMs: extra.screenshotMs } : {}),
            ...(extra?.hasScreenshot !== undefined ? { hasScreenshot: extra.hasScreenshot } : {}),
        });
    }
    logCommentEventsCleared(tab, reason, countBefore) {
        if (countBefore === 0)
            return;
        logger.info({
            msg: '[EmbeddedBrowserComment] comment-events-cleared',
            reason,
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            globalActiveTabId: this.activeTabId,
            countBefore,
            pageHost: urlHost(tab.url),
        });
    }
    logCommentBridgeMessage(tab, message, transport) {
        if (message.type === 'diagnostic')
            return;
        const payload = asRecord(message.payload);
        logger.info({
            msg: message.type === 'ready'
                ? '[EmbeddedBrowserComment] comment-bridge-ready'
                : '[EmbeddedBrowserComment] comment-bridge-message',
            type: message.type,
            transport,
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            globalActiveTabId: this.activeTabId,
            commentModeEnabled: tab.commentModeEnabled,
            commentId: asNumber(payload.commentId) ?? null,
            pageHost: urlHost(asString(payload.pageUrl, tab.url)),
            pendingCount: tab.commentEvents.length,
        });
    }
    logBrowserInputDiagnostic(tab, payloadValue) {
        const payload = asRecord(payloadValue);
        const stringField = (key) => typeof payload[key] === 'string' ? String(payload[key]).slice(0, 120) : null;
        const booleanField = (key) => typeof payload[key] === 'boolean' ? Boolean(payload[key]) : null;
        const numberField = (key) => typeof payload[key] === 'number' && Number.isFinite(payload[key])
            ? Number(payload[key])
            : null;
        browserInputDiagnosticLogger.info({
            msg: '[EmbeddedBrowserInput] diagnostic',
            tabId: tab.tabId,
            sessionId: tab.sessionId,
            pageHost: urlHost(tab.url),
            event: stringField('event'),
            bridgeVersion: stringField('bridgeVersion'),
            selectionMode: stringField('selectionMode'),
            interactionState: stringField('interactionState'),
            pointerState: stringField('pointerState'),
            activeTag: stringField('activeTag'),
            activeIsCommentInput: booleanField('activeIsCommentInput'),
            activeIsBridgeUi: booleanField('activeIsBridgeUi'),
            documentHasFocus: booleanField('documentHasFocus'),
            reason: stringField('reason'),
            result: stringField('result'),
            skipReason: stringField('skipReason'),
            eventType: stringField('eventType'),
            listenerPhase: stringField('listenerPhase'),
            controlDetected: booleanField('controlDetected'),
            inputType: stringField('inputType'),
            keyKind: stringField('keyKind'),
            eventPhase: numberField('eventPhase'),
            defaultPrevented: booleanField('defaultPrevented'),
            isComposing: booleanField('isComposing'),
            composing: booleanField('composing'),
            valueLength: numberField('valueLength'),
            relatedTag: stringField('relatedTag'),
            relatedIsBridgeUi: booleanField('relatedIsBridgeUi'),
            targetTag: stringField('targetTag'),
            targetId: stringField('targetId'),
            targetClass: stringField('targetClass'),
            targetInputType: stringField('targetInputType'),
            targetRole: stringField('targetRole'),
            targetDisabled: booleanField('targetDisabled'),
            targetHasPointerCapture: booleanField('targetHasPointerCapture'),
            targetIsCommentInput: booleanField('targetIsCommentInput'),
            targetIsBridgeUi: booleanField('targetIsBridgeUi'),
            commentModeEnabled: booleanField('commentModeEnabled'),
            propagationStopped: booleanField('propagationStopped'),
            button: numberField('button'),
            buttons: numberField('buttons'),
            pointerType: stringField('pointerType'),
            hitTestTag: stringField('hitTestTag'),
            hitTestId: stringField('hitTestId'),
            nearestRangeId: stringField('nearestRangeId'),
            nearestRangeInputType: stringField('nearestRangeInputType'),
            pointerInsideNearestRange: booleanField('pointerInsideNearestRange'),
            nearestRangeDeltaX: numberField('nearestRangeDeltaX'),
            nearestRangeDeltaY: numberField('nearestRangeDeltaY'),
            nearestRangeWidth: numberField('nearestRangeWidth'),
            nearestRangeHeight: numberField('nearestRangeHeight'),
            pageInnerWidth: numberField('pageInnerWidth'),
            pageInnerHeight: numberField('pageInnerHeight'),
            pageDevicePixelRatio: numberField('pageDevicePixelRatio'),
            pageVisualViewportScale: numberField('pageVisualViewportScale'),
            sceneTransform: stringField('sceneTransform'),
            stage: stringField('stage'),
            hostConnected: booleanField('hostConnected'),
            rootAvailable: booleanField('rootAvailable'),
            uiRootConnected: booleanField('uiRootConnected'),
            composerConnected: booleanField('composerConnected'),
            inputConnected: booleanField('inputConnected'),
            composerWidth: numberField('composerWidth'),
            composerHeight: numberField('composerHeight'),
            composerLeft: numberField('composerLeft'),
            composerTop: numberField('composerTop'),
            errorName: stringField('errorName'),
            errorMessage: stringField('errorMessage'),
            selectionKind: stringField('selectionKind'),
            existingComment: booleanField('existingComment'),
            dragged: booleanField('dragged'),
            width: numberField('width'),
            height: numberField('height'),
            pageTs: numberField('ts'),
        });
    }
    logGetStateDiagnostic(input) {
        const resolvedTabId = input.tab?.tabId ?? null;
        const isScoped = input.requestedSessionId !== undefined;
        const activeMismatch = isScoped && resolvedTabId !== this.activeTabId;
        const commentModeEnabled = Boolean(input.tab?.commentModeEnabled);
        if (input.commentEvents.length === 0 && !activeMismatch && !commentModeEnabled)
            return;
        const maxEventId = input.commentEvents.reduce((max, event) => Math.max(max, event.eventId), 0);
        const requestedSessionKey = input.requestedSessionId === undefined
            ? '__legacy__'
            : (input.requestedSessionId ?? '__null__');
        const key = [
            requestedSessionKey,
            resolvedTabId ?? 'none',
            this.activeTabId ?? 'none',
            input.commentEvents.length,
            maxEventId,
            commentModeEnabled ? 'comment-mode' : 'normal',
        ].join(':');
        if (this.lastGetStateDiagnosticKey === key)
            return;
        this.lastGetStateDiagnosticKey = key;
        logger.info({
            msg: '[EmbeddedBrowserComment] get-state',
            requestedSessionId: input.requestedSessionId ?? null,
            scoped: isScoped,
            resolvedTabId,
            resolvedSessionId: input.tab?.sessionId ?? null,
            globalActiveTabId: this.activeTabId,
            activeMismatch,
            commentModeEnabled,
            commentEventCount: input.commentEvents.length,
            maxEventId: maxEventId || null,
            pendingCount: input.tab?.commentEvents.length ?? 0,
            pageHost: urlHost(input.tab?.url),
            durationMs: input.durationMs,
        });
    }
    async captureCommentScreenshot(tab, payload) {
        const wc = this.getWebContents(tab);
        if (!wc || wc.isDestroyed())
            return undefined;
        const padding = 64;
        const viewportWidth = payload.viewport.width || tab.bounds.width;
        const viewportHeight = payload.viewport.height || tab.bounds.height;
        const x = Math.max(0, Math.floor(payload.rect.x - padding));
        const y = Math.max(0, Math.floor(payload.rect.y - padding));
        const width = Math.min(viewportWidth - x, Math.ceil(payload.rect.width + padding * 2));
        const height = Math.min(viewportHeight - y, Math.ceil(payload.rect.height + padding * 2));
        if (width <= 0 || height <= 0)
            return undefined;
        try {
            // Read the already composed WebContents surface. Asking CDP to force a
            // fresh Page.captureScreenshot frame here can visibly flash GPU-heavy pages.
            const captureRect = tab.controller.toCapturePageRect({ x, y, width, height });
            const captured = await withAgentCursorHiddenForCapture(tab, () => wc.capturePage(captureRect));
            const image = tab.controller.normalizeCapturedImage?.(captured) ?? captured;
            if (image.isEmpty())
                return undefined;
            // Comment screenshots travel as chat attachments and live in the composer
            // store, so cap the long edge and use JPEG to keep each one small.
            const size = image.getSize();
            const longEdge = Math.max(size.width, size.height);
            const scaled = longEdge > COMMENT_SCREENSHOT_MAX_EDGE
                ? image.resize(size.width >= size.height
                    ? { width: COMMENT_SCREENSHOT_MAX_EDGE }
                    : { height: COMMENT_SCREENSHOT_MAX_EDGE })
                : image;
            return `data:image/jpeg;base64,${scaled.toJPEG(COMMENT_SCREENSHOT_JPEG_QUALITY).toString('base64')}`;
        }
        catch (error) {
            logger.warn(`[EmbeddedBrowser] browser comment screenshot failed: ${safeError(error)}`);
            return undefined;
        }
    }
    resolveBrowserTab(target, options = {}) {
        const normalized = normalizeBrowserTarget(target);
        if (typeof normalized.tabId === 'number') {
            const tab = this.tabs.get(normalized.tabId) ?? null;
            if (tab && typeof normalized.sessionId === 'string') {
                assertBrowserTabBelongsToSession(tab, normalized.sessionId);
            }
            return tab;
        }
        if (typeof normalized.sessionId === 'string') {
            return this.resolveSelectedTabBySession(normalized.sessionId);
        }
        return options.allowLegacyActive ? this.getActiveTab() : null;
    }
    async requireBrowserTab(target, options = {}) {
        const normalized = normalizeBrowserTarget(target);
        if (normalized.tabId === undefined) {
            const pending = this.ensuringSessionTabs.get(normalized.sessionId ?? null);
            if (pending)
                return pending;
        }
        const existing = this.resolveBrowserTab(normalized, {
            allowLegacyActive: options.allowLegacyActive,
        });
        if (existing) {
            await this.ensureWebviewPage(existing);
            return existing;
        }
        if (typeof normalized.tabId === 'number') {
            return this.requireResumedTab(normalized.tabId, normalized.sessionId);
        }
        if (typeof normalized.sessionId === 'string') {
            const selectedTabId = this.sessions.get(normalized.sessionId)?.selectedTabId;
            if (typeof selectedTabId === 'number' && this.pagelessTabs.has(selectedTabId)) {
                const resumed = await this.resumeSuspendedTab(selectedTabId, normalized.sessionId);
                if (resumed)
                    return resumed;
            }
        }
        if (!options.createIfMissing) {
            throw new Error('No embedded tab is available');
        }
        const sessionId = typeof normalized.sessionId === 'string' ? normalized.sessionId : null;
        const persisted = sessionId ? this.registry.getSelectedTab(sessionId) : null;
        if (sessionId &&
            persisted &&
            this.coldResumeSnapshots.has(this.coldResumeKey({
                sessionId,
                persistentTabId: persisted.persistentTabId,
            }))) {
            return this.ensureSessionTabCreation(sessionId, () => this.openPersistedOrBlankTab({
                active: true,
                bounds: options.bounds ?? OFFSCREEN_BOUNDS,
                sessionId,
            }));
        }
        return this.ensureSessionTabCreation(sessionId, () => this.openTab({
            active: true,
            bounds: options.bounds ?? OFFSCREEN_BOUNDS,
            sessionId,
            ...(persisted ? { persistentTabId: persisted.persistentTabId } : {}),
        }));
    }
    async requireResumedTab(tabId, requestedSessionId) {
        const resumed = await this.resumeSuspendedTab(tabId, requestedSessionId);
        if (resumed)
            return resumed;
        throw new Error(`Embedded browser tab not found: tabId=${tabId}`);
    }
    resolveSelectedTabBySession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (session?.selectedTabId !== null && session?.selectedTabId !== undefined) {
            const selected = this.tabs.get(session.selectedTabId);
            if (selected?.sessionId === sessionId && !this.isUncommittedMiniAppTab(selected)) {
                return selected;
            }
            if (this.pagelessTabs.get(session.selectedTabId)?.sessionId === sessionId)
                return null;
        }
        for (const tab of this.tabs.values()) {
            if (tab.sessionId !== sessionId || this.isUncommittedMiniAppTab(tab))
                continue;
            this.attachTabToSession(tab);
            const nextSession = this.getOrCreateSession(sessionId);
            if (nextSession.selectedTabId === null)
                nextSession.selectedTabId = tab.tabId;
            return tab;
        }
        return null;
    }
    resolveOrdinaryTabBySession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (session) {
            for (const tabId of session.tabIds) {
                const tab = this.tabs.get(tabId);
                if (tab?.sessionId === sessionId && !tab.miniApp)
                    return tab;
            }
        }
        return (Array.from(this.tabs.values()).find((tab) => tab.sessionId === sessionId && !tab.miniApp) ??
            null);
    }
    isSessionShownInPanel(sessionId) {
        for (const tab of this.tabs.values()) {
            if (tab.sessionId === sessionId && isShownInPanel(tab))
                return true;
        }
        return false;
    }
    /**
     * Route later Agent actions to a page it just opened without moving the
     * user's view: keep it in the background while another page of the session
     * is on screen, otherwise make it the page the Browser shows next.
     */
    adoptAgentOpenedTab(tab) {
        if (typeof tab.sessionId !== 'string')
            return;
        const session = this.getOrCreateSession(tab.sessionId);
        if (this.isSessionShownInPanel(tab.sessionId)) {
            session.agentTabId = tab.tabId;
            return;
        }
        this.markTabSessionSelected(tab);
        session.agentTabId = null;
    }
    trackAgentPageOpen(sessionId) {
        let settle;
        const settled = new Promise((resolve) => {
            settle = resolve;
        });
        const pending = this.agentPageOpens.get(sessionId) ?? new Set();
        pending.add(settled);
        this.agentPageOpens.set(sessionId, pending);
        return () => {
            settle();
            pending.delete(settled);
            if (pending.size === 0 && this.agentPageOpens.get(sessionId) === pending) {
                this.agentPageOpens.delete(sessionId);
            }
        };
    }
    /** Bounded by the page load timeout; cancelling the Agent action stops waiting. */
    async waitForAgentPageOpens(sessionId, signal) {
        const pending = this.agentPageOpens.get(sessionId);
        if (!pending || pending.size === 0 || signal?.aborted)
            return;
        let stopWaiting = () => undefined;
        const stopped = new Promise((resolve) => {
            stopWaiting = resolve;
        });
        const timer = setTimeout(stopWaiting, AGENT_PAGE_OPEN_SETTLE_TIMEOUT_MS);
        timer.unref?.();
        signal?.addEventListener('abort', stopWaiting, { once: true });
        try {
            await Promise.race([Promise.all(pending), stopped]);
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stopWaiting);
        }
    }
    resolveTabBySession(sessionId) {
        if (typeof sessionId === 'string')
            return this.resolveSelectedTabBySession(sessionId);
        if (sessionId === undefined)
            return null;
        for (const tab of this.tabs.values()) {
            if (tab.sessionId === null &&
                !this.suspendingTabIds.has(tab.tabId) &&
                !this.destroyingTabIds.has(tab.tabId)) {
                return tab;
            }
        }
        return null;
    }
    addTabListener(tab, source, event, listener) {
        const controller = tab.controller;
        const guarded = (...args) => {
            if (tab.controller === controller)
                listener(...args);
        };
        source.on(event, guarded);
        tab.disposers.push(() => source.removeListener(event, guarded));
    }
    resolveTab(args) {
        return this.resolveBrowserTab(args, { allowLegacyActive: true });
    }
    async executeAgentTool(sessionId, tool, rawArgs, signal, context = {}) {
        // Agent tool routing trusts the runtime-owned session, never model-provided
        // target fields in rawArgs. Writes go only to the session's controlled tab.
        if (!AGENT_BROWSER_ACTIONS.has(tool)) {
            throw new Error(`Unsupported Agent browser action: ${tool}`);
        }
        // A page an earlier click opened late (see withAgentClickGrace), or a popup
        // that closed itself since the last action, is reported by this action.
        await this.waitForAgentPageOpens(sessionId, signal);
        let result;
        try {
            this.assertNoQuestionnaireHandoff(sessionId, context.turnId);
            this.beginAgentBrowserCall(sessionId, context);
            this.agentControl.assertNotTakenOver(sessionId);
            // A page an earlier click opened after it returned took the lease, or the
            // controlled popup closed itself and the lease went back to its opener: a
            // write meant for the page the model last saw would land on another page
            // unseen. Report the change instead; reads and tab actions run as asked.
            const pending = this.agentTabOutcomes.get(sessionId);
            const write = AGENT_READ_ACTIONS[tool] !== true &&
                resolveElectronBrowserActionRoute(tool)?.owner !== 'host';
            result =
                write && pending?.openedTabId !== undefined
                    ? {
                        success: false,
                        code: 'STALE_SNAPSHOT',
                        error: `${tool} was not run: the previous action opened a new tab and control moved to it.`,
                    }
                    : write && pending?.leaseReturnedTo !== undefined
                        ? {
                            success: false,
                            code: 'STALE_SNAPSHOT',
                            error: `${tool} was not run: the tab you controlled closed itself; control returned to tab ${pending.leaseReturnedTo}. Inspect it before writing.`,
                            recovery: `Inspect tab ${pending.leaseReturnedTo} before writing.`,
                        }
                        : await this.runAgentBrowserAction(sessionId, tool, rawArgs, signal, context.reveal, context.bunnyBrowserHandoff ? context.turnId : undefined);
        }
        catch (error) {
            this.agentTabOutcomes.delete(sessionId);
            // A takeover during the action aborts it; report the takeover, not the abort.
            if (this.agentControl.peekSession(sessionId)?.mode === 'user') {
                throw browserUserTakeoverError();
            }
            throw error;
        }
        finally {
            // A page opened by this action is the target before its result returns.
            await this.waitForAgentPageOpens(sessionId, signal);
        }
        if (this.agentControl.peekSession(sessionId)?.mode === 'user') {
            this.agentTabOutcomes.delete(sessionId);
            throw browserUserTakeoverError();
        }
        return this.withAgentTabOutcome(sessionId, result);
    }
    /** Enters the call's turn; a turn that never reported its end is tidied first. */
    beginAgentBrowserCall(sessionId, context) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const begun = this.agentControl.beginAgentCall(sessionId, context.turnId, {
                ...(context.ephemeral ? { ephemeral: true } : {}),
            });
            if (!begun.unfinishedTurnId)
                return;
            this.finalizeAgentTurn(sessionId, begun.unfinishedTurnId);
        }
    }
    /** Adds the popup and lease changes of the action to its result. */
    withAgentTabOutcome(sessionId, result) {
        const outcome = this.agentTabOutcomes.get(sessionId);
        this.agentTabOutcomes.delete(sessionId);
        if (!outcome || !result || typeof result !== 'object' || Array.isArray(result))
            return result;
        const record = result;
        const extra = {};
        if (outcome.blockedMiniAppLink) {
            extra.blockedMiniAppLink = true;
            extra.notice = MINI_APP_LINK_BLOCKED_MESSAGE;
        }
        if (typeof outcome.openedTabId === 'number') {
            const opened = this.tabs.get(outcome.openedTabId);
            if (opened) {
                this.refreshTabState(opened);
                extra.openedTab = { tabId: opened.tabId, url: opened.url, title: opened.title };
                extra.previousTabId = outcome.previousTabId ?? null;
                extra.notice =
                    'The page opened a new tab; it is now the controlled tab. Inspect it before acting.';
            }
        }
        if (typeof outcome.leaseReturnedTo === 'number') {
            extra.leaseReturnedTo = outcome.leaseReturnedTo;
            extra.notice = 'The opened tab closed itself; control returned to the tab that opened it.';
        }
        if (Object.keys(extra).length === 0)
            return result;
        return { ...record, ...extra, controlledTabId: this.agentControl.controlledTabId(sessionId) };
    }
    async runAgentBrowserAction(sessionId, tool, rawArgs, signal, reveal, turnId) {
        switch (tool) {
            case 'open_tab': {
                const opened = await this.runWithAgentToolScope(() => this.openAgentTab(sessionId, rawArgs, signal));
                if (opened.success === false || typeof opened.tabId !== 'number')
                    return opened;
                if (this.isMiniAppTabId(opened.tabId)) {
                    // Opening a Mini App shows it; a user in another chat sees it on return.
                    this.notePendingReveal(sessionId, opened.tabId);
                    return opened;
                }
                if (rawArgs.show !== true)
                    return opened;
                return { ...opened, ...(await this.showAgentTab(sessionId, opened.tabId, reveal, signal)) };
            }
            case 'show_tab':
                return this.showAgentTab(sessionId, this.resolveShowTabId(sessionId, rawArgs), reveal, signal);
            case 'list_tabs':
                return this.listAgentTabs(sessionId);
            case 'history':
                // The user's global history, not this session's tabs: no tab is touched.
                return readAgentBrowserHistory(this.historyReader(), rawArgs);
            case 'select_tab':
                return this.selectAgentTab(sessionId, rawArgs);
            case 'close_tab':
                return this.closeAgentTab(sessionId, rawArgs);
            case 'mark_tab':
                return this.markAgentTab(sessionId, rawArgs);
            case 'release_tab':
                return this.releaseAgentTab(sessionId, rawArgs, turnId);
            default:
                break;
        }
        const tab = await this.resolveAgentTargetTab(sessionId, tool);
        // A Mini App page keeps the app: navigate never replaces it with another URL.
        if (tool === 'navigate' && tab.miniApp)
            throw miniAppNavigateBlockedError();
        const execute = () => this.toolRuntime.executeAgentTool({ sessionId, tabId: tab.tabId }, tool, rawArgs, signal);
        return this.runWithAgentToolScope(() => executeWithAgentExecutionGlow(tab, () => executeWithAgentCursorLease(tab, AGENT_CLICK_ACTIONS[tool] === true
            ? () => this.withAgentClickGrace(tab, execute)
            : execute, {
            hideBeforeAction: tool === 'navigate' ||
                tool === 'back' ||
                tool === 'forward' ||
                tool === 'reload' ||
                tool === 'drag' ||
                tool === 'scroll',
        })));
    }
    /**
     * Runs an Agent click on `tab`. A page the tab opens until the click
     * returns, or within the popup wait after it, is the Agent's: a
     * target=_blank page may start opening after the click returned.
     */
    async withAgentClickGrace(tab, click) {
        tab.agentClickGraceUntil = Number.POSITIVE_INFINITY;
        try {
            return await click();
        }
        finally {
            // A page opened during the click already used the grace.
            if (tab.agentClickGraceUntil !== undefined) {
                tab.agentClickGraceUntil = nowMs() + PROGRAM_POPUP_WAIT_MS;
            }
        }
    }
    /**
     * The internal `program_op` action: one page operation of a Browser program
     * (run_script on a PTC Turn), never a model action. It follows the Agent's
     * control rules like a direct action: a takeover stops it, a write needs the
     * controlled tab, a read may name any tab of the session. Tab ops take the
     * same paths as the tab actions. Every outcome is a result, never a throw.
     */
    async executeAgentProgramOp(sessionId, op, signal, context = {}) {
        const name = typeof op.op === 'string' ? op.op : 'unknown';
        // Lifting held keys or buttons must reach Browser Core even after the user took over the page.
        const lifting = name === 'keyUp' || name === 'mouseUp' || name === 'releaseInput';
        const startedAt = nowMs();
        const trustedSessionId = sessionId.trim();
        // Set once the op reached the page: a takeover then may have hit a write that landed.
        const dispatched = { write: false };
        let result;
        try {
            if (signal?.aborted)
                throw new Error('ABORTED: The Browser program was cancelled.');
            if (!trustedSessionId)
                throw new Error('Browser tool requires an active session');
            if (!lifting)
                this.pauseProgramGlowIdle(trustedSessionId);
            await this.waitForAgentPageOpens(trustedSessionId, signal);
            this.assertNoQuestionnaireHandoff(trustedSessionId, context.turnId);
            this.beginAgentBrowserCall(trustedSessionId, context);
            if (!lifting)
                this.agentControl.assertNotTakenOver(trustedSessionId);
            // A popup an earlier op opened was reported by it; one that closed itself
            // since then (its lease went back to its opener) is reported by this op.
            const returned = this.agentTabOutcomes.get(trustedSessionId)?.leaseReturnedTo;
            this.agentTabOutcomes.delete(trustedSessionId);
            if (returned !== undefined) {
                this.agentTabOutcomes.set(trustedSessionId, { leaseReturnedTo: returned });
            }
            result =
                PROGRAM_TAB_OPS[name] === true
                    ? programTabResult(name, await this.runProgramTabOp(trustedSessionId, name, op, signal, context.reveal), startedAt, op)
                    : await this.runProgramPageOp(trustedSessionId, name, op, startedAt, dispatched, signal);
            if (!lifting && this.agentControl.peekSession(trustedSessionId)?.mode === 'user') {
                result = programUserTakeoverResult(name, result, startedAt, op);
            }
        }
        catch (error) {
            // A takeover during the op aborts it; report the takeover, not the abort.
            // A write the page already received may have landed: its outcome is unknown.
            const takenOver = !lifting &&
                trustedSessionId !== '' &&
                this.agentControl.peekSession(trustedSessionId)?.mode === 'user';
            result = takenOver
                ? programUserTakeoverResult(name, dispatched.write
                    ? { step: { op: name, write: true, durationMs: nowMs() - startedAt } }
                    : undefined, startedAt, op)
                : programThrownResult(name, error, startedAt, op);
        }
        if (!trustedSessionId)
            return result;
        this.armProgramGlowIdle(trustedSessionId);
        const outcome = this.agentTabOutcomes.get(trustedSessionId);
        this.agentTabOutcomes.delete(trustedSessionId);
        const record = asRecord(result);
        if (outcome?.blockedMiniAppLink && outcome.openedTabId === undefined && record.ok === true) {
            return {
                ok: false,
                error: {
                    code: MINI_APP_LINK_BLOCKED_CODE,
                    message: MINI_APP_LINK_BLOCKED_MESSAGE,
                    retryable: false,
                },
                step: { ...asRecord(record.step), code: MINI_APP_LINK_BLOCKED_CODE },
            };
        }
        // A popup that closed itself handed the lease back to its opener.
        return outcome?.leaseReturnedTo === undefined
            ? result
            : { ...record, leaseReturnedTo: outcome.leaseReturnedTo };
    }
    /**
     * A program's tab op, as the matching tab action: `tabs` lists the same rows
     * as list_tabs (with the program's `current` names for the controlled tab),
     * `newPage` is open_tab, `selectTab` is select_tab, `closeTab` is close_tab,
     * `keep` is mark_tab, `show` is show_tab. A tab outside the session fails in
     * the program's words.
     */
    async runProgramTabOp(sessionId, name, op, signal, reveal) {
        if (name === 'newPage') {
            // A program names the page it opens; an address-bar search or a local file is not one.
            if (typeof op.url !== 'string' || !/^https?:\/\//iu.test(op.url)) {
                return {
                    success: false,
                    code: 'INVALID_OP',
                    error: 'newPage needs an absolute http(s) URL.',
                };
            }
            const url = op.url;
            return this.runWithAgentToolScope(() => this.openAgentTab(sessionId, { url }, signal));
        }
        if (name === 'tabs') {
            // browser.panel() only reads the list: resolving the current page could open a blank one.
            const currentTabId = op.current === false ? null : await this.programCurrentTabId(sessionId);
            const listed = this.listAgentTabs(sessionId);
            const rows = Array.isArray(listed.tabs) ? listed.tabs : [];
            return {
                ...listed,
                currentTabId,
                tabs: rows.map((row) => ({ ...row, current: row.controlled === true })),
            };
        }
        const keep = name === 'keep' ? readProgramKeepOp(op) : undefined;
        const tabId = keep?.tabId ?? op.tabId ?? this.agentControl.controlledTabId(sessionId);
        if (typeof tabId !== 'number' || !this.isSessionTabId(sessionId, tabId)) {
            return programTabFailure('TAB_NOT_FOUND', typeof tabId === 'number' ? tabId : null);
        }
        if (keep) {
            const marked = this.markAgentTab(sessionId, keep);
            // page.keep() speaks the program's language, not mark_tab's.
            return marked.retention === 'carryover'
                ? { ...marked, notice: PROGRAM_CARRYOVER_NOTICE }
                : marked;
        }
        if (name === 'show')
            return this.showAgentTab(sessionId, tabId, reveal, signal);
        if (name === 'selectTab')
            return this.selectAgentTab(sessionId, { tabId });
        // page.close() closes a page the Agent opened; the user's page (or a Mini
        // App the user opened) stays open. close_tab may still close it when asked.
        const record = this.agentControl.tab(tabId);
        if (record?.owner !== 'agent' || record.sessionId !== sessionId) {
            return programCloseNotOwnedFailure(tabId);
        }
        return this.closeAgentTab(sessionId, { tabId });
    }
    /**
     * The page `browser.page()` lands on: the controlled tab, else the page the
     * user has selected, else (a session without tabs) a blank Agent page that
     * takes the lease, as for a first direct action. Null only when no tab of
     * the session can be named.
     */
    async programCurrentTabId(sessionId) {
        const controlledTabId = this.agentControl.controlledTabId(sessionId);
        if (controlledTabId !== null && this.isSessionTabId(sessionId, controlledTabId)) {
            return controlledTabId;
        }
        const selectedTabId = this.sessions.get(sessionId)?.selectedTabId;
        if (typeof selectedTabId === 'number' && this.isSessionTabId(sessionId, selectedTabId)) {
            return selectedTabId;
        }
        if (this.ensuringSessionTabs.has(sessionId) || !this.sessionHasBrowserTabs(sessionId)) {
            return (await this.resolveAgentTargetTab(sessionId, 'navigate')).tabId;
        }
        return (this.resolveOrdinaryTabBySession(sessionId)?.tabId ?? this.sessionTabIds(sessionId)[0] ?? null);
    }
    /**
     * A program's page op on the tab it names, else on the tab a direct action
     * of the same kind would use. A write runs only on the controlled tab; a
     * write on another Agent page of the session takes the lease first (as
     * page.bringToFront() would), one on the user's page is refused. A click
     * that opened a page (target=_blank or window.open) reports it as the
     * program's popup; the lease follows into it as for a direct click. A fast
     * click returns before a target=_blank page starts opening, so that click
     * looks for it a little longer.
     */
    async runProgramPageOp(sessionId, name, op, startedAt, dispatched, signal) {
        const read = PROGRAM_READ_OPS[name] === true;
        const requestedTabId = programOpTabId(op);
        let tab;
        let leaseTaken = false;
        if (requestedTabId === null) {
            try {
                tab = await this.resolveAgentTargetTab(sessionId, read ? 'query' : name === 'goto' ? 'navigate' : name);
            }
            catch (error) {
                if (asRecord(error).code === 'TAB_NOT_CONTROLLED') {
                    throw programTabNotControlledError(null);
                }
                throw error;
            }
        }
        else {
            // Refuse before resuming a sleeping page or invoking any page operation.
            if (!this.isSessionTabId(sessionId, requestedTabId)) {
                return programTabResult(name, programTabFailure('TAB_NOT_FOUND', requestedTabId), startedAt, op);
            }
            if (!read && this.agentControl.controlledTabId(sessionId) !== requestedTabId) {
                const record = this.agentControl.tab(requestedTabId);
                // A page the user has used this turn is theirs to keep working in.
                if (record?.owner !== 'agent' ||
                    record.sessionId !== sessionId ||
                    record.userTouched === true) {
                    throw programTabNotControlledError(requestedTabId);
                }
                // The Agent's own page (also one kept from an earlier turn): writing it selects it.
                this.selectAgentTab(sessionId, { tabId: requestedTabId });
                leaseTaken = true;
            }
            tab = await this.programOpTab(sessionId, requestedTabId);
            if (!tab) {
                return programTabResult(name, programTabFailure('TAB_NOT_FOUND', requestedTabId), startedAt, op);
            }
        }
        const target = tab;
        // A Mini App page keeps the app: goto never replaces it with another URL.
        if (name === 'goto' && target.miniApp)
            throw miniAppNavigateBlockedError();
        const liftingUnderUser = (name === 'keyUp' || name === 'mouseUp' || name === 'releaseInput') &&
            this.agentControl.peekSession(sessionId)?.mode === 'user';
        if (liftingUnderUser) {
            return this.runWithAgentToolScope(() => this.toolRuntime.executeAgentProgramOp(target, op, signal));
        }
        await this.holdProgramGlow(sessionId, target);
        const execute = () => {
            dispatched.write = !read;
            return this.toolRuntime.executeAgentProgramOp(target, op, signal);
        };
        const ran = await this.runWithAgentToolScope(() => executeWithAgentExecutionGlow(target, () => executeWithAgentCursorLease(target, AGENT_CLICK_ACTIONS[name] === true
            ? () => this.withAgentClickGrace(target, execute)
            : execute, {
            hideBeforeAction: name === 'goto' || name === 'back' || name === 'reload' || name === 'mouseWheel',
        })));
        const result = leaseTaken ? { ...asRecord(ran), leaseTaken: true } : ran;
        // mouse.click / mouse.dblclick (one mouseClick op) open popups like a click
        // does, without its opensNewTab hint: only the pages already opening are awaited.
        if (name !== 'click' && name !== 'dblclick' && name !== 'mouseClick')
            return result;
        const readPopup = async () => {
            await this.waitForAgentPageOpens(sessionId, signal);
            const outcome = this.agentTabOutcomes.get(sessionId);
            return outcome?.openedTabId ?? (outcome?.blockedMiniAppLink ? 'blocked' : undefined);
        };
        let popup = await readPopup();
        const record = asRecord(result);
        if (popup === undefined && record.opensNewTab === true) {
            const deadline = nowMs() + PROGRAM_POPUP_WAIT_MS;
            while (popup === undefined && !signal?.aborted && nowMs() < deadline) {
                await sleep(PROGRAM_POPUP_POLL_MS);
                popup = await readPopup();
            }
        }
        return typeof popup === 'number' ? { ...record, tabId: popup, openedInNewTab: true } : result;
    }
    /** The program's glow moves to `tab` and stays on between its ops. */
    async holdProgramGlow(sessionId, tab) {
        const held = this.programGlows.get(sessionId);
        if (held?.tab === tab)
            return;
        if (held)
            this.releaseProgramGlow(sessionId);
        this.programGlows.set(sessionId, { tab });
        await holdAgentProgramGlow(tab);
    }
    releaseProgramGlow(sessionId) {
        const held = this.programGlows.get(sessionId);
        if (!held)
            return;
        clearTimeout(held.idleTimer);
        this.programGlows.delete(sessionId);
        if (this.tabs.get(held.tab.tabId) === held.tab)
            void releaseAgentProgramGlow(held.tab);
        else
            held.tab.agentProgramGlow = false;
    }
    /** An op of the program starts: its glow does not lapse while the op runs. */
    pauseProgramGlowIdle(sessionId) {
        const held = this.programGlows.get(sessionId);
        if (!held?.idleTimer)
            return;
        clearTimeout(held.idleTimer);
        delete held.idleTimer;
    }
    /** An op of the program ended: without a next op its glow lapses (see PROGRAM_GLOW_IDLE_MS). */
    armProgramGlowIdle(sessionId) {
        const held = this.programGlows.get(sessionId);
        if (!held)
            return;
        clearTimeout(held.idleTimer);
        held.idleTimer = setTimeout(() => this.releaseProgramGlow(sessionId), this.runningPrograms.has(sessionId) ? RUNNING_PROGRAM_GLOW_IDLE_MS : PROGRAM_GLOW_IDLE_MS);
        held.idleTimer.unref?.();
    }
    isSessionTabId(sessionId, tabId) {
        const live = this.tabs.get(tabId);
        if (live?.sessionId === sessionId && !this.isUncommittedMiniAppTab(live))
            return true;
        return this.pagelessTabs.get(tabId)?.sessionId === sessionId;
    }
    /**
     * A tab of the session a program op names, resumed if it sleeps (a sleeping
     * Mini App fails with MINIAPP_TAB_ASLEEP); null when it is not one.
     */
    async programOpTab(sessionId, tabId) {
        const live = this.tabs.get(tabId);
        if (live?.sessionId === sessionId)
            return live;
        const pageless = this.pagelessTabs.get(tabId);
        if (pageless?.sessionId !== sessionId)
            return null;
        if (pageless.kind === 'miniapp') {
            throw new Error('MINIAPP_TAB_ASLEEP: This Mini App tab is asleep; reopen it with open_tab { miniAppId }');
        }
        return this.requireResumedTab(tabId, sessionId);
    }
    /**
     * The tab an action runs on. Writes need the controlled tab; reads fall back
     * to the user's current page. Without any tab the session gets a blank Agent
     * page, and navigate may claim a blank selected page.
     */
    async resolveAgentTargetTab(sessionId, tool) {
        const controlledTabId = this.agentControl.controlledTabId(sessionId);
        if (controlledTabId !== null) {
            const live = this.tabs.get(controlledTabId);
            if (live?.sessionId === sessionId)
                return live;
            const pageless = this.pagelessTabs.get(controlledTabId);
            if (pageless?.sessionId === sessionId) {
                if (pageless.kind === 'miniapp') {
                    throw new Error('MINIAPP_TAB_ASLEEP: The controlled Mini App tab is asleep; reopen it with open_tab { miniAppId }');
                }
                return this.requireResumedTab(controlledTabId, sessionId);
            }
            this.agentControl.releaseLease(sessionId);
        }
        const isRead = AGENT_READ_ACTIONS[tool] === true;
        const pending = this.ensuringSessionTabs.get(sessionId);
        if (pending) {
            const tab = await pending;
            if (!isRead)
                this.agentControl.grantLease(sessionId, tab.tabId);
            return tab;
        }
        const selected = this.resolveSelectedTabBySession(sessionId);
        if (isRead) {
            if (selected)
                return selected;
            const selectedTabId = this.sessions.get(sessionId)?.selectedTabId;
            if (typeof selectedTabId === 'number' &&
                this.pagelessTabs.get(selectedTabId)?.sessionId === sessionId) {
                return this.requireResumedTab(selectedTabId, sessionId);
            }
        }
        if (!this.sessionHasBrowserTabs(sessionId)) {
            const created = await this.ensureSessionTabCreation(sessionId, () => this.openTab({
                active: false,
                bounds: OFFSCREEN_BOUNDS,
                sessionId,
                selectInSession: true,
            }));
            this.registerAgentTab(created);
            this.agentControl.grantLease(sessionId, created.tabId);
            return created;
        }
        if (isRead) {
            const ordinary = this.resolveOrdinaryTabBySession(sessionId);
            if (ordinary)
                return ordinary;
        }
        if (tool === 'navigate' &&
            selected &&
            !selected.miniApp &&
            !hasLoadedBrowserPage(selected.url)) {
            // A blank page the user left open is the natural target of a first navigate.
            this.agentControl.grantLease(sessionId, selected.tabId);
            return selected;
        }
        throw tabNotControlledError();
    }
    sessionHasBrowserTabs(sessionId) {
        if ((this.sessions.get(sessionId)?.tabIds.length ?? 0) > 0)
            return true;
        for (const tab of this.tabs.values()) {
            if (tab.sessionId === sessionId && !this.isUncommittedMiniAppTab(tab))
                return true;
        }
        for (const record of this.pagelessTabs.values()) {
            if (record.sessionId === sessionId)
                return true;
        }
        return false;
    }
    /** Session tabs in panel order, live and pageless. */
    sessionTabIds(sessionId) {
        const ordered = [...(this.sessions.get(sessionId)?.tabIds ?? [])];
        for (const tab of this.tabs.values()) {
            if (tab.sessionId === sessionId &&
                !this.isUncommittedMiniAppTab(tab) &&
                !ordered.includes(tab.tabId)) {
                ordered.push(tab.tabId);
            }
        }
        for (const record of this.pagelessTabs.values()) {
            if (record.sessionId === sessionId && !ordered.includes(record.tabId)) {
                ordered.push(record.tabId);
            }
        }
        return ordered;
    }
    isMiniAppTabId(tabId) {
        return (Boolean(this.tabs.get(tabId)?.miniApp) || this.pagelessTabs.get(tabId)?.kind === 'miniapp');
    }
    registerAgentTab(tab, openerTabId) {
        if (typeof tab.sessionId !== 'string')
            return;
        this.agentControl.registerTab(tab.sessionId, tab.tabId, 'agent', {
            ...(openerTabId !== undefined ? { openerTabId } : {}),
        });
        if (tab.persistentTabId && !this.agentControl.isEphemeral(tab.sessionId)) {
            this.registry.setTabOwner(tab.sessionId, tab.persistentTabId, 'agent');
        }
    }
    persistTabOwner(sessionId, tabId, owner) {
        if (this.agentControl.isEphemeral(sessionId))
            return;
        const persistentTabId = this.tabs.get(tabId)?.persistentTabId ?? this.suspendedBrowserTab(tabId)?.persistentTabId;
        if (typeof persistentTabId === 'string') {
            this.registry.setTabOwner(sessionId, persistentTabId, owner);
        }
    }
    requireSessionTabId(sessionId, rawArgs) {
        const tabId = rawArgs.tabId;
        if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId)) {
            throw new Error('tabId is required; call list_tabs to get tab IDs');
        }
        const live = this.tabs.get(tabId);
        if (live?.sessionId === sessionId && !this.isUncommittedMiniAppTab(live))
            return tabId;
        if (this.pagelessTabs.get(tabId)?.sessionId === sessionId)
            return tabId;
        throw new Error(`TAB_NOT_FOUND: Tab ${tabId} is not open in this session; call list_tabs`);
    }
    describeAgentTab(sessionId, tabId) {
        const live = this.tabs.get(tabId);
        const pageless = this.pagelessTabs.get(tabId);
        if (live)
            this.refreshTabState(live);
        const isMiniApp = this.isMiniAppTabId(tabId);
        const record = this.agentControl.tab(tabId);
        const owner = this.agentControl.ownerOf(tabId);
        const visibleTabId = this.sessions.get(sessionId)?.visibleTabId ?? null;
        const controlledTabId = this.agentControl.controlledTabId(sessionId);
        const entry = { tabId };
        if (isMiniApp) {
            const miniApp = live?.miniApp?.miniApp ?? (pageless?.kind === 'miniapp' ? pageless.miniApp : undefined);
            entry.surfaceKind = 'miniapp';
            if (miniApp)
                entry.title = miniApp.displayName;
        }
        else {
            entry.surfaceKind = 'web';
            entry.url = live?.url ?? (pageless?.kind === 'browser' ? pageless.url : '');
            entry.title = live?.title ?? (pageless?.kind === 'browser' ? pageless.title : '');
            entry.owner = owner;
            if (owner === 'agent')
                entry.retention = record?.retention ?? 'temporary';
        }
        if (tabId === controlledTabId)
            entry.controlled = true;
        if (tabId === visibleTabId)
            entry.visible = true;
        if (!live)
            entry.asleep = true;
        if (record?.takenOverAt !== undefined &&
            record.takenOverTurnId !== this.agentControl.peekSession(sessionId)?.turnId) {
            entry.takenOverLastTurn = true;
        }
        return entry;
    }
    /**
     * This chat's tabs for the turn context the renderer sends as a turn starts,
     * so the model sees them without calling list_tabs. Read-only.
     */
    describeTabsForTurn(sessionId) {
        if (!sessionId.trim() || this.agentControl.isEphemeral(sessionId))
            return [];
        return this.sessionTabIds(sessionId).map((tabId) => {
            const { controlled: _controlled, takenOverLastTurn: _takenOver, ...entry } = this.describeAgentTab(sessionId, tabId);
            return entry;
        });
    }
    listAgentTabs(sessionId) {
        const tabs = this.sessionTabIds(sessionId).map((tabId) => this.describeAgentTab(sessionId, tabId));
        const takenOver = tabs.some((tab) => tab.takenOverLastTurn === true);
        return {
            success: true,
            tabs,
            controlledTabId: this.agentControl.controlledTabId(sessionId),
            visibleTabId: this.sessions.get(sessionId)?.visibleTabId ?? null,
            panelVisible: this.isBrowserPanelVisible(sessionId),
            ...(takenOver
                ? {
                    notice: 'The user took over a tab last turn; its content may have changed. Inspect it again before acting.',
                }
                : {}),
        };
    }
    selectAgentTab(sessionId, rawArgs) {
        const tabId = this.requireSessionTabId(sessionId, rawArgs);
        if (this.pagelessTabs.get(tabId)?.kind === 'miniapp') {
            throw new Error('MINIAPP_TAB_ASLEEP: This Mini App tab is asleep; reopen it with open_tab { miniAppId }');
        }
        const previousTabId = this.agentControl.controlledTabId(sessionId);
        const entry = this.describeAgentTab(sessionId, tabId);
        this.agentControl.grantLease(sessionId, tabId, { bumpRevision: true });
        this.agentControl.consumeTakenOver(tabId);
        // The renderer may reveal the Agent page only while the panel shows nothing else.
        const session = this.sessions.get(sessionId);
        if (session && session.selectedTabId !== tabId)
            session.agentTabId = tabId;
        const notices = [];
        if (entry.takenOverLastTurn === true) {
            notices.push('The user took over this tab last turn; inspect it before acting.');
        }
        if (entry.surfaceKind === 'web' && entry.owner === 'user') {
            notices.push("This is the user's tab: navigate replaces its page. Use open_tab for other URLs unless the user asked to change this page.");
        }
        return {
            success: true,
            ...entry,
            controlled: true,
            previousTabId,
            controlledTabId: tabId,
            visibleTabId: session?.visibleTabId ?? null,
            panelVisible: this.isBrowserPanelVisible(sessionId),
            ...(notices.length > 0 ? { notice: notices.join(' ') } : {}),
        };
    }
    /** Whether the user can see this chat's Browser: one of its pages is shown in the panel. */
    isBrowserPanelVisible(sessionId) {
        const visibleTabId = this.sessions.get(sessionId)?.visibleTabId;
        return typeof visibleTabId === 'number' && this.tabs.get(visibleTabId)?.sessionId === sessionId;
    }
    resolveShowTabId(sessionId, rawArgs) {
        if (rawArgs.tabId !== undefined)
            return this.requireSessionTabId(sessionId, rawArgs);
        const controlledTabId = this.agentControl.controlledTabId(sessionId);
        if (controlledTabId === null) {
            throw new Error('TAB_NOT_CONTROLLED: No tab is under Agent control; pass show_tab { tabId } from list_tabs.');
        }
        return controlledTabId;
    }
    /**
     * Shows a page of this session to the user: it becomes the selected tab and
     * the renderer opens the Browser panel when this chat is on screen. Control
     * and turn-end retention do not change.
     */
    async showAgentTab(sessionId, tabId, reveal, signal) {
        if (this.agentControl.isEphemeral(sessionId)) {
            throw new Error("SUBAGENT_BROWSER_PRIVATE: A sub-Agent's Browser is private and cannot be shown");
        }
        const pageless = this.pagelessTabs.get(tabId);
        if (pageless?.kind === 'miniapp') {
            throw new Error('MINIAPP_TAB_ASLEEP: This Mini App tab is asleep; reopen it with open_tab { miniAppId }');
        }
        const session = this.getOrCreateSession(sessionId);
        const live = this.tabs.get(tabId);
        if (live) {
            this.markTabSessionSelected(live, true);
        }
        else if (pageless) {
            session.selectedTabId = tabId;
            this.registry.selectTab(sessionId, pageless.persistentTabId);
        }
        // The renderer reveals the selected Agent target when it opens the panel.
        session.agentTabId = tabId;
        session.agentRevealTabId = tabId;
        this.notePendingReveal(sessionId, tabId);
        reveal?.();
        const shown = await this.waitForVisibleTab(sessionId, tabId, signal);
        const pending = !shown && this.sessions.get(sessionId)?.pendingRevealTabId === tabId;
        return {
            success: true,
            ...this.describeAgentTab(sessionId, tabId),
            shown,
            ...(pending ? { pending: true } : {}),
            panelVisible: this.isBrowserPanelVisible(sessionId),
            visibleTabId: this.sessions.get(sessionId)?.visibleTabId ?? null,
            ...(shown
                ? {}
                : {
                    notice: pending
                        ? 'The user is not viewing this chat or the Browser panel could not open; the page opens when they come back to this chat. It stays ready in the background; do not show it again.'
                        : 'The page was not shown. It stays ready in the background.',
                }),
        };
    }
    /** Remembers the page to show when the user comes back to this chat (newest request wins). */
    notePendingReveal(sessionId, tabId) {
        // A sub-Agent's Browser is never shown to the user.
        if (this.agentControl.isEphemeral(sessionId))
            return;
        const session = this.sessions.get(sessionId);
        if (!session || session.visibleTabId === tabId)
            return;
        session.pendingRevealTabId = tabId;
    }
    /**
     * The renderer shows this chat's Browser again: hands over the page the
     * Agent asked to show while the user was elsewhere. `peek` leaves the
     * request in place, so a renderer that gives up (the user left the chat
     * again before it could show the page) loses nothing; it forgets the request
     * with a second call naming the `tabId` it handled (a newer request stays).
     * A page that is gone, or already on screen, is not shown again.
     */
    consumePendingReveal(sessionId, options = {}) {
        const session = this.sessions.get(sessionId);
        const tabId = session?.pendingRevealTabId;
        if (!session || typeof tabId !== 'number')
            return null;
        if (options.tabId !== undefined && options.tabId !== tabId)
            return null;
        if (session.visibleTabId === tabId) {
            session.pendingRevealTabId = null;
            return null;
        }
        if (!options.peek)
            session.pendingRevealTabId = null;
        const live = this.tabs.get(tabId);
        const pageless = this.pagelessTabs.get(tabId);
        if (live?.sessionId !== sessionId && pageless?.sessionId !== sessionId)
            return null;
        return { tabId, kind: this.isMiniAppTabId(tabId) ? 'miniapp' : 'web' };
    }
    async waitForVisibleTab(sessionId, tabId, signal) {
        const deadline = nowMs() + SHOW_TAB_TIMEOUT_MS;
        for (;;) {
            if (this.sessions.get(sessionId)?.visibleTabId === tabId)
                return true;
            if (signal?.aborted || nowMs() >= deadline)
                return false;
            await new Promise((resolve) => setTimeout(resolve, SHOW_TAB_POLL_MS));
        }
    }
    /**
     * release_tab: the model hands the controlled page to the user for a step
     * only they can do (sign-in, verification). The user's input is no longer
     * blocked and does not take the page over; an Agent page stays through this
     * turn end. The Agent selects the tab again before writing it.
     */
    releaseAgentTab(sessionId, rawArgs, turnId) {
        if (this.agentControl.isEphemeral(sessionId)) {
            throw new Error("SUBAGENT_BROWSER_PRIVATE: A sub-Agent's Browser is private; the user cannot act in it");
        }
        const requested = rawArgs.tabId === undefined ? undefined : this.requireSessionTabId(sessionId, rawArgs);
        const released = this.agentControl.releaseControl(sessionId, requested);
        if (released === null) {
            return {
                success: true,
                releasedControl: false,
                controlledTabId: null,
                notice: 'No tab was under your control; nothing changed.',
            };
        }
        const tab = this.tabs.get(released);
        const browserHandoffId = turnId && tab && !tab.miniApp && !tab.detachedWindow ? randomUUID() : undefined;
        if (browserHandoffId && turnId && tab) {
            this.questionnaireHandoffs.set(sessionId, { turnId, tab, id: browserHandoffId });
        }
        return {
            success: true,
            ...this.describeAgentTab(sessionId, released),
            ...(browserHandoffId ? { browserHandoffId } : {}),
            releasedControl: true,
            controlledTabId: null,
            notice: 'The user can now act in this page. Before writing it again, select_tab it and inspect it: the user may have changed it.',
        };
    }
    updateQuestionnaireHandoff(sessionId, turnId, action, { handoffId, requestId }) {
        const handoff = this.questionnaireHandoffs.get(sessionId);
        if (!handoff ||
            handoff.turnId !== turnId ||
            handoff.id !== handoffId ||
            typeof requestId !== 'string' ||
            !requestId)
            return false;
        if (action === 'finish_handoff') {
            if (handoff.requestId !== requestId)
                return false;
            this.questionnaireHandoffs.delete(sessionId);
            return true;
        }
        if (handoff.requestId ||
            handoff.tab.sessionId !== sessionId ||
            this.tabs.get(handoff.tab.tabId) !== handoff.tab ||
            handoff.tab.detachedWindow ||
            this.agentControl.controlledTabId(sessionId) !== null ||
            (handoff.tab.operationCount ?? 0) > 0)
            return false;
        handoff.requestId = requestId;
        return true;
    }
    describeQuestionnaireHandoff(sessionId) {
        const handoff = this.questionnaireHandoffs.get(sessionId);
        if (!handoff?.requestId)
            return undefined;
        const { tab, requestId } = handoff;
        return {
            requestId,
            tabId: tab.tabId,
            available: this.tabs.get(tab.tabId) === tab && tab.sessionId === sessionId && !tab.detachedWindow,
        };
    }
    assertNoQuestionnaireHandoff(sessionId, turnId) {
        const handoff = this.questionnaireHandoffs.get(sessionId);
        if (handoff?.requestId && (!turnId || handoff.turnId === turnId)) {
            throw new Error('BROWSER_HANDOFF_PENDING: Wait for the user to finish the pending question.');
        }
        if (handoff)
            this.questionnaireHandoffs.delete(sessionId);
    }
    markAgentTab(sessionId, rawArgs) {
        if (this.agentControl.isEphemeral(sessionId)) {
            throw new Error("SUBAGENT_TAB_NOT_RETAINABLE: A sub-Agent's pages close when it ends and cannot be kept");
        }
        const tabId = this.requireSessionTabId(sessionId, rawArgs);
        const retention = rawArgs.retention;
        if (retention !== 'carryover' && retention !== 'deliverable') {
            throw new Error('retention must be "carryover" or "deliverable"');
        }
        if (this.isMiniAppTabId(tabId)) {
            return {
                success: true,
                tabId,
                surfaceKind: 'miniapp',
                notice: 'Mini App tabs never close at turn end; no mark is needed.',
            };
        }
        if (this.agentControl.ownerOf(tabId) === 'user') {
            return {
                success: true,
                tabId,
                owner: 'user',
                notice: "This is the user's tab; it never closes at turn end. No mark is needed.",
            };
        }
        if (retention === 'deliverable') {
            // Delivered pages belong to the user at once, so a crash cannot lose them.
            this.agentControl.promoteToUser(tabId);
            this.persistTabOwner(sessionId, tabId, 'user');
            return { success: true, tabId, owner: 'user', retention: 'deliverable' };
        }
        this.agentControl.setRetention(tabId, 'carryover');
        return {
            success: true,
            tabId,
            owner: 'agent',
            retention: 'carryover',
            notice: CARRYOVER_NOTICE,
        };
    }
    async closeAgentTab(sessionId, rawArgs) {
        const tabId = this.requireSessionTabId(sessionId, rawArgs);
        const wasControlled = this.agentControl.controlledTabId(sessionId) === tabId;
        if (this.isMiniAppTabId(tabId))
            return this.closeAgentMiniAppTab(sessionId, tabId);
        this.closeTabsAsAgent(sessionId, [tabId]);
        const releasedControl = wasControlled;
        return {
            success: true,
            closedTabIds: [tabId],
            releasedControl,
            controlledTabId: this.agentControl.controlledTabId(sessionId),
            ...(releasedControl
                ? {
                    notice: 'The controlled tab is closed. Call select_tab or open_tab before the next page-changing action.',
                }
                : {}),
        };
    }
    /** Same path as the user closing a Mini App tab, without the confirmation. */
    async closeAgentMiniAppTab(sessionId, tabId) {
        const live = this.tabs.get(tabId);
        const pageless = this.pagelessTabs.get(tabId);
        const pluginId = live?.miniApp?.miniApp.pluginId ??
            (pageless?.kind === 'miniapp' ? pageless.miniApp.pluginId : undefined);
        if (!pluginId)
            throw new Error(`TAB_NOT_FOUND: Tab ${tabId} is not a Mini App tab`);
        const { readRunningMiniAppCredential } = await import('./miniapp-surface');
        const running = (await readRunningMiniAppCredential(pluginId)) !== undefined;
        if (!running) {
            this.closeTabsAsAgent(sessionId, [tabId]);
            return {
                success: true,
                closedTabIds: [tabId],
                stoppedApp: false,
                otherSessionsAffected: false,
                controlledTabId: this.agentControl.controlledTabId(sessionId),
            };
        }
        const affected = this.prepareMiniAppClose(pluginId, 'agent', sessionId);
        const { closeMiniApp } = await import('../../ipc/miniApp.ipc');
        const closed = await closeMiniApp({ sessionId, pluginId }, { closedBy: 'agent' });
        if (!closed.success) {
            for (const id of affected.tabIds)
                this.agentClosingTabIds.delete(id);
            throw new Error('MINIAPP_UNAVAILABLE: Mini App could not be closed');
        }
        return {
            success: true,
            closedTabIds: closed.closedTabIds ?? affected.tabIds,
            stoppedApp: true,
            otherSessionsAffected: affected.otherSessions,
            controlledTabId: this.agentControl.controlledTabId(sessionId),
        };
    }
    /**
     * Before every page of a Mini App closes (it stops the app in all sessions):
     * no close of a Mini App page counts as a takeover; the user's close only
     * ends the Agent's lease on it.
     */
    prepareMiniAppClose(pluginId, closedBy, sessionId) {
        const tabIds = [];
        let otherSessions = false;
        const consider = (tabId, tabSessionId) => {
            tabIds.push(tabId);
            if (typeof tabSessionId === 'string' && tabSessionId !== sessionId)
                otherSessions = true;
            if (closedBy === 'agent' || tabSessionId !== sessionId) {
                this.agentClosingTabIds.add(tabId);
            }
            else if (typeof tabSessionId === 'string') {
                // Mini App pages are never taken over: the user's close only ends the lease.
                this.userClosingTabIds.add(tabId);
            }
        };
        for (const tab of this.tabs.values()) {
            if (tab.miniApp?.miniApp.pluginId === pluginId)
                consider(tab.tabId, tab.sessionId);
        }
        for (const record of this.pagelessTabs.values()) {
            if (record.kind === 'miniapp' && record.miniApp.pluginId === pluginId) {
                consider(record.tabId, record.sessionId);
            }
        }
        return { tabIds, otherSessions };
    }
    /** Closes tabs on the Agent's behalf: never a takeover, never a lease hand-back. */
    closeTabsAsAgent(sessionId, tabIds) {
        for (const tabId of tabIds) {
            this.agentClosingTabIds.add(tabId);
            try {
                this.destroy({ sessionId, tabId });
            }
            finally {
                this.agentClosingTabIds.delete(tabId);
            }
        }
    }
    /**
     * The Agent's `miniapp.open` in `turnId` opened this Mini App page: that turn
     * now controls it, as with open_tab { miniAppId }. A taken-over turn gets nothing.
     */
    grantAgentMiniAppControl(sessionId, turnId, tabId) {
        const tab = this.tabs.get(tabId);
        if (!tab?.miniApp || tab.sessionId !== sessionId)
            return;
        this.beginAgentBrowserCall(sessionId, { turnId });
        if (this.agentControl.peekSession(sessionId)?.mode === 'user')
            return;
        this.agentControl.grantLease(sessionId, tabId);
    }
    handleAgentLifecycle(event) {
        const sessionId = event.sessionId.trim();
        if (!sessionId)
            return;
        if (event.type === 'program_start') {
            // The glow comes on with the program's first page op and stays on until its end.
            this.runningPrograms.add(sessionId);
            return;
        }
        this.runningPrograms.delete(sessionId);
        this.releaseProgramGlow(sessionId);
        if (event.type === 'program_end')
            return;
        if (event.ephemeral === true || this.agentControl.isEphemeral(sessionId)) {
            // A sub-Agent's Browser ends with it, including pages it marked. Its Mini App
            // pages stay: closing one would stop the app for every session.
            const tabIds = this.sessionTabIds(sessionId).filter((tabId) => !this.isMiniAppTabId(tabId));
            if (tabIds.length > 0)
                this.closeTabsAsAgent(sessionId, tabIds);
            this.agentControl.dropSession(sessionId);
            return;
        }
        if (!this.agentControl.peekSession(sessionId))
            return;
        this.finalizeAgentTurn(sessionId, event.turnId);
    }
    /** Turn end: release the lease, hand touched or delivered pages to the user, close the rest. */
    finalizeAgentTurn(sessionId, turnId) {
        if (turnId && this.questionnaireHandoffs.get(sessionId)?.turnId === turnId) {
            this.questionnaireHandoffs.delete(sessionId);
        }
        // Nothing the turn's pages did is reported to the next turn.
        this.agentTabOutcomes.delete(sessionId);
        // A turn that ends leaves no Agent cursor on any page it kept.
        for (const tabId of this.sessionTabIds(sessionId)) {
            const tab = this.tabs.get(tabId);
            if (tab)
                void tab.controller.hideAgentCursor?.();
        }
        const outcome = this.agentControl.finalizeTurn(sessionId, turnId, {
            visibleTabId: this.sessions.get(sessionId)?.visibleTabId ?? null,
            isMiniApp: (tabId) => this.isMiniAppTabId(tabId),
            sessionTabIds: this.sessionTabIds(sessionId),
        });
        for (const tabId of outcome.promoteToUser)
            this.persistTabOwner(sessionId, tabId, 'user');
        if (outcome.close.length > 0) {
            logger.info({
                msg: '[EmbeddedBrowser] closing temporary Agent tabs at turn end',
                sessionId,
                count: outcome.close.length,
            });
            this.closeTabsAsAgent(sessionId, outcome.close);
        }
    }
    /** The user pressed "take over" on the tab the Agent controls, or navigated it from the panel. */
    takeOverAgentControl(sessionId, tabId, reason = 'button') {
        if (this.isMiniAppTabId(tabId)) {
            return { success: false, error: 'Mini App tabs are not taken over' };
        }
        const taken = this.agentControl.takeover(sessionId, tabId, reason, nowMs());
        if (!taken)
            return { success: false, error: 'Agent is not controlling this tab' };
        this.persistTabOwner(sessionId, tabId, 'user');
        const tab = this.tabs.get(tabId);
        if (tab) {
            this.abortTabOperations(tab, 'user-takeover');
            this.noteUserBrowserTakeover(tab);
            void tab.controller.hideAgentCursor?.();
        }
        return { success: true, tabId };
    }
    notifyAgentControlChanged(sessionId, snapshot) {
        this.syncUserScrollGuards();
        // The Agent cursor stays parked between actions on the page it works on.
        // Once control moves to another page or ends, that page keeps no cursor.
        const previousTabId = this.lastControlledTabIdBySession.get(sessionId);
        if (previousTabId !== undefined && previousTabId !== snapshot.controlledTabId) {
            const previous = this.tabs.get(previousTabId);
            if (previous)
                void previous.controller.hideAgentCursor?.();
        }
        if (snapshot.controlledTabId === null)
            this.lastControlledTabIdBySession.delete(sessionId);
        else
            this.lastControlledTabIdBySession.set(sessionId, snapshot.controlledTabId);
        if (this.agentControl.isEphemeral(sessionId))
            return;
        const renderer = this.getHostRenderer();
        renderer?.send(IPC_CHANNELS.EMBEDDED_BROWSER_CONTROL_CHANGED, {
            sessionId,
            mode: snapshot.mode,
            controlledTabId: snapshot.controlledTabId,
        });
    }
    /**
     * A tab left its session for good. A popup that closed itself while the
     * Agent controlled it hands control back to the page that opened it.
     */
    forgetAgentTab(tabId) {
        const closedBy = this.agentClosingTabIds.has(tabId)
            ? 'agent'
            : this.userClosingTabIds.has(tabId)
                ? 'user'
                : undefined;
        this.agentClosingTabIds.delete(tabId);
        this.userClosingTabIds.delete(tabId);
        this.inputBlockedNotifiedAt.delete(tabId);
        const forgotten = this.agentControl.forgetTab(tabId, {
            ...(closedBy ? { closedBy } : {}),
            isAlive: (candidate, sessionId) => this.isSessionTabId(sessionId, candidate),
        });
        // The popup is gone: report the return only, never the closed page as the new target.
        if (forgotten.sessionId && forgotten.leaseReturnedTo !== undefined) {
            this.agentTabOutcomes.set(forgotten.sessionId, {
                leaseReturnedTo: forgotten.leaseReturnedTo,
            });
        }
    }
    /**
     * User input on a page. On the tab the Agent controls it is blocked (the
     * host control surface offers the take-over); elsewhere it marks the page as
     * used by the user so turn end keeps it. Agent-injected input passes.
     */
    handleUserPageInput(tab, wc, event, meaningful, externalLinkGesture) {
        if (isAgentInputActive(wc))
            return;
        if (this.blocksUserInput(tab)) {
            event.preventDefault();
            if (meaningful)
                this.notifyUserInputBlocked(tab);
            return;
        }
        if (externalLinkGesture && tab.miniApp) {
            tab.externalLinkGesture = {
                at: nowMs(),
                navigationGeneration: tab.navigationGeneration,
                webContents: wc,
            };
        }
        if (!meaningful)
            return;
        this.agentControl.noteUserTouched(tab.tabId);
        // A shared Mini App page: a page this input opens is the user's, not the
        // late popup of an Agent click a moment before.
        delete tab.agentClickGraceUntil;
    }
    /** Scrolling follows the input block: Electron's input hooks never see the wheel. */
    syncUserScrollGuards() {
        for (const tab of this.tabs.values())
            this.syncUserScrollGuard(tab);
    }
    syncUserScrollGuard(tab, options = {}) {
        const wc = this.getWebContents(tab);
        if (!wc)
            return;
        const blocked = this.blocksUserInput(tab);
        browserGuestRegistry.setAgentControlled(wc, blocked);
        if (blocked === isUserScrollGuarded(wc) && !(blocked && options.reinstall))
            return;
        void setUserScrollGuard(wc, blocked).catch(() => undefined);
    }
    /** "Take over" pressed on the host control surface covering a webview page. */
    takeOverWebviewGuest(guest) {
        for (const tab of this.tabs.values()) {
            if (this.getWebContents(tab) !== guest)
                continue;
            if (typeof tab.sessionId === 'string' && this.blocksUserInput(tab)) {
                this.takeOverAgentControl(tab.sessionId, tab.tabId);
            }
            return;
        }
    }
    /**
     * The Agent-controlled web page refuses user input until the user takes it
     * over. Mini App pages stay usable: the user and the Agent share them.
     */
    blocksUserInput(tab) {
        return !tab.miniApp && this.agentControl.shouldBlockUserInput(tab.tabId);
    }
    /** Closing the web page the Agent controls is a takeover; a Mini App page only ends the lease. */
    takeOverOnUserClose(sessionId, tabId) {
        if (this.isMiniAppTabId(tabId))
            return;
        this.agentControl.takeover(sessionId, tabId, 'close', nowMs());
    }
    /**
     * The user acts on a page from the panel: address bar, back, forward,
     * reload, find, zoom, device preview, screenshot. On the web page the Agent
     * controls this takes it over first, as in Kimi Code; elsewhere it marks the
     * page as used by the user.
     */
    takeOverOnUserPageAction(tab) {
        if (this.blocksUserInput(tab) && typeof tab.sessionId === 'string') {
            this.takeOverAgentControl(tab.sessionId, tab.tabId, 'navigation');
            return;
        }
        this.agentControl.noteUserTouched(tab.tabId);
    }
    /** A user screenshot from the panel counts as acting on the page (Kimi Code does the same). */
    takeOverForUserScreenshot(target) {
        try {
            const tab = this.resolveBrowserTab(target, { allowLegacyActive: true });
            if (tab)
                this.takeOverOnUserPageAction(tab);
        }
        catch {
            // The screenshot reports the unresolved target.
        }
    }
    /** Clearing Browser data affects every page: take over each page the Agent controls. */
    takeOverAllAgentControl() {
        for (const tab of this.tabs.values()) {
            if (typeof tab.sessionId === 'string' && this.blocksUserInput(tab)) {
                this.takeOverAgentControl(tab.sessionId, tab.tabId, 'navigation');
            }
        }
    }
    /** True (and the user is told) when a shortcut typed into the Agent-controlled page is blocked. */
    blockPageShortcutOnControlledTab(tab) {
        if (!this.blocksUserInput(tab)) {
            this.agentControl.noteUserTouched(tab.tabId);
            return false;
        }
        this.notifyUserInputBlocked(tab);
        return true;
    }
    notifyUserInputBlocked(tab) {
        if (typeof tab.sessionId !== 'string')
            return;
        const now = nowMs();
        const last = this.inputBlockedNotifiedAt.get(tab.tabId) ?? 0;
        if (now - last < INPUT_BLOCKED_NOTICE_INTERVAL_MS)
            return;
        this.inputBlockedNotifiedAt.set(tab.tabId, now);
        this.getHostRenderer()?.send(IPC_CHANNELS.EMBEDDED_BROWSER_INPUT_BLOCKED, {
            sessionId: tab.sessionId,
            tabId: tab.tabId,
        });
    }
    async openAgentTab(sessionId, rawArgs, signal) {
        const trustedSessionId = sessionId.trim();
        if (!trustedSessionId)
            throw new Error('Browser tool requires an active session');
        if (signal?.aborted)
            throw new Error('Operation aborted');
        const miniAppId = asString(rawArgs.miniAppId).trim();
        const previousTabId = this.agentControl.controlledTabId(trustedSessionId);
        if (miniAppId) {
            if (rawArgs.url !== undefined)
                throw new Error('Choose either url or miniAppId');
            const reused = Array.from(this.tabs.values()).some((tab) => tab.sessionId === trustedSessionId &&
                tab.miniApp?.miniApp.pluginId === miniAppId &&
                !this.isUncommittedMiniAppTab(tab));
            const woken = !reused &&
                Array.from(this.pagelessTabs.values()).some((record) => record.kind === 'miniapp' &&
                    record.sessionId === trustedSessionId &&
                    record.pluginId === miniAppId);
            const { openManagedMiniAppSurface } = await import('./miniapp-surface');
            const opened = await openManagedMiniAppSurface({
                initiator: 'agent',
                sessionId: trustedSessionId,
                pluginId: miniAppId,
                signal,
            }).catch((cause) => {
                signal?.throwIfAborted();
                const details = cause && typeof cause === 'object' ? cause : {};
                const code = 'code' in details ? details.code : undefined;
                logger.warn({ msg: '[MiniApp] Browser open failed', pluginId: miniAppId, code });
                let message = 'MINIAPP_UNAVAILABLE: Mini App could not be opened';
                if (code === 'busy') {
                    message =
                        'busyReason' in details && details.busyReason === 'capacity_busy'
                            ? 'MINIAPP_CAPACITY_BUSY: Runtime limit reached'
                            : 'MINIAPP_BUSY: Runtime is busy';
                }
                throw Object.assign(new Error(message), { cause });
            });
            const tab = this.tabs.get(opened.tabId);
            if (!tab || tab.sessionId !== trustedSessionId || !tab.miniApp) {
                throw new Error('MINIAPP_UNAVAILABLE: Mini App page was closed while opening');
            }
            signal?.throwIfAborted();
            // Opening a Mini App shows it to the user (the one open that switches the view).
            this.adoptAgentOpenedTab(tab);
            this.agentControl.grantLease(trustedSessionId, tab.tabId);
            return {
                success: true,
                ...opened,
                reused,
                woken,
                previousTabId,
                controlledTabId: tab.tabId,
            };
        }
        const url = asString(rawArgs.url).trim();
        if (!url)
            throw new Error('url or miniAppId is required');
        let openedTab = null;
        const rollbackOpenedTab = () => {
            const failedTab = openedTab;
            openedTab = null;
            if (failedTab && this.tabs.has(failedTab.tabId)) {
                this.destroyTab(failedTab, 'explicit');
            }
        };
        try {
            openedTab = await this.openTab({
                active: false,
                bounds: OFFSCREEN_BOUNDS,
                sessionId: trustedSessionId,
            });
            this.registerAgentTab(openedTab);
            // Keep the staged page unselected until navigation succeeds. Publishing
            // it early lets the renderer request `show`, which promotes the hidden
            // page and cancels its in-flight background render operation.
            const navigation = asRecord(await this.toolRuntime.navigateAgentTab(openedTab, url, signal));
            if (signal?.aborted)
                throw new Error('Operation aborted');
            if (navigation.success === false) {
                const failedNavigation = {
                    ...navigation,
                    previousTabId,
                    controlledTabId: previousTabId,
                    openedInNewTab: false,
                };
                rollbackOpenedTab();
                return failedNavigation;
            }
            // Never replace the page the user is viewing; the renderer decides
            // whether an idle side panel may reveal this one.
            if (!this.agentControl.isEphemeral(trustedSessionId))
                this.adoptAgentOpenedTab(openedTab);
            this.agentControl.grantLease(trustedSessionId, openedTab.tabId);
            return {
                ...navigation,
                tabId: openedTab.tabId,
                previousTabId,
                controlledTabId: openedTab.tabId,
                owner: 'agent',
                retention: 'temporary',
                openedInNewTab: true,
            };
        }
        catch (error) {
            rollbackOpenedTab();
            throw error;
        }
    }
    async runWithAgentToolScope(execute) {
        const scope = { active: true };
        return this.agentToolScope.run(scope, async () => {
            try {
                return await execute();
            }
            finally {
                // Timers inherited from a finished call must not mark later maintenance as Agent work.
                scope.active = false;
            }
        });
    }
    async executeTool(tool, rawArgs, signal) {
        const startedAt = nowMs();
        let ok = false;
        try {
            const result = await this.runWithAgentToolScope(() => this.toolRuntime.executeTool(tool, rawArgs, signal));
            ok = !(result &&
                typeof result === 'object' &&
                result.success === false);
            return result;
        }
        finally {
            onTelemetryAgentOperation(this.resolveTelemetryTab(rawArgs), tool, nowMs() - startedAt, ok);
        }
    }
    resolveTelemetryTab(rawArgs) {
        try {
            return this.resolveBrowserTab(rawArgs, { allowLegacyActive: true });
        }
        catch {
            return null;
        }
    }
    tabSummary(tab) {
        this.refreshTabState(tab);
        const state = tab.controller.getState();
        if (tab.miniApp) {
            return {
                ...this.miniAppTabSummary(tab),
                persistentTabId: null,
                active: tab.tabId === this.activeTabId,
                canGoBack: false,
                canGoForward: false,
                isLoading: state.isLoading,
                annotationEnabled: tab.commentModeEnabled,
                annotationModeId: tab.commentModeId,
                zoomFactor: tab.controller.getZoomFactor(),
                devicePreviewMode: tab.controller.getDevicePreviewMode(),
                lastLoadError: tab.lastLoadError
                    ? {
                        code: tab.lastLoadError.code,
                        description: 'Mini App failed to load',
                        url: '',
                        ts: tab.lastLoadError.ts,
                    }
                    : null,
            };
        }
        return {
            tabId: tab.tabId,
            persistentTabId: tab.persistentTabId,
            guestGeneration: tab.guestGeneration ?? 1,
            presentationRevision: tab.presentationRevision,
            url: tab.url,
            ...(tab.requestedUrl ? { requestedUrl: tab.requestedUrl } : {}),
            title: tab.title,
            ...(tab.faviconUrl ? { faviconUrl: tab.faviconUrl } : {}),
            active: tab.tabId === this.activeTabId,
            canGoBack: state.canGoBack,
            canGoForward: state.canGoForward,
            isLoading: state.isLoading,
            annotationEnabled: tab.commentModeEnabled,
            annotationModeId: tab.commentModeId,
            zoomFactor: tab.controller.getZoomFactor(),
            devicePreviewMode: tab.controller.getDevicePreviewMode(),
            devicePreviewState: tab.controller.getDevicePreviewState(),
            lastLoadError: tab.lastLoadError,
        };
    }
    miniAppTabSummary(tab) {
        const miniApp = tab.miniApp;
        if (!miniApp)
            throw new Error('Embedded tab is not a Mini App surface');
        return {
            guestGeneration: tab.guestGeneration ?? 1,
            tabId: tab.tabId,
            title: miniApp.miniApp.displayName ?? miniApp.miniApp.pluginId,
            surfaceKind: 'miniapp',
            miniApp: miniApp.miniApp,
            detached: tab.detachedWindow !== undefined,
            presentationRevision: tab.presentationRevision,
        };
    }
    suspendedTabSummary(tab) {
        return {
            guestGeneration: tab.guestGeneration ?? 1,
            tabId: tab.tabId,
            persistentTabId: tab.persistentTabId,
            url: tab.url,
            ...(tab.requestedUrl ? { requestedUrl: tab.requestedUrl } : {}),
            title: tab.title,
            ...(tab.faviconUrl ? { faviconUrl: tab.faviconUrl } : {}),
            active: false,
            canGoBack: false,
            canGoForward: false,
            isLoading: false,
            annotationEnabled: false,
            zoomFactor: tab.zoomFactor,
            devicePreviewMode: tab.devicePreviewMode,
            devicePreviewState: tab.devicePreviewState,
            lastLoadError: tab.lastLoadError,
            suspended: true,
        };
    }
}

function miniAppTargetKey(sessionId, pluginId) {
    return `${sessionId}\u0000${pluginId}`;
}
/** An inline tab currently painted in the File Panel (a detached window never is). */
function isShownInPanel(tab) {
    return !tab.detachedWindow && tab.hiddenAt == null && tab.bounds.x >= 0 && tab.bounds.y >= 0;
}
/**
 * Whether memory management treats a Mini App page as in view: painted in the File Panel, or
 * in a pop-out window that is shown and not minimized. A minimized or hidden pop-out is hidden like a panel page and may sleep; its window
 * stays for the page to reopen in. Minimizing the main window hides nothing.
 */
function isMiniAppTabInView(tab) {
    const window = tab.detachedWindow;
    if (window)
        return isDetachedWindowInView(window);
    return isShownInPanel(tab);
}
/** When a Mini App page left view (creation time for a page never shown). */
function miniAppHiddenAt(tab) {
    return tab.hiddenAt ?? tab.createdAt;
}
/** pathname + search + hash of `url` when it is on `origin`; a restore reopens it there. */
function sameOriginPath(url, origin) {
    try {
        const parsed = new URL(url);
        if (parsed.origin !== origin)
            return undefined;
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    catch {
        return undefined;
    }
}
function sleptResult(sleptPages, miniApp) {
    return miniApp?.displayName !== undefined
        ? { slept: true, sleptPages, displayName: miniApp.displayName }
        : { slept: true, sleptPages };
}
function miniAppTabNotFoundError() {
    return Object.assign(new Error('Mini App tab was not found'), { code: 'not_found' });
}
/** A restore whose sleeping tab was closed (tab, session or plugin) before its page committed. */
export function miniAppTabClosedDuringRestoreError() {
    return Object.assign(new Error('Mini App tab was closed before its restore finished'), {
        code: 'not_found',
    });
}
/**
 * Reopening counts against the Mini App limit and Agent opens never take a slot from another
 * App, so Main neither reopens a sleeping tab for an Agent Browser action nor moves the
 * selection elsewhere.
 */
function miniAppTabAsleepError() {
    return new Error('MINIAPP_TAB_ASLEEP: The selected Mini App tab is asleep to save memory; reopen it with the miniapp tool before using Browser on it');
}
function assertMiniAppGenerationCurrent(isGenerationCurrent) {
    if (!isGenerationCurrent)
        return;
    let current = false;
    try {
        current = isGenerationCurrent();
    }
    catch {
        // A broken liveness probe cannot authorize a native surface commit.
    }
    if (!current) {
        throw Object.assign(new Error('Mini App Utility generation is unavailable'), {
            code: 'runtime_unavailable',
        });
    }
}
function miniAppNavigationOptions(callerSignal, operationSignal) {
    const signal = callerSignal && operationSignal
        ? AbortSignal.any([callerSignal, operationSignal])
        : (callerSignal ?? operationSignal);
    return signal ? { signal } : undefined;
}
function assertMiniAppNavigationSucceeded(result) {
    const payload = asRecord(result);
    if (payload.success !== false)
        return;
    throw new Error(`Mini App navigation failed: ${safeError(payload.error ?? 'unknown error')}`);
}
function hasLoadedBrowserPage(url) {
    const normalized = url.trim().toLowerCase();
    return normalized.length > 0 && !normalized.startsWith('about:blank');
}
let embeddedBrowserManager = null;
const managedMiniAppAttentionListeners = new Set();
let managedMiniAppAttentionFlush = null;
/**
 * The Browser's config switches as manager options. Each one reads the config
 * (and its environment override) on every call, so a changed switch applies to
 * the next Browser call without a restart.
 */
export function embeddedBrowserConfigOptions(readConfig = getConfig) {
    return {
        isAgentCursorEnabled: () => readConfig().beta.browserAgentCursor === true,
        isBrowserReadV2Enabled: () => resolveBrowserReadV2(readConfig().beta.browserReadV2),
    };
}
export function getEmbeddedBrowserManager() {
    if (!embeddedBrowserManager) {
        const manager = new EmbeddedBrowserManager({
            registry: createPersistentBrowserRegistry(),
            ...embeddedBrowserConfigOptions(),
            historySink: () => getBrowserHistoryStore(),
            historyReader: () => getBrowserHistoryStore(),
            onMiniAppAttentionChanged: () => {
                for (const listener of managedMiniAppAttentionListeners)
                    listener();
            },
        });
        embeddedBrowserManager = manager;
        setBrowserTelemetryProcessSource(() => manager.getBrowserProcessIds());
    }
    return embeddedBrowserManager;
}
/** Pop-out host documents without instantiating the Browser owner (no owner, no pop-out). */
export function managedMiniAppPopoutHosts(pluginId) {
    return embeddedBrowserManager?.miniAppPopoutHosts(pluginId) ?? [];
}
/** Re-reads cached device grants without instantiating the Browser owner (nothing cached then). */
export function reloadManagedMiniAppDevicePermissions() {
    return embeddedBrowserManager?.reloadMiniAppDevicePermissions() ?? Promise.resolve();
}
/** Revokes managed Mini App tabs without instantiating the Browser owner. */
export function destroyAllManagedMiniAppTabs() {
    return embeddedBrowserManager?.destroyAllMiniAppTabs() ?? [];
}
/** Feedback-only page diagnostics without instantiating the Browser owner. */
export function getEmbeddedBrowserFeedbackDiagnostics() {
    return embeddedBrowserManager?.getFeedbackDiagnostics() ?? [];
}
/** Closes one plugin's managed tabs without instantiating the Browser owner. */
export function destroyManagedMiniAppTabs(pluginId) {
    return embeddedBrowserManager?.destroyMiniAppTabs(pluginId) ?? [];
}
/** Rotates one plugin's tab credentials without instantiating the Browser owner. */
export function syncManagedMiniAppLoopbackCredential(pluginId, credential) {
    embeddedBrowserManager?.syncMiniAppLoopbackCredential(pluginId, credential);
}
/** Puts hidden Mini App pages to sleep; no Browser owner means no page to sleep. */
export function sleepManagedMiniAppTabs(input) {
    if (embeddedBrowserManager)
        return embeddedBrowserManager.sleepMiniAppTabs(input);
    return input.sessionId === undefined
        ? { slept: true, sleptPages: 0 }
        : { slept: false, refusal: 'not_found' };
}
/** Every Mini App tab Main holds, without instantiating the Browser owner. */
export function managedMiniAppAttentionSnapshot() {
    return embeddedBrowserManager?.miniAppAttentionSnapshot() ?? { tabs: [], atMs: nowMs() };
}
/** Called synchronously on every Mini App tab visibility, sleep, creation or close. */
export function subscribeManagedMiniAppAttention(listener) {
    managedMiniAppAttentionListeners.add(listener);
    return () => managedMiniAppAttentionListeners.delete(listener);
}
/**
 * Sends the attention snapshot at once and settles when the runtime has it; a Mini App open
 * awaits it before the page loads. `null` unbinds it.
 */
export function setManagedMiniAppAttentionFlush(flush) {
    managedMiniAppAttentionFlush = flush;
}
export async function openEmbeddedBrowserExternally(target) {
    const state = getEmbeddedBrowserManager().getState(target);
    const tabs = state.tabs;
    const activeTab = tabs.find((tab) => tab.tabId === state.selectedTabId) ?? tabs[0];
    const url = activeTab?.url;
    if (url && url !== 'about:blank') {
        await openExternalTarget(url);
        return { success: true, url };
    }
    return { success: false, error: 'No navigated embedded browser tab' };
}
/** A sleeping tab as a Mini App surface; `detached` while it still has its pop-out window. */
function sleepingMiniAppSurfaceSummary(record) {
    return {
        tabId: record.tabId,
        title: record.miniApp.displayName ?? record.miniApp.pluginId,
        surfaceKind: 'miniapp',
        miniApp: record.miniApp,
        detached: record.detachedWindow !== undefined,
        presentationRevision: record.presentationRevision,
        sleeping: true,
    };
}
/** Same fields as a live Mini App tab's state entry, with `sleeping: true` and no page state. */
function sleepingMiniAppTabSummary(record) {
    return {
        ...sleepingMiniAppSurfaceSummary(record),
        persistentTabId: null,
        active: false,
        canGoBack: false,
        canGoForward: false,
        isLoading: false,
        annotationEnabled: false,
        zoomFactor: record.zoomFactor,
        devicePreviewMode: record.devicePreviewMode,
        lastLoadError: null,
    };
}
/** `path` resolved against the launch origin; undefined when it would leave that origin. */
function resolveSameOriginUrl(origin, path) {
    if (!path.startsWith('/') || path.startsWith('//'))
        return undefined;
    try {
        const resolved = new URL(path, `${origin}/`);
        return resolved.origin === origin ? resolved.href : undefined;
    }
    catch {
        return undefined;
    }
}
