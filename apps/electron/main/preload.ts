/**
 * Electron 预加载脚本
 * 通过 contextBridge 安全地暴露 API 到渲染进程
 */
import { ipcRenderer, contextBridge, webFrame, webUtils } from "electron";
const modelMenuPopupAPI = {
    setModalScope: (scope) => ipcRenderer.invoke('model-menu-popup:modal-scope', scope),
    open: (request) => ipcRenderer.invoke('model-menu-popup:open', request),
    update: (id, presentation) => ipcRenderer.send('model-menu-popup:owner', 'update', id, presentation),
    close: (id) => ipcRenderer.send('model-menu-popup:owner', 'close', id),
    onEvent: (listener) => {
        const receive = (_event, value) => listener(value);
        ipcRenderer.on('model-menu-popup:event', receive);
        return () => ipcRenderer.removeListener('model-menu-popup:event', receive);
    },
};
contextBridge.exposeInMainWorld('modelMenuPopupAPI', modelMenuPopupAPI);
const IPC_CHANNELS = {
    SYSTEM_GET_THEME: 'system:get-theme',
    SYSTEM_THEME_CHANGED: 'system:theme-changed',
    SYSTEM_SET_THEME_SOURCE: 'system:set-theme-source',
    SYSTEM_OPEN_DIR: 'system:open-dir',
    SYSTEM_CREATE_DIR: 'system:create-dir',
    SYSTEM_ENSURE_DEFAULT_PROJECT_DIR: 'system:ensure-default-project-dir',
    SYSTEM_OPEN_FILE_IN_FOLDER: 'system:open-file-in-folder',
    SYSTEM_SHOW_IMAGE_CONTEXT_MENU: 'system:show-image-context-menu',
    SYSTEM_GET_HOME_PATH: 'system:get-home-path',
    SYSTEM_GET_APP_INSTALL_DIR: 'system:get-app-install-dir',
    SYSTEM_GET_HARDWARE_INFO: 'system:get-hardware-info',
    SYSTEM_GET_APP_VERSION_SYNC: 'system:get-app-version-sync',
    WINDOW_MINIMIZE: 'window:minimize',
    WINDOW_RESTORE: 'window:restore',
    WINDOW_MAXIMIZE: 'window:maximize',
    WINDOW_CLOSE: 'window:close',
    WINDOW_IS_MAXIMIZED: 'window:is-maximized',
    WINDOW_MAXIMIZED_CHANGED: 'window:maximized-changed',
    WINDOW_IS_FULL_SCREEN: 'window:is-full-screen',
    WINDOW_FULL_SCREEN_CHANGED: 'window:full-screen-changed',
    WINDOW_SET_BUTTON_VISIBILITY: 'window:set-button-visibility',
    DEVTOOLS_OPEN: 'devtools:open',
    DEVTOOLS_TOGGLE: 'devtools:toggle',
    DEVELOPER_OPTIONS_GET: 'developer-options:get',
    DEVELOPER_OPTIONS_CHANGED: 'developer-options:changed',
    RUNTIME_MEMORY_MONITOR_GET: 'runtime-memory-monitor:get',
    RUNTIME_MEMORY_MONITOR_SET_RECORDING: 'runtime-memory-monitor:set-recording',
    RUNTIME_MEMORY_MONITOR_CLEAR: 'runtime-memory-monitor:clear',
    RUNTIME_MEMORY_MONITOR_START_HEAP_SAMPLING: 'runtime-memory-monitor:start-heap-sampling',
    RUNTIME_MEMORY_MONITOR_STOP_HEAP_SAMPLING: 'runtime-memory-monitor:stop-heap-sampling',
    RUNTIME_MEMORY_MONITOR_REVEAL_PROFILE: 'runtime-memory-monitor:reveal-profile',
    GOAL_DIAGNOSTICS_EXPORT: 'goal-diagnostics:export',
    GOAL_DIAGNOSTICS_REVEAL: 'goal-diagnostics:reveal',
    ASR_PUSH_TO_TALK_KEY_UP: 'asr:push-to-talk-key-up',
    MENU_NEW_CHAT: 'menu:new-chat',
    MENU_OPEN_SETTINGS: 'menu:open-settings',
    MENU_OPEN_FEEDBACK: 'menu:open-feedback',
    AUTH_CHECK_STATUS: 'auth:check-status',
    AUTH_LOGIN: 'auth:login',
    AUTH_CANCEL_LOGIN: 'auth:cancel-login',
    AUTH_RESET_CREDENTIALS: 'auth:reset-credentials',
    AUTH_DEVICE_AUTHORIZATION: 'auth:device-authorization',
    AUTH_LOGOUT: 'auth:logout',
    AUTH_NAVIGATE_TO_LOGIN: 'auth:navigate-to-login',
    AUTH_LOGIN_COMPLETE: 'auth:login-complete',
    AUTH_LOGGED_OUT: 'auth:logged-out',
    PROXY_FETCH: 'proxy:fetch',
    WEB_LINK_PREVIEW: 'web:link-preview',
    PROXY_STREAM_START: 'proxy:stream:start',
    PROXY_STREAM_ABORT: 'proxy:stream:abort',
    PROXY_STREAM_EVENT: 'proxy:stream:event',
    PROXY_FETCH_DEBUG_SUBSCRIBE: 'proxy:fetch-debug:subscribe',
    PROXY_FETCH_DEBUG_UNSUBSCRIBE: 'proxy:fetch-debug:unsubscribe',
    PROXY_FETCH_DEBUG_EVENT: 'proxy:fetch-debug:event',
    DIALOG_SELECT_DIRECTORY: 'dialog:select-directory',
    DIALOG_SELECT_FILE: 'dialog:select-file',
    DIALOG_PREVIEW_TRANSFERRED_PPTX: 'dialog:preview-transferred-pptx',
    DIALOG_SELECT_HANDOFF_PATHS: 'dialog:select-handoff-paths',
    DIALOG_INSPECT_HANDOFF_PATHS: 'dialog:inspect-handoff-paths',
    DIALOG_SAVE_FILE: 'dialog:save-file',
    DIALOG_GET_PATH_FOR_FILE: 'dialog:get-path-for-file',
    STORAGE_GET_TOKENS: 'storage:get-tokens',
    STORAGE_SET_TOKENS: 'storage:set-tokens',
    STORAGE_CLEAR_TOKENS: 'storage:clear-tokens',
    STORAGE_GET_USER: 'storage:get-user',
    STORAGE_ACCOUNT_CHANGED: 'storage:account-changed',
    STORAGE_SET_USER: 'storage:set-user',
    STORAGE_CLEAR_USER: 'storage:clear-user',
    STORAGE_GET_DESKTOP_CONFIG: 'storage:get-desktop-config',
    STORAGE_SET_DESKTOP_CONFIG: 'storage:set-desktop-config',
    STORAGE_GET_DESKTOP_APPEARANCE_SYNC: 'storage:get-desktop-appearance-sync',
    STORAGE_CLEAR_ALL: 'storage:clear-all',
    STORAGE_GET_LANGUAGE_SYNC: 'storage:get-language-sync',
    STORAGE_GET_LOCAL_STORAGE_CONFIG: 'storage:get-local-storage-config',
    STORAGE_GET_DESKTOP_ONBOARDING_MODE: 'storage:get-desktop-onboarding-mode',
    STORAGE_SET_LOCAL_STORAGE_CONFIG: 'storage:set-local-storage-config',
    STORAGE_CLEAR_LOCAL_STORAGE_CONFIG: 'storage:clear-local-storage-config',
    STORAGE_SYNC_DAEMON_AUTH: 'storage:sync-daemon-auth',
    // Remote Control bridge (mirror of config/constants — sandboxed preload
    // cannot require that module; keep in sync)
    RC_CONNECT: 'rc:connect',
    RC_DISCONNECT: 'rc:disconnect',
    RC_GET_STATUS: 'rc:get-status',
    RC_STATUS_CHANGED: 'rc:status-changed',
    RC_CHECK_BINDING: 'rc:check-binding',
    RC_REQUEST_CODE: 'rc:request-code',
    RC_GET_DEVICE_ID: 'rc:get-device-id',
    RC_GET_DEVICE_NAME: 'rc:get-device-name',
    RC_BINDING_READY: 'rc:binding-ready',
    RC_REFRESH_BINDING: 'rc:refresh-binding',
    RC_BINDING_LOST: 'rc:binding-lost',
    RC_MARK_UNBOUND: 'rc:mark-unbound',
    // producer 全删解绑的 request_id 幂等链路（方案 §4.5.4 / ADR-011 D12）。
    // 注意：preload 维护着一份独立的通道表，新增通道必须同时改
    // `main/config/constants.ts` 和这里，否则 preload 侧取到 undefined。
    RC_BEGIN_UNBIND: 'rc:begin-unbind',
    RC_GET_PENDING_UNBIND: 'rc:get-pending-unbind',
    RC_RESOLVE_UNBIND: 'rc:resolve-unbind',
    RC_PUBLISH_SESSION_COMPOSER_MODE: 'rc:publish-session-composer-mode',
    RC_SESSION_COMPOSER_MODE_CHANGED: 'rc:session-composer-mode-changed',
    // Compute Connector (mirror of config/constants)
    COMPUTE_CONNECTOR_GET_STATUS: 'compute-connector:get-status',
    COMPUTE_CONNECTOR_UPDATE_SETTINGS: 'compute-connector:update-settings',
    COMPUTE_CONNECTOR_SELECT_WORKSPACE_DIR: 'compute-connector:select-workspace-dir',
    COMPUTE_CONNECTOR_STATUS_CHANGED: 'compute-connector:status-changed',
    // 外部链接
    OPEN_EXTERNAL: 'open-external',
    OPEN_URL_IN_BROWSER: 'open-url-in-browser',
    // mcode-browser 插件的 Chrome 扩展（设置 → 浏览器 → 浏览器扩展）
    MCODE_BROWSER_EXTENSION_STATUS: 'mcode-browser:extension-status',
    MCODE_BROWSER_REVEAL_MANUAL_EXTENSION: 'mcode-browser:reveal-manual-extension',
    MCODE_BROWSER_OPEN_CHROME_EXTENSIONS: 'mcode-browser:open-chrome-extensions',
    SYSTEM_OPEN_LOG_FILE: 'system:open-log-file',
    SYSTEM_GET_LOG_FILE_PATH: 'system:get-log-file-path',
    SYSTEM_UPLOAD_LOG: 'system:upload-log',
    SYSTEM_ENQUEUE_FEEDBACK_LOG: 'system:enqueue-feedback-log',
    SYSTEM_RELAUNCH: 'system:relaunch',
    DESKTOP_RELAUNCH: 'desktop:relaunch',
    DESKTOP_SET_TRAY_VISIBLE: 'desktop:set-tray-visible',
    DESKTOP_GET_TRAY_VISIBLE: 'desktop:get-tray-visible',
    DESKTOP_SET_RUN_ON_STARTUP: 'desktop:set-run-on-startup',
    DESKTOP_GET_RUN_ON_STARTUP: 'desktop:get-run-on-startup',
    DESKTOP_SET_KEEP_AWAKE: 'desktop:set-keep-awake',
    DESKTOP_SET_FILE_OPEN_WITH_ENHANCED: 'desktop:set-file-open-with-enhanced',
    DESKTOP_GET_FILE_OPEN_WITH_ENHANCED: 'desktop:get-file-open-with-enhanced',
    DESKTOP_START_COMPUTER_USE_RUNTIME: 'desktop:start-computer-use-runtime',
    DESKTOP_APPEARANCE_CHANGED: 'desktop:appearance-changed',
    PLUGIN_APPEARANCE_LIST: 'plugin-appearance:list',
    PLUGIN_APPEARANCE_REFRESH: 'plugin-appearance:refresh',
    PLUGIN_APPEARANCE_SELECT: 'plugin-appearance:select',
    PLUGIN_APPEARANCE_SET_SETTINGS: 'plugin-appearance:set-settings',
    PLUGIN_APPEARANCE_SET_WALLPAPER_ADJUSTMENTS: 'plugin-appearance:set-wallpaper-adjustments',
    PLUGIN_APPEARANCE_WINDOW_VISIBILITY: 'plugin-appearance:window-visibility',
    PLUGIN_APPEARANCE_RESET_PET_POSITION: 'plugin-appearance:reset-pet-position',
    PLUGIN_APPEARANCE_LIST_SYSTEM_FONTS: 'plugin-appearance:list-system-fonts',
    PLUGIN_APPEARANCE_LIST_FONT_PREVIEWS: 'plugin-appearance:list-font-previews',
    PLUGIN_APPEARANCE_NOTIFY_FIRST_RENDER: 'plugin-appearance:notify-first-render',
    PLUGIN_APPEARANCE_NOTIFY_AUTH_FAILED: 'plugin-appearance:notify-auth-failed',
    PLUGIN_APPEARANCE_REPORT_PET_SESSIONS: 'plugin-appearance:report-pet-sessions',
    PLUGIN_APPEARANCE_PET_SESSIONS_WANTED: 'plugin-appearance:pet-sessions-wanted',
    PLUGIN_APPEARANCE_PET_SESSIONS_WANTED_CHANGED: 'plugin-appearance:pet-sessions-wanted-changed',
    PLUGIN_APPEARANCE_OPEN_SETTINGS: 'plugin-appearance:open-settings',
    PLUGIN_APPEARANCE_FILL_DRAFT: 'plugin-appearance:fill-draft',
    DESKTOP_SET_GLOBAL_ACCESS_SHORTCUT: 'desktop:set-global-access-shortcut',
    DESKTOP_GET_GLOBAL_ACCESS_SHORTCUT: 'desktop:get-global-access-shortcut',
    DESKTOP_SET_SHORTCUT_OVERRIDES: 'desktop:set-shortcut-overrides',
    DESKTOP_SHORTCUTS_CHANGED: 'desktop:shortcuts-changed',
    DESKTOP_OPEN_NOTIFICATION_SETTINGS: 'desktop:open-notification-settings',
    DESKTOP_SET_LANGUAGE: 'desktop:set-language',
    DESKTOP_LANGUAGE_CHANGED: 'desktop:language-changed',
    DESKTOP_GET_LOCAL_RUNTIME_DATA_DIR_INFO: 'desktop:get-local-runtime-data-dir-info',
    DESKTOP_RELOCATE_LOCAL_RUNTIME_DATA_DIR: 'desktop:relocate-local-runtime-data-dir',
    DESKTOP_STORAGE_USAGE_GET_DATA_DIR: 'desktop:storage-usage:get-data-dir',
    DESKTOP_STORAGE_USAGE_SCAN: 'desktop:storage-usage:scan',
    DESKTOP_STORAGE_USAGE_MEASURE_PATHS: 'desktop:storage-usage:measure-paths',
    // FilePanel embedded browser
    BROWSER_TELEMETRY_REPORT: 'browser-telemetry:report',
    BROWSER_TELEMETRY_DIAGNOSTICS_REQUEST: 'browser-telemetry:diagnostics-request',
    BROWSER_TELEMETRY_DIAGNOSTICS_RESPONSE: 'browser-telemetry:diagnostics-response',
    EMBEDDED_BROWSER_CREATE: 'embedded-browser:create',
    EMBEDDED_BROWSER_SHOW: 'embedded-browser:show',
    EMBEDDED_BROWSER_SET_BOUNDS: 'embedded-browser:set-bounds',
    EMBEDDED_BROWSER_SET_DEVICE_PREVIEW_MODE: 'embedded-browser:set-device-preview-mode',
    EMBEDDED_BROWSER_UPDATE_DEVICE_PREVIEW: 'embedded-browser:update-device-preview',
    EMBEDDED_BROWSER_HIDE: 'embedded-browser:hide',
    EMBEDDED_BROWSER_DESTROY: 'embedded-browser:destroy',
    EMBEDDED_BROWSER_ADOPT_SESSION: 'embedded-browser:adopt-session',
    EMBEDDED_BROWSER_GET_STATE: 'embedded-browser:get-state',
    EMBEDDED_BROWSER_EXECUTE_TOOL: 'embedded-browser:execute-tool',
    EMBEDDED_BROWSER_NAVIGATE: 'embedded-browser:navigate',
    EMBEDDED_BROWSER_SCREENSHOT: 'embedded-browser:screenshot',
    EMBEDDED_BROWSER_GO_BACK: 'embedded-browser:go-back',
    EMBEDDED_BROWSER_GO_FORWARD: 'embedded-browser:go-forward',
    EMBEDDED_BROWSER_RELOAD: 'embedded-browser:reload',
    EMBEDDED_BROWSER_FORCE_RELOAD: 'embedded-browser:force-reload',
    EMBEDDED_BROWSER_SET_ZOOM: 'embedded-browser:set-zoom',
    EMBEDDED_BROWSER_CLEAR_COOKIES: 'embedded-browser:clear-cookies',
    EMBEDDED_BROWSER_CLEAR_CACHE: 'embedded-browser:clear-cache',
    EMBEDDED_BROWSER_SET_COMMENT_MODE: 'embedded-browser:set-comment-mode',
    EMBEDDED_BROWSER_CLEAR_COMMENTS: 'embedded-browser:clear-comments',
    EMBEDDED_BROWSER_RESOLVE_SENT_COMMENTS: 'embedded-browser:resolve-sent-comments',
    EMBEDDED_BROWSER_REMOVE_COMMENT: 'embedded-browser:remove-comment',
    /** main → renderer: the page exited annotation mode with Escape. */
    EMBEDDED_BROWSER_COMMENT_MODE_EXITED: 'embedded-browser:comment-mode-exited',
    /** main → renderer: the page composer's mic was pressed. */
    EMBEDDED_BROWSER_COMMENT_VOICE_REQUEST: 'embedded-browser:comment-voice-request',
    /** renderer → main: ASR state/transcript for the page composer. */
    EMBEDDED_BROWSER_COMMENT_VOICE_UPDATE: 'embedded-browser:comment-voice-update',
    EMBEDDED_BROWSER_COMMENT_HOST_OBSTACLE: 'embedded-browser:comment-host-obstacle',
    EMBEDDED_BROWSER_ACK_COMMENT_EVENTS: 'embedded-browser:ack-comment-events',
    EMBEDDED_BROWSER_OPEN_EXTERNAL: 'embedded-browser:open-external',
    EMBEDDED_BROWSER_LIST_LOCAL_SERVERS: 'embedded-browser:list-local-servers',
    EMBEDDED_BROWSER_AGENT_ACTION: 'embedded-browser:agent-action',
    EMBEDDED_BROWSER_TAKE_OVER: 'embedded-browser:take-over',
    EMBEDDED_BROWSER_CONSUME_PENDING_REVEAL: 'embedded-browser:consume-pending-reveal',
    EMBEDDED_BROWSER_DESCRIBE_TABS: 'embedded-browser:describe-tabs',
    EMBEDDED_BROWSER_CONTROL_CHANGED: 'embedded-browser:control-changed',
    EMBEDDED_BROWSER_INPUT_BLOCKED: 'embedded-browser:input-blocked',
    /** renderer → main: find text in a Browser tab page (shared Cmd/Ctrl+F bar). */
    EMBEDDED_BROWSER_FIND_IN_PAGE: 'embedded-browser:find-in-page',
    EMBEDDED_BROWSER_STOP_FIND_IN_PAGE: 'embedded-browser:stop-find-in-page',
    /** main → renderer: progress of a tab's latest find request. */
    EMBEDDED_BROWSER_FIND_RESULT: 'embedded-browser:find-result',
    /** main → renderer: Cmd/Ctrl+F was pressed inside a Browser page. */
    EMBEDDED_BROWSER_FIND_REQUESTED: 'embedded-browser:find-requested',
    EMBEDDED_BROWSER_TAB_RECOVERED: 'embedded-browser:tab-recovered',
    EMBEDDED_BROWSER_OPEN_DEVTOOLS: 'embedded-browser:open-devtools',
    EMBEDDED_BROWSER_COMMENT_HOST_REQUEST: 'embedded-browser:comment-host-request',
    // Plugin-owned Mini App surfaces
    MINIAPP_LIST: 'miniapp:list',
    MINIAPP_OPEN: 'miniapp:open',
    MINIAPP_PRESENT: 'miniapp:present',
    MINIAPP_WIDGET: 'miniapp:widget',
    MINIAPP_PREVIEW: 'miniapp:preview',
    MINIAPP_PREVIEW_CACHE: 'miniapp:preview-cache',
    MINIAPP_PREVIEW_CAPTURED: 'miniapp:preview-captured',
    MINIAPP_PRESENTATION_CHANGED: 'miniapp:presentation-changed',
    MINIAPP_REFRESH: 'miniapp:refresh',
    MINIAPP_STOP: 'miniapp:stop',
    MINIAPP_CLOSE: 'miniapp:close',
    MINIAPP_DETACH: 'miniapp:detach',
    MINIAPP_ATTACH: 'miniapp:attach',
    MINIAPP_APPLY_UPDATE: 'miniapp:apply-update',
    MINIAPP_PERMISSIONS_LIST: 'miniapp:permissions-list',
    MINIAPP_PERMISSIONS_SET: 'miniapp:permissions-set',
    MINIAPP_AUTOSTART_GET: 'miniapp:autostart-get',
    MINIAPP_AUTOSTART_SET: 'miniapp:autostart-set',
    MINIAPP_PERMISSIONS_SUBMIT: 'miniapp:permissions-submit',
    MINIAPP_PERMISSIONS_CHANGED: 'miniapp:permissions-changed',
    MINIAPP_HOST_HANDSHAKE: 'miniapp:host-handshake',
    MINIAPP_HOST_PUBLISH: 'miniapp:host-publish',
    MINIAPP_HOST_OPEN_REQUEST: 'miniapp:host-open-request',
    MINIAPP_HOST_OPEN_REPLY: 'miniapp:host-open-reply',
    MINIAPP_HOST_OPEN_CANCEL: 'miniapp:host-open-cancel',
    MINIAPP_SLEPT: 'miniapp:slept',
    MINIAPP_COMPOSER_REQUEST: 'miniapp:composer-request',
    MINIAPP_COMPOSER_REPLY: 'miniapp:composer-reply',
    MINIAPP_TOOL_PERMISSION_REQUEST: 'miniapp:tool-permission-request',
    MINIAPP_TOOL_PERMISSION_REPLY: 'miniapp:tool-permission-reply',
    MINIAPP_TOOL_PERMISSION_CANCEL: 'miniapp:tool-permission-cancel',
    MINIAPP_AGENT_OPEN_SESSION: 'miniapp:agent-open-session',
    MINIAPP_AGENT_OPEN_SESSION_REPLY: 'miniapp:agent-open-session-reply',
    MINIAPP_AGENT_PANEL_CLOSED: 'miniapp:agent-panel-closed',
    BROWSER_PROFILE_IMPORT_LIST: 'browser-profile-import:list',
    BROWSER_PROFILE_IMPORT_START: 'browser-profile-import:start',
    BROWSER_PROFILE_IMPORT_CANCEL: 'browser-profile-import:cancel',
    BROWSER_PROFILE_IMPORT_PROGRESS: 'browser-profile-import:progress',
    // Browser history and bookmarks (trusted host renderer only)
    BROWSER_HISTORY_QUERY_VISITS: 'browser-history:query-visits',
    BROWSER_HISTORY_QUERY_URLS: 'browser-history:query-urls',
    BROWSER_HISTORY_DELETE_VISITS: 'browser-history:delete-visits',
    BROWSER_HISTORY_RESTORE_VISITS: 'browser-history:restore-visits',
    BROWSER_HISTORY_CLEAR: 'browser-history:clear',
    BROWSER_HISTORY_GET_RETENTION: 'browser-history:get-retention',
    BROWSER_HISTORY_PREVIEW_RETENTION: 'browser-history:preview-retention',
    BROWSER_HISTORY_SET_RETENTION: 'browser-history:set-retention',
    BROWSER_BOOKMARKS_LIST: 'browser-bookmarks:list',
    BROWSER_BOOKMARKS_ADD: 'browser-bookmarks:add',
    BROWSER_BOOKMARKS_REMOVE: 'browser-bookmarks:remove',
    // Main -> renderers: history or bookmarks changed; carries only which one
    BROWSER_HISTORY_CHANGED: 'browser-history:changed',
    UPDATER_CHECK: 'updater:check',
    UPDATER_BRANCH_INFO: 'updater:branch-info',
    UPDATER_BRANCH_QUERY: 'updater:branch-query',
    UPDATER_BRANCH_SWITCH: 'updater:branch-switch',
    UPDATER_DOWNLOAD: 'updater:download',
    UPDATER_INSTALL: 'updater:install',
    UPDATER_GET_VERSION: 'updater:get-version',
    UPDATER_STATUS: 'updater:status',
    UPDATER_SET_AUTO_UPDATE: 'updater:set-auto-update',
    UPDATER_OPEN_MODAL: 'updater:open-modal',
    DEEPLINK_RECEIVED: 'deeplink:received',
    DEEPLINK_CONSUME_PENDING_SHARE: 'deeplink:consume-pending-share',
    SHARE_LINK_DETECTED: 'share:link-detected',
    SHARE_LINK_CONSUME_PENDING_DETECTION: 'share:consume-pending-detection',
    DEEPLINK_TAKE_WORKSPACE_OPEN: 'deeplink:take-workspace-open',
    DEEPLINK_TAKE_BUNNY_OPEN: 'deeplink:take-bunny-open',
    DEEPLINK_COMPLETE_BUNNY_OPEN: 'deeplink:complete-bunny-open',
    BUNNY_CREATE_DESKTOP_SHORTCUT: 'bunny:create-desktop-shortcut',
    DEEPLINK_TAKE_PLUGIN_TRY: 'deeplink:take-plugin-try',
    DEEPLINK_TAKE_PLUGIN_MARKETPLACE: 'deeplink:take-plugin-marketplace',
    DEEPLINK_TAKE_CONNECTION_SETTINGS: 'deeplink:take-connection-settings',
    FILE_READ: 'file:read',
    FILE_STAGE_ATTACHMENT: 'file:stage-attachment',
    FILE_WRITE: 'file:write',
    FILE_SAVE_WORKBOOK: 'file:save-workbook',
    FILE_EDIT: 'file:edit',
    FILE_MULTI_EDIT: 'file:multi-edit',
    FILE_GLOB: 'file:glob',
    FILE_GREP: 'file:grep',
    FILE_LIST: 'file:list',
    FILE_STAT: 'file:stat',
    FILE_DELETE: 'file:delete',
    FILE_MOVE: 'file:move',
    FILE_COPY: 'file:copy',
    FILE_TRASH: 'file:trash',
    FILE_DOWNLOAD: 'file:download',
    FILE_UPLOAD: 'file:upload',
    FILE_CHMOD: 'file:chmod',
    // sidebar terminal (interactive PTY)
    TERMINAL_INLINE_START: 'terminal:inline-start',
    TERMINAL_INLINE_READ: 'terminal:inline-read',
    TERMINAL_SECRET_INPUT: 'terminal:secret-input',
    TERMINAL_INLINE_DISPOSE_SESSION: 'terminal:inline-dispose-session',
    TERMINAL_CREATE: 'terminal:create',
    TERMINAL_LIST: 'terminal:list',
    TERMINAL_ATTACH: 'terminal:attach',
    TERMINAL_INPUT: 'terminal:input',
    TERMINAL_RESIZE: 'terminal:resize',
    TERMINAL_DISPOSE: 'terminal:dispose',
    TERMINAL_ACTIVE_PROCESS: 'terminal:active-process',
    TERMINAL_REASSIGN: 'terminal:reassign',
    TERMINAL_OUTPUT: 'terminal:output',
    TERMINAL_EXIT: 'terminal:exit',
    TERMINAL_TITLE: 'terminal:title',
    LOGGER_LOG: 'logger:log',
    // Observability outbox (main → preload → renderer)
    OBSERVABILITY_GET_APP_INSTANCE_ID: 'observability:get-app-instance-id',
    OBSERVABILITY_DRAIN_OUTBOX: 'observability:drain-outbox',
    OBSERVABILITY_ACK_OUTBOX: 'observability:ack-outbox',
    OBSERVABILITY_OUTBOX_EVENT: 'observability:outbox-event',
    OBSERVABILITY_STARTUP_MILESTONE: 'observability:startup-milestone',
    OBSERVABILITY_REPORT_METRICS: 'observability:report-metrics',
    // Document preview source/backend bridge (mirrors config/constants.ts)
    DOCUMENT_PREVIEW_OPEN_SOURCE: 'document-preview:open-source',
    DOCUMENT_PREVIEW_SAVE_PPTX_NOTES: 'document-preview:save-pptx-notes',
    DOCUMENT_PREVIEW_OPEN_IN_SYSTEM: 'document-preview:open-in-system',
    DOCUMENT_PREVIEW_OPEN_ASSET_IN_APP: 'document-preview:open-asset-in-app',
    DOCUMENT_PREVIEW_STAGE_SOURCE: 'document-preview:stage-source',
    DOCUMENT_PREVIEW_OPEN_LEGACY_SOURCE: 'document-preview:open-legacy-source',
    DOCUMENT_PREVIEW_STAGE_LEGACY_SOURCE: 'document-preview:stage-legacy-source',
    DOCUMENT_PREVIEW_READ_SOURCE: 'document-preview:read-source',
    DOCUMENT_PREVIEW_PREPARE: 'document-preview:prepare',
    DOCUMENT_PREVIEW_CANCEL: 'document-preview:cancel',
    DOCUMENT_PREVIEW_RELEASE: 'document-preview:release',
    DOCUMENT_PREVIEW_GET_BACKEND_STATUSES: 'document-preview:get-backend-statuses',
    DOCUMENT_PREVIEW_CAPTURE_RENDERER_REGION: 'document-preview:capture-renderer-region',
    DOCUMENT_PREVIEW_RESOLVE_PPTX_SELECTION: 'document-preview:resolve-pptx-selection',
    DOCUMENT_PREVIEW_PROGRESS: 'document-preview:progress',
    DOCUMENT_PREVIEW_PPTX_CORE_CREATE: 'document-preview:pptx-core-create',
    DOCUMENT_PREVIEW_PPTX_CORE_BIND: 'document-preview:pptx-core-bind',
    DOCUMENT_PREVIEW_PPTX_CORE_CANCEL: 'document-preview:pptx-core-cancel',
    DOCUMENT_PREVIEW_PPTX_CORE_PORT: 'document-preview:pptx-core-port',
    PREVIEW_CLIPBOARD_WRITE: 'preview-clipboard:write',
    PREVIEW_CLIPBOARD_WRITE_FILES: 'preview-clipboard:write-files',
    PREVIEW_CLIPBOARD_READ_FILES: 'preview-clipboard:read-files',
    HTML_THUMBNAIL_CAPTURE: 'html-thumbnail:capture',
    HTML_THUMBNAIL_CANCEL: 'html-thumbnail:cancel',
    // Manual Space upload (the Space core runs in main; channel names are historical)
    MCODE_TOOLS_ASSETS_STATUS: 'mcode-tools-assets:status',
    MCODE_TOOLS_ASSETS_UPLOAD: 'mcode-tools-assets:upload',
    MCODE_TOOLS_ASSETS_STAT: 'mcode-tools-assets:stat',
    // PPT Preview WebContentsView
    PPT_PREVIEW_CREATE: 'ppt-preview:create',
    PPT_PREVIEW_LOAD: 'ppt-preview:load',
    PPT_PREVIEW_LOAD_SOURCE: 'ppt-preview:load-source',
    PPT_PREVIEW_RENDER_SLIDES: 'ppt-preview:render-slides',
    PPT_PREVIEW_SET_BOUNDS: 'ppt-preview:set-bounds',
    PPT_PREVIEW_SET_SELECTION_MODE: 'ppt-preview:set-selection-mode',
    PPT_PREVIEW_CLEAR_SELECTION: 'ppt-preview:clear-selection',
    PPT_PREVIEW_GET_SELECTION_EVENTS: 'ppt-preview:get-selection-events',
    PPT_PREVIEW_CAPTURE_SELECTION: 'ppt-preview:capture-selection',
    PPT_PREVIEW_CAPTURE_FRAME: 'ppt-preview:capture-frame',
    PPT_PREVIEW_GET_DEBUG_STATE: 'ppt-preview:get-debug-state',
    PPT_PREVIEW_SELECTION_BRIDGE_EVENT: 'ppt-preview:selection-bridge-event',
    PPT_PREVIEW_SELECTION_EVENT: 'ppt-preview:selection-event',
    PPT_PREVIEW_SELECTION_INTENT_EVENT: 'ppt-preview:selection-intent-event',
    PPT_PREVIEW_DESTROY: 'ppt-preview:destroy',
    RUNTIME_READY: 'runtime:ready',
    RUNTIME_FAILED: 'runtime:failed',
    RUNTIME_CHECK_READY: 'runtime:check-ready',
    RUNTIME_SET_RUNAWAY_GUARD_CONFIG: 'runtime:set-runaway-guard-config',
    RUNTIME_SET_ACCOUNT_HOLD_POLICY: 'runtime:set-account-hold-policy',
    RUNTIME_SET_PROMPT_SUGGESTION_POLICY: 'runtime:set-prompt-suggestion-policy',
    RUNTIME_SET_GEN_UI_POLICY: 'runtime:set-gen-ui-policy',
    RUNTIME_SET_ADVISOR_POLICY: 'runtime:set-advisor-policy',
    RUNTIME_SET_BUNNY_POLICY: 'runtime:set-bunny-policy',
    RUNTIME_SET_TOOL_RESULT_COMPACTION_CONFIG: 'runtime:set-tool-result-compaction-config',
    RUNTIME_SET_BUNNY_CONTEXT_CONFIG: 'runtime:set-bunny-context-config',
    RUNTIME_SET_COLLECTION_POLICY_CONFIG: 'runtime:set-collection-policy-config',
    // Always-on Electron utility-process runtime transport.
    RUNTIME_TRANSPORT_REQUEST_PORT: 'runtime:transport-request-port',
    RUNTIME_TRANSPORT_GET_CURRENT: 'runtime:transport-get-current',
    RUNTIME_TRANSPORT_REQUEST_SWITCH: 'runtime:transport-request-switch',
    RUNTIME_TRANSPORT_LOST: 'runtime:transport-lost',
    SSH_CONNECTIONS_LIST: 'ssh-connections:list',
    SSH_CONNECTIONS_OPERATION_STATES: 'ssh-connections:operation-states',
    SSH_CONNECTIONS_OPERATION_STATE: 'ssh-connections:operation-state',
    SSH_CONNECTIONS_ADD: 'ssh-connections:add',
    SSH_CONNECTIONS_CANCEL_ADD: 'ssh-connections:cancel-add',
    SSH_CONNECTIONS_ADD_PROGRESS: 'ssh-connections:add-progress',
    SSH_CONNECTIONS_UPDATE: 'ssh-connections:update',
    SSH_CONNECTIONS_SET_ENABLED: 'ssh-connections:set-enabled',
    SSH_CONNECTIONS_REMOTE_ACCOUNT: 'ssh-connections:remote-account',
    SSH_CONNECTIONS_REMOVE: 'ssh-connections:remove',
    SSH_CONNECTIONS_DISCOVER: 'ssh-connections:discover',
    SSH_CONNECTIONS_PROBE: 'ssh-connections:probe',
    SSH_CONNECTIONS_CONNECT: 'ssh-connections:connect',
    SSH_CONNECTIONS_SETUP_CLI: 'ssh-connections:setup-cli',
    SSH_CONNECTIONS_RESTART_SERVICE: 'ssh-connections:restart-service',
    SSH_CONNECTIONS_LIST_DIRECTORIES: 'ssh-connections:list-directories',
    SSH_CONNECTIONS_CREATE_DIRECTORY: 'ssh-connections:create-directory',
    SSH_PROJECTS_LIST: 'ssh-projects:list',
    SSH_PROJECTS_CREATE: 'ssh-projects:create',
    SSH_PROJECTS_UPDATE: 'ssh-projects:update',
    SSH_PROJECTS_REMOVE: 'ssh-projects:remove',
    SSH_PROJECTS_UPLOAD_ATTACHMENT: 'ssh-projects:upload-attachment',
    SSH_PROJECTS_HASH_LOCAL_ATTACHMENT: 'ssh-projects:hash-local-attachment',
    SSH_PROJECTS_DOWNLOAD_FILE: 'ssh-projects:download-file',
    SSH_PROJECTS_OPEN_FILE: 'ssh-projects:open-file',
    SSH_PROJECTS_COPY_FILES_TO_CLIPBOARD: 'ssh-projects:copy-files-to-clipboard',
    SSH_PROJECTS_CHECK_WORKSPACES: 'ssh-projects:check-workspaces',
    SSH_PROJECTS_PORT_FORWARD: 'ssh-projects:port-forward',
    SSH_PROJECTS_PREVIEW_RELAY: 'ssh-projects:preview-relay',
    SSH_PROJECTS_RUNTIME_DATA_DIR: 'ssh-projects:runtime-data-dir',
    SSH_PROJECTS_CANCEL_TRANSFER: 'ssh-projects:cancel-transfer',
    SSH_PROJECTS_DATA_CHANNEL_SELF_TEST: 'ssh-projects:data-channel-self-test',
    SSH_PROJECTS_DATA_READ: 'ssh-projects:data-read',
    SSH_PROJECTS_DATA_READ_CHUNK: 'ssh-projects:data-read-chunk',
    SSH_PROJECTS_DATA_READ_CANCEL: 'ssh-projects:data-read-cancel',
    SSH_PROJECTS_TRANSFER_PROGRESS: 'ssh-projects:transfer-progress',
    SSH_PROJECTS_CHANGED: 'ssh-projects:changed',
    PROJECT_RUNTIME_TRANSPORT_REQUEST_PORT: 'project-runtime:transport-request-port',
    PROJECT_RUNTIME_TRANSPORT_DISCONNECT: 'project-runtime:transport-disconnect',
    PROJECT_RUNTIME_GET_STATUS: 'project-runtime:get-status',
    PROJECT_RUNTIME_TRANSPORT_LOST: 'project-runtime:transport-lost',
    PROJECT_RUNTIME_FAILED: 'project-runtime:failed',
    PROJECT_RUNTIME_STATUS: 'project-runtime:status',
    PROJECT_RUNTIME_NETWORK_ONLINE: 'project-runtime:network-online',
    PROJECT_RUNTIME_ACTIVE_PROJECT: 'project-runtime:active-project',
    LOCAL_ASR_SESSION_OPEN: 'local-asr:session-open',
    LOCAL_ASR_SESSION_FRAME: 'local-asr:session-frame',
    LOCAL_ASR_SESSION_AUDIO: 'local-asr:session-audio',
    LOCAL_ASR_SESSION_CLOSE: 'local-asr:session-close',
    LOCAL_ASR_SESSION_EVENT: 'local-asr:session-event',
    LOCAL_ASR_SESSION_CLOSED: 'local-asr:session-closed',
    ARCHON_CHAT_OPEN: 'archon-chat:open',
    MINI_CHAT_CREATE: 'mini-chat:create',
    MINI_CHAT_CLOSE: 'mini-chat:close',
    MINI_CHAT_SHOW: 'mini-chat:show',
    MINI_CHAT_HIDE: 'mini-chat:hide',
    MINI_CHAT_RESIZE: 'mini-chat:resize',
    MINI_CHAT_SET_IGNORE_MOUSE_EVENTS: 'mini-chat:set-ignore-mouse-events',
    MINI_CHAT_MAXIMIZE: 'mini-chat:maximize',
    MINI_CHAT_BLUR: 'mini-chat:blur',
    MINI_CHAT_FOCUS: 'mini-chat:focus',
    // Main Window Actions (从主进程发送到主窗口渲染进程)
    MAIN_WINDOW_SELECT_CHAT: 'main-window:select-chat',
    // Independent Session windows
    SESSION_WINDOW_OPEN: 'session-window:open',
    SESSION_WINDOW_OPEN_IN_MAIN: 'session-window:open-in-main',
    SESSION_WINDOW_OPEN_SETTINGS_IN_MAIN: 'session-window:open-settings-in-main',
    SESSION_WINDOW_GET_PRESENCE: 'session-window:get-presence',
    SESSION_WINDOW_PRESENCE_CHANGED: 'session-window:presence-changed',
    SCREENSHOT_START: 'screenshot:start',
    SCREENSHOT_MANAGE_STORAGE: 'screenshot:manage-storage',
    SCREENSHOT_CAPTURE_PAGE_REGION: 'screenshot:capture-page-region',
    SCREENSHOT_OPEN_PERMISSION_SETTINGS: 'screenshot:open-permission-settings',
    // Tracking recorder (keep in sync with main/config/constants.ts)
    TRACKING_RECORDER_REGISTER_SCREENSHOT: 'tracking-recorder:register-screenshot',
    TRACKING_RECORDER_READ_SCREENSHOT: 'tracking-recorder:read-screenshot',
    TRACKING_RECORDER_AVAILABLE_SCREENSHOTS: 'tracking-recorder:available-screenshots',
    TRACKING_RECORDER_RELEASE_SCREENSHOTS: 'tracking-recorder:release-screenshots',
    TRACKING_RECORDER_RELOAD_RENDERER: 'tracking-recorder:reload-renderer',
    TRACKING_RECORDER_EXPORT_DIRECTORY: 'tracking-recorder:export-directory',
    // Log Viewer (仅测试环境)
    LOG_VIEWER_OPEN: 'log-viewer:open',
    LOG_VIEWER_GET_FILES: 'log-viewer:get-files',
    LOG_VIEWER_GET_CONTENT: 'log-viewer:get-content',
    NOTIFICATION_SHOW: 'notification:show',
    NOTIFICATION_TASK_VIEWED: 'notification:task-viewed',
    NOTIFICATION_CLICK: 'notification:click',
    HOT_UPDATE_CHECK: 'hot-update:check',
    HOT_UPDATE_DOWNLOAD: 'hot-update:download',
    HOT_UPDATE_CLEAR_CACHE: 'hot-update:clear-cache',
    HOT_UPDATE_RELOAD: 'hot-update:reload',
    HOT_UPDATE_GET_VERSION: 'hot-update:get-version',
    HOT_UPDATE_GET_VERSION_SYNC: 'hot-update:get-version-sync',
    APP_BEFORE_QUIT: 'app:before-quit',
    APP_QUIT_CONFIRMATION_REQUEST: 'app:quit-confirmation-request',
    APP_QUIT_CONFIRMATION_RESULT: 'app:quit-confirmation-result',
    APP_QUIT_CONFIRMATION_ABORT: 'app:quit-confirmation-abort',
    APP_CONFIRM_QUIT: 'app:confirm-quit',
    APP_BRING_TO_FRONT: 'app:bring-to-front',
    // Dock file drop (macOS)
    DOCK_FILE_OPENED: 'dock:file-opened',
    DOCK_FILE_RECEIVER_READY: 'dock:file-receiver-ready',
};
const pendingNotificationClicks = [];
const notificationClickListeners = new Set();
ipcRenderer.on(IPC_CHANNELS.NOTIFICATION_CLICK, (_event, data) => {
    if (notificationClickListeners.size === 0) {
        pendingNotificationClicks.push(data);
        if (pendingNotificationClicks.length > 20)
            pendingNotificationClicks.shift();
        return;
    }
    for (const listener of notificationClickListeners)
        listener(data);
});
const isDev = process.env.NODE_ENV === 'development';
const trackingRecorderEnabled = process.env.__MAVIS_BUILD_INSIDE !== 'true' &&
    (process.env.NEXT_PUBLIC_BUILD_ENV !== 'prod' || process.env.__MAVIS_BUILD_INTERNAL === 'true');
// Sandboxed preloads cannot load relative CommonJS modules. Keep this gate
// self-contained so the preload reaches every contextBridge exposure.
const proxyFetchDebugBuildEnv = process.env.NEXT_PUBLIC_BUILD_ENV;
const proxyFetchDebugEnabled = process.env.__MAVIS_BUILD_INSIDE !== 'true' &&
    (proxyFetchDebugBuildEnv === 'dev' ||
        proxyFetchDebugBuildEnv === 'development' ||
        proxyFetchDebugBuildEnv === 'test' ||
        proxyFetchDebugBuildEnv === 'staging' ||
        process.env.__MAVIS_BUILD_INTERNAL === 'true');
const DEFAULT_LOCALE = (process.env.NEXT_PUBLIC_LOCALE || 'en');
function getProcessArgument(prefix) {
    for (let index = process.argv.length - 1; index >= 0; index -= 1) {
        const argument = process.argv[index];
        if (argument.startsWith(prefix))
            return argument.slice(prefix.length);
    }
    return undefined;
}
// Sandboxed preload scripts may only require Electron's allowlisted modules.
// Keep these argument names local and import only shared types; Main owns and
// validates the values before passing them to the renderer process.
const DESKTOP_WINDOW_KIND_ARGUMENT_PREFIX = '--mavis-desktop-window-kind=';
const DESKTOP_APPEARANCE_CAPABILITY_ARGUMENT_PREFIX = '--mavis-desktop-appearance=';
const desktopWindowKind = (getProcessArgument(DESKTOP_WINDOW_KIND_ARGUMENT_PREFIX) ??
    'unknown');
const bunnyIslandFrameName = getProcessArgument('--mavis-bunny-island=');
const desktopWindowCapabilities = {
    appearance: getProcessArgument(DESKTOP_APPEARANCE_CAPABILITY_ARGUMENT_PREFIX) === '1',
};
const desktopAppearanceListeners = new Set();
// This fallback is used only if the synchronous Main snapshot is unavailable.
// Renderer normalization remains the source of truth for supported values.
let desktopAppearanceSnapshot = {
    themeMode: 'system',
    themePackId: 'mcode-default',
    visualThemeSource: 'pack',
    preferences: {
        uiFontFamily: 'theme',
        codeFontFamily: 'theme',
        uiFontWeight: 'theme',
        codeFontWeight: 'theme',
        density: 'comfortable',
        chatContentWidth: 'standard',
        contrast: 50,
        colors: {
            light: { accent: null, background: null, foreground: null },
            dark: { accent: null, background: null, foreground: null },
        },
    },
    wallpaperProfile: null,
    typography: { uiBaseFontSize: 14, codeFontSize: 13 },
};
function readDesktopAppearanceSnapshot(value) {
    if (!value || typeof value !== 'object')
        return null;
    const candidate = value;
    const typography = candidate.typography;
    if ((candidate.syncRevision !== undefined &&
        (!Number.isSafeInteger(candidate.syncRevision) || candidate.syncRevision < 0)) ||
        !typography ||
        typeof typography.uiBaseFontSize !== 'number' ||
        !Number.isFinite(typography.uiBaseFontSize) ||
        typeof typography.codeFontSize !== 'number' ||
        !Number.isFinite(typography.codeFontSize)) {
        return null;
    }
    return candidate;
}
function retainDesktopAppearanceSnapshot(snapshot) {
    const currentRevision = desktopAppearanceSnapshot.syncRevision;
    if (currentRevision !== undefined &&
        (snapshot.syncRevision === undefined || snapshot.syncRevision < currentRevision))
        return false;
    desktopAppearanceSnapshot = snapshot;
    return true;
}
// Every desktop window follows the theme mode, so the snapshot and the
// change feed are unconditional; the capability only gates theme packs,
// typography, and the settings surface.
{
    let receivedAppearanceBroadcast = false;
    ipcRenderer.on(IPC_CHANNELS.DESKTOP_APPEARANCE_CHANGED, (_, value) => {
        const snapshot = readDesktopAppearanceSnapshot(value);
        if (!snapshot || !retainDesktopAppearanceSnapshot(snapshot))
            return;
        receivedAppearanceBroadcast = true;
        for (const listener of desktopAppearanceListeners) {
            try {
                listener(structuredClone(desktopAppearanceSnapshot));
            }
            catch (error) {
                console.error('[preload] desktop appearance listener failed:', error);
            }
        }
    });
    try {
        const storedAppearance = ipcRenderer.sendSync(IPC_CHANNELS.STORAGE_GET_DESKTOP_APPEARANCE_SYNC);
        const snapshot = readDesktopAppearanceSnapshot(storedAppearance);
        if (!receivedAppearanceBroadcast && snapshot) {
            desktopAppearanceSnapshot = snapshot;
        }
    }
    catch {
        // Keep the renderer-safe fallback when Main is not ready.
    }
}
// 同步获取用户设置的语言（从主进程存储中读取）
// 使用 sendSync 确保在 preload 执行时就能获取到语言设置
let userLocale = DEFAULT_LOCALE;
const desktopLanguageListeners = new Set();
try {
    const storedLanguage = ipcRenderer.sendSync(IPC_CHANNELS.STORAGE_GET_LANGUAGE_SYNC);
    if (storedLanguage === 'en' || storedLanguage === 'zh') {
        userLocale = storedLanguage;
    }
}
catch (e) {
    //
}
ipcRenderer.on(IPC_CHANNELS.DESKTOP_LANGUAGE_CHANGED, (_, nextLanguage) => {
    if (nextLanguage !== 'en' && nextLanguage !== 'zh')
        return;
    userLocale = nextLanguage;
    for (const listener of desktopLanguageListeners) {
        try {
            listener(nextLanguage);
        }
        catch (error) {
            console.error('[preload] desktop language listener failed:', error);
        }
    }
});
// ============================================
// 同步获取平台信息（在 preload 执行时立即可用）
// 这些信息在渲染进程启动时就能获取，无需异步等待
// ============================================
// 同步获取热更新版本（用于 platformInfo 初始化）
let hotUpdateVersion = null;
try {
    hotUpdateVersion = ipcRenderer.sendSync(IPC_CHANNELS.HOT_UPDATE_GET_VERSION_SYNC);
}
catch {
    // 主进程可能还没准备好，忽略错误
}
// 安装包版本（app.getVersion()，含 -preview/-inside 等通道后缀）。热更新只替换渲染资源，
// 渲染包构建时写入的版本号不带通道后缀，接口上报的桌面端版本必须取安装包版本。
let appVersion = null;
try {
    const value = ipcRenderer.sendSync(IPC_CHANNELS.SYSTEM_GET_APP_VERSION_SYNC);
    appVersion = typeof value === 'string' && value ? value : null;
}
catch {
    // 主进程可能还没准备好，渲染进程回落到构建时版本
}
const platformInfo = {
    platform: process.platform,
    arch: process.arch,
    getHardwareInfo: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_HARDWARE_INFO),
    isElectron: true,
    buildEnv: process.env.NEXT_PUBLIC_BUILD_ENV,
    isDev: isDev,
    locale: userLocale,
    windowKind: desktopWindowKind,
    capabilities: desktopWindowCapabilities,
    hotUpdateVersion,
    appVersion,
};
let appInstanceId = `app_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
try {
    const preloadedAppInstanceId = ipcRenderer.sendSync(IPC_CHANNELS.OBSERVABILITY_GET_APP_INSTANCE_ID);
    if (typeof preloadedAppInstanceId === 'string' && preloadedAppInstanceId) {
        appInstanceId = preloadedAppInstanceId;
    }
}
catch {
    // Main outbox is best-effort; renderer will fall back to its own generated id.
}
const electronObservability = {
    appInstanceId,
    drainOutbox: () => ipcRenderer.invoke(IPC_CHANNELS.OBSERVABILITY_DRAIN_OUTBOX),
    ackOutboxEvents: (ids) => ipcRenderer.invoke(IPC_CHANNELS.OBSERVABILITY_ACK_OUTBOX, ids),
    onOutboxEvent: (callback) => {
        const handler = (_, event) => {
            callback(event);
        };
        ipcRenderer.on(IPC_CHANNELS.OBSERVABILITY_OUTBOX_EVENT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.OBSERVABILITY_OUTBOX_EVENT, handler);
    },
    markStartupMilestone: (milestone, surface) => {
        ipcRenderer.send(IPC_CHANNELS.OBSERVABILITY_STARTUP_MILESTONE, {
            milestone,
            surface,
            timestampEpochMs: performance.timeOrigin + performance.now(),
        });
    },
    reportMetrics: (points) => {
        ipcRenderer.send(IPC_CHANNELS.OBSERVABILITY_REPORT_METRICS, points);
    },
};
// ============================================
// Terminal API (interactive PTY) — defined above the `electronAPI` object so
// it can be embedded under `electronAPI.terminal`. See
// docs/design/sidebar-terminal-panel.md §6.3 for the contract.
// ============================================
const terminalAPI = {
    startInline: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_INLINE_START, params),
    readInline: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_INLINE_READ, params),
    secretInput: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_SECRET_INPUT, params),
    disposeInlineSession: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_INLINE_DISPOSE_SESSION, params),
    create: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_CREATE, params),
    list: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_LIST, params),
    attach: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_ATTACH, params),
    input: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_INPUT, params),
    resize: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_RESIZE, params),
    dispose: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_DISPOSE, params),
    getActiveProcess: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_ACTIVE_PROCESS, params),
    reassign: (params) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_REASSIGN, params),
    onOutput: (cb) => {
        const handler = (_, e) => cb(e);
        ipcRenderer.on(IPC_CHANNELS.TERMINAL_OUTPUT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_OUTPUT, handler);
    },
    onExit: (cb) => {
        const handler = (_, e) => cb(e);
        ipcRenderer.on(IPC_CHANNELS.TERMINAL_EXIT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_EXIT, handler);
    },
    onTitle: (cb) => {
        const handler = (_, e) => cb(e);
        ipcRenderer.on(IPC_CHANNELS.TERMINAL_TITLE, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_TITLE, handler);
    },
};
const trackingRecorderAPI = {
    registerScreenshot: (dataUrl) => ipcRenderer.invoke(IPC_CHANNELS.TRACKING_RECORDER_REGISTER_SCREENSHOT, dataUrl),
    readScreenshot: (screenshotId) => ipcRenderer.invoke(IPC_CHANNELS.TRACKING_RECORDER_READ_SCREENSHOT, screenshotId),
    availableScreenshotIds: (screenshotIds) => ipcRenderer.invoke(IPC_CHANNELS.TRACKING_RECORDER_AVAILABLE_SCREENSHOTS, screenshotIds),
    releaseScreenshots: (screenshotIds) => ipcRenderer.invoke(IPC_CHANNELS.TRACKING_RECORDER_RELEASE_SCREENSHOTS, screenshotIds),
    reloadRendererIgnoringCache: () => ipcRenderer.invoke(IPC_CHANNELS.TRACKING_RECORDER_RELOAD_RENDERER),
    exportDirectoryAndOpen: (request) => ipcRenderer.invoke(IPC_CHANNELS.TRACKING_RECORDER_EXPORT_DIRECTORY, request),
};
function createLocalAsrSessionId() {
    return `asr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
const electronAPI = {
    ...(process.isMainFrame &&
        desktopWindowKind === 'main' &&
        bunnyIslandFrameName && {
        bunnyIslandFrameName,
        setBunnyIslandDisplay: (mode) => ipcRenderer.send('bunny-island:display', mode),
        onBunnyIslandLayout: (callback) => {
            const listener = (_, layout) => callback(layout);
            ipcRenderer.on('bunny-island:layout', listener);
            return () => ipcRenderer.removeListener('bunny-island:layout', listener);
        },
        onBunnyIslandHide: (callback) => {
            const listener = () => callback();
            ipcRenderer.on('bunny-island:hide', listener);
            return () => {
                ipcRenderer.removeListener('bunny-island:hide', listener);
            };
        },
    }),
    // 系统相关
    getSystemTheme: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_THEME),
    setNativeThemeSource: (themeSource) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_SET_THEME_SOURCE, themeSource),
    onSystemThemeChanged: (callback) => {
        const handler = (_, theme) => callback(theme);
        ipcRenderer.on(IPC_CHANNELS.SYSTEM_THEME_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.SYSTEM_THEME_CHANGED, handler);
    },
    openDir: (dirPath) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_DIR, dirPath),
    createDir: (dirPath) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_CREATE_DIR, dirPath),
    ensureDefaultProjectDir: (projectName) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_ENSURE_DEFAULT_PROJECT_DIR, projectName),
    openFileInFolder: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_FILE_IN_FOLDER, filePath),
    showImageContextMenu: (params) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_SHOW_IMAGE_CONTEXT_MENU, params),
    getHomePath: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_HOME_PATH),
    getAppInstallDir: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_APP_INSTALL_DIR),
    ...(process.platform === 'win32' &&
        (desktopWindowKind === 'main' || desktopWindowKind === 'session')
        ? {
            windowsTitlebar: { enabled: true },
        }
        : {}),
    windowMinimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    windowRestore: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_RESTORE),
    windowMaximize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE),
    windowClose: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
    onMaximizedChanged: (callback) => {
        const handler = (_, isMaximized) => callback(isMaximized);
        ipcRenderer.on(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, handler);
    },
    isFullScreen: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_FULL_SCREEN),
    setWindowButtonVisibility: (visible) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_BUTTON_VISIBILITY, visible),
    openNativeDevTools: () => ipcRenderer.invoke(IPC_CHANNELS.DEVTOOLS_OPEN),
    toggleNativeDevTools: () => ipcRenderer.invoke(IPC_CHANNELS.DEVTOOLS_TOGGLE),
    getDeveloperOptions: () => ipcRenderer.invoke(IPC_CHANNELS.DEVELOPER_OPTIONS_GET),
    onDeveloperOptionsChanged: (callback) => {
        const handler = (_, state) => callback(state);
        ipcRenderer.on(IPC_CHANNELS.DEVELOPER_OPTIONS_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.DEVELOPER_OPTIONS_CHANGED, handler);
    },
    getAppearanceSnapshot: () => structuredClone(desktopAppearanceSnapshot),
    onDesktopAppearanceChanged: (callback) => {
        callback(structuredClone(desktopAppearanceSnapshot));
        desktopAppearanceListeners.add(callback);
        return () => desktopAppearanceListeners.delete(callback);
    },
    getRuntimeMemoryMonitorState: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_MEMORY_MONITOR_GET),
    setRuntimeMemoryRecording: (enabled, intervalMs) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_MEMORY_MONITOR_SET_RECORDING, enabled, intervalMs),
    clearRuntimeMemorySamples: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_MEMORY_MONITOR_CLEAR),
    startRuntimeHeapSampling: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_MEMORY_MONITOR_START_HEAP_SAMPLING),
    stopRuntimeHeapSampling: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_MEMORY_MONITOR_STOP_HEAP_SAMPLING),
    revealRuntimeHeapProfile: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_MEMORY_MONITOR_REVEAL_PROFILE),
    exportGoalDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.GOAL_DIAGNOSTICS_EXPORT),
    revealGoalDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.GOAL_DIAGNOSTICS_REVEAL),
    onFullScreenChanged: (callback) => {
        const handler = (_, isFullScreen) => callback(isFullScreen);
        ipcRenderer.on(IPC_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, handler);
    },
    onAsrPushToTalkKeyUp: (callback) => {
        const handler = (_, input) => callback(input);
        ipcRenderer.on(IPC_CHANNELS.ASR_PUSH_TO_TALK_KEY_UP, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.ASR_PUSH_TO_TALK_KEY_UP, handler);
    },
    getHostZoomFactor: () => webFrame.getZoomFactor(),
    onMenuNewChat: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.MENU_NEW_CHAT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MENU_NEW_CHAT, handler);
    },
    onMenuOpenSettings: (callback) => {
        const handler = (_, request) => callback(request);
        ipcRenderer.on(IPC_CHANNELS.MENU_OPEN_SETTINGS, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MENU_OPEN_SETTINGS, handler);
    },
    onMenuOpenFeedback: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.MENU_OPEN_FEEDBACK, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MENU_OPEN_FEEDBACK, handler);
    },
    checkAuthStatus: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CHECK_STATUS),
    startAuthLogin: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOGIN),
    cancelAuthLogin: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CANCEL_LOGIN),
    resetAuthCredentials: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_RESET_CREDENTIALS),
    onAuthDeviceAuthorization: (callback) => {
        const handler = (_, prompt) => callback(prompt);
        ipcRenderer.on(IPC_CHANNELS.AUTH_DEVICE_AUTHORIZATION, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.AUTH_DEVICE_AUTHORIZATION, handler);
    },
    // 代理请求 - 通过主进程发起请求，绕过 CORS
    getWebLinkPreview: (url) => ipcRenderer.invoke(IPC_CHANNELS.WEB_LINK_PREVIEW, url),
    proxyFetch: (options) => ipcRenderer.invoke(IPC_CHANNELS.PROXY_FETCH, options),
    proxyStreamStart: (options) => ipcRenderer.send(IPC_CHANNELS.PROXY_STREAM_START, options),
    proxyStreamAbort: (requestId) => ipcRenderer.send(IPC_CHANNELS.PROXY_STREAM_ABORT, requestId),
    onProxyStreamEvent: (callback) => {
        const handler = (_, event) => callback(event);
        ipcRenderer.on(IPC_CHANNELS.PROXY_STREAM_EVENT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.PROXY_STREAM_EVENT, handler);
    },
    ...(proxyFetchDebugEnabled
        ? {
            onProxyFetchDebugEvent: (callback) => {
                let active = true;
                const handler = (_, event) => {
                    if (!active)
                        return;
                    try {
                        callback(event);
                    }
                    catch {
                        // A debug consumer must never enter the proxy request path.
                    }
                };
                try {
                    ipcRenderer.on(IPC_CHANNELS.PROXY_FETCH_DEBUG_EVENT, handler);
                    ipcRenderer.send(IPC_CHANNELS.PROXY_FETCH_DEBUG_SUBSCRIBE);
                }
                catch {
                    active = false;
                    try {
                        ipcRenderer.removeListener(IPC_CHANNELS.PROXY_FETCH_DEBUG_EVENT, handler);
                    }
                    catch {
                        // Debug cleanup is best-effort.
                    }
                    return () => undefined;
                }
                return () => {
                    if (!active)
                        return;
                    active = false;
                    try {
                        ipcRenderer.removeListener(IPC_CHANNELS.PROXY_FETCH_DEBUG_EVENT, handler);
                    }
                    catch {
                        // Debug cleanup is best-effort.
                    }
                    try {
                        ipcRenderer.send(IPC_CHANNELS.PROXY_FETCH_DEBUG_UNSUBSCRIBE);
                    }
                    catch {
                        // Debug cleanup is best-effort.
                    }
                };
            },
        }
        : {}),
    selectDirectory: (options) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_DIRECTORY, options),
    selectFile: (options) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_FILE, options),
    selectSessionHandoffPaths: (options) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_HANDOFF_PATHS, options),
    inspectSessionHandoffPaths: (input) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_INSPECT_HANDOFF_PATHS, input),
    saveFile: (options) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SAVE_FILE, options),
    // 获取 File 对象的本地路径（用于拖拽上传）
    // 注意：webUtils.getPathForFile 必须在 preload 中调用，不能通过 IPC
    selectTransferredPptx: async (file) => {
        // Never accept a renderer path or the legacy File.path property as proof of selection.
        const filePath = webUtils.getPathForFile(file);
        if (!/\.pptx$/iu.test(filePath))
            return null;
        return ipcRenderer.invoke(IPC_CHANNELS.DIALOG_PREVIEW_TRANSFERRED_PPTX, filePath);
    },
    getPathForFile: (file) => {
        try {
            const path = webUtils.getPathForFile(file);
            return { success: true, path: path };
        }
        catch (error) {
            console.error('[preload] getPathForFile error:', error);
            return {
                success: false,
                path: null,
                error: error instanceof Error ? error.message : 'Unknown error',
            };
        }
    },
    // 存储 - Token（加密存储）
    getTokens: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_GET_TOKENS),
    setTokens: (tokens) => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_SET_TOKENS, tokens),
    clearTokens: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_CLEAR_TOKENS),
    getLocalStorageConfig: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_GET_LOCAL_STORAGE_CONFIG),
    getDesktopOnboardingMode: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_GET_DESKTOP_ONBOARDING_MODE),
    setLocalStorageConfig: (config) => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_SET_LOCAL_STORAGE_CONFIG, config),
    clearLocalStorageConfig: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_CLEAR_LOCAL_STORAGE_CONFIG),
    syncDaemonAuth: (data) => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_SYNC_DAEMON_AUTH, data),
    getUser: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_GET_USER),
    onAccountChanged: (callback) => {
        const listener = (_event, account) => callback(account);
        ipcRenderer.on(IPC_CHANNELS.STORAGE_ACCOUNT_CHANGED, listener);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.STORAGE_ACCOUNT_CHANGED, listener);
    },
    setUser: (user) => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_SET_USER, user),
    clearUser: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_CLEAR_USER),
    getDesktopConfig: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_GET_DESKTOP_CONFIG),
    setDesktopConfig: async (config) => {
        const result = await ipcRenderer.invoke(IPC_CHANNELS.STORAGE_SET_DESKTOP_CONFIG, config);
        const snapshot = readDesktopAppearanceSnapshot(result?.appearanceSnapshot);
        if (snapshot)
            retainDesktopAppearanceSnapshot(snapshot);
        return result;
    },
    // 存储 - 清除所有数据（登出）
    clearAllStorage: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_CLEAR_ALL),
    openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.OPEN_EXTERNAL, url),
    // 用指定浏览器打开链接；浏览器未安装时返回 browser_not_installed
    openUrlInBrowser: (url, browser) => ipcRenderer.invoke(IPC_CHANNELS.OPEN_URL_IN_BROWSER, url, browser),
    // mcode-browser：Chrome 扩展是否已启用（installed / missing / no_chrome）
    getMcodeBrowserExtensionStatus: () => ipcRenderer.invoke(IPC_CHANNELS.MCODE_BROWSER_EXTENSION_STATUS),
    // mcode-browser：把扩展复制到固定文件夹并在文件管理器里选中
    revealMcodeBrowserManualExtension: () => ipcRenderer.invoke(IPC_CHANNELS.MCODE_BROWSER_REVEAL_MANUAL_EXTENSION),
    // mcode-browser：复制 chrome://extensions 或 edge://extensions 到剪贴板并启动对应浏览器
    openChromeExtensionsPage: (browser) => ipcRenderer.invoke(IPC_CHANNELS.MCODE_BROWSER_OPEN_CHROME_EXTENSIONS, browser),
    logout: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOGOUT),
    // 切换到登录窗口（销毁当前窗口，创建登录窗口）
    // source: 触发来源，用于日志追踪异常退出
    navigateToLogin: (source) => ipcRenderer.invoke(IPC_CHANNELS.AUTH_NAVIGATE_TO_LOGIN, source),
    // 登录成功后切换到主窗口（销毁登录窗口，创建主窗口）
    loginComplete: (user) => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOGIN_COMPLETE, user),
    // 监听登出事件（主窗口使用，设置窗口触发登出后通知主窗口）
    onLoggedOut: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.AUTH_LOGGED_OUT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.AUTH_LOGGED_OUT, handler);
    },
    openLogFile: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_LOG_FILE),
    getLogFilePath: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_LOG_FILE_PATH),
    uploadLog: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_UPLOAD_LOG),
    enqueueFeedbackLogUpload: (task) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_ENQUEUE_FEEDBACK_LOG, task),
    // 重启应用（支持指定启动后跳转的页面）
    relaunch: (options) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_RELAUNCH, options),
    setTrayVisible: (visible) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_SET_TRAY_VISIBLE, visible),
    getTrayVisible: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_GET_TRAY_VISIBLE),
    setRunOnStartup: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_SET_RUN_ON_STARTUP, enabled),
    getRunOnStartup: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_GET_RUN_ON_STARTUP),
    setKeepAwake: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_SET_KEEP_AWAKE, enabled),
    // Windows 文本类型“打开方式”增强登记
    setFileOpenWithEnhanced: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_SET_FILE_OPEN_WITH_ENHANCED, enabled),
    getFileOpenWithEnhanced: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_GET_FILE_OPEN_WITH_ENHANCED),
    startComputerUseRuntime: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_START_COMPUTER_USE_RUNTIME),
    setGlobalAccessShortcut: (globalAccessShortcut) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_SET_GLOBAL_ACCESS_SHORTCUT, globalAccessShortcut),
    getGlobalAccessShortcut: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_GET_GLOBAL_ACCESS_SHORTCUT),
    setShortcutOverrides: (overrides, enabled) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_SET_SHORTCUT_OVERRIDES, overrides, enabled),
    onShortcutsChanged: (callback) => {
        const handler = (_event, settings) => callback(settings);
        ipcRenderer.on(IPC_CHANNELS.DESKTOP_SHORTCUTS_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.DESKTOP_SHORTCUTS_CHANGED, handler);
    },
    openNotificationSettings: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_OPEN_NOTIFICATION_SETTINGS),
    getLanguage: () => userLocale,
    setLanguage: (language) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_SET_LANGUAGE, language),
    onLanguageChanged: (callback) => {
        desktopLanguageListeners.add(callback);
        return () => {
            desktopLanguageListeners.delete(callback);
        };
    },
    getLocalRuntimeDataDirInfo: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_GET_LOCAL_RUNTIME_DATA_DIR_INFO),
    relocateLocalRuntimeDataDir: (parentDir, options) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_RELOCATE_LOCAL_RUNTIME_DATA_DIR, parentDir, options),
    // 存储空间：统计在主进程异步执行，渲染进程只拿结果
    getStorageDataDir: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_STORAGE_USAGE_GET_DATA_DIR),
    scanStorageUsage: (options) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_STORAGE_USAGE_SCAN, options),
    measureStoragePaths: (paths) => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_STORAGE_USAGE_MEASURE_PATHS, paths),
    checkRuntimeReady: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_CHECK_READY),
    setRunawayGuardConfig: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_RUNAWAY_GUARD_CONFIG, config),
    setAccountHoldPolicy: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_ACCOUNT_HOLD_POLICY, config),
    setPromptSuggestionPolicy: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_PROMPT_SUGGESTION_POLICY, config),
    setGenUiPolicy: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_GEN_UI_POLICY, config),
    setAdvisorPolicy: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_ADVISOR_POLICY, config),
    setBunnyPolicy: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_BUNNY_POLICY, config),
    setToolResultCompactionConfig: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_TOOL_RESULT_COMPACTION_CONFIG, config),
    setBunnyContextConfig: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_BUNNY_CONTEXT_CONFIG, config),
    // `config` is the raw Apollo value (object, JSON string, or `undefined` when
    // the key is absent). Main owns validation and the last-valid fallback.
    setCollectionPolicyConfig: (config) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_COLLECTION_POLICY_CONFIG, config),
    createLocalAsrSession: async (handlers) => {
        const sessionId = createLocalAsrSessionId();
        let closed = false;
        const cleanup = () => {
            ipcRenderer.removeListener(IPC_CHANNELS.LOCAL_ASR_SESSION_EVENT, eventHandler);
            ipcRenderer.removeListener(IPC_CHANNELS.LOCAL_ASR_SESSION_CLOSED, closeHandler);
        };
        const eventHandler = (_event, payload) => {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload))
                return;
            const { sessionId: incomingSessionId, frame } = payload;
            if (incomingSessionId !== sessionId || !frame || typeof frame !== 'object')
                return;
            handlers.onFrame(frame);
        };
        const closeHandler = (_event, payload) => {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload))
                return;
            const { sessionId: incomingSessionId, reason } = payload;
            if (incomingSessionId !== sessionId)
                return;
            if (!closed) {
                closed = true;
                cleanup();
                handlers.onClose?.(typeof reason === 'string' ? reason : undefined);
            }
        };
        ipcRenderer.on(IPC_CHANNELS.LOCAL_ASR_SESSION_EVENT, eventHandler);
        ipcRenderer.on(IPC_CHANNELS.LOCAL_ASR_SESSION_CLOSED, closeHandler);
        const opened = (await ipcRenderer.invoke(IPC_CHANNELS.LOCAL_ASR_SESSION_OPEN, {
            sessionId,
        }));
        if (!opened?.success) {
            cleanup();
            throw new Error(opened?.error || 'Failed to create local ASR session');
        }
        return {
            sendFrame: (frame) => {
                if (closed)
                    return;
                ipcRenderer.send(IPC_CHANNELS.LOCAL_ASR_SESSION_FRAME, { sessionId, frame });
            },
            sendAudio: (data) => {
                if (closed)
                    return;
                ipcRenderer.send(IPC_CHANNELS.LOCAL_ASR_SESSION_AUDIO, { sessionId, data });
            },
            close: () => {
                if (closed)
                    return;
                closed = true;
                cleanup();
                ipcRenderer.send(IPC_CHANNELS.LOCAL_ASR_SESSION_CLOSE, { sessionId });
            },
        };
    },
    onRuntimeReady: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.RUNTIME_READY, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.RUNTIME_READY, handler);
    },
    onRuntimeFailed: (callback) => {
        const handler = (_, reason) => callback(reason);
        ipcRenderer.on(IPC_CHANNELS.RUNTIME_FAILED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.RUNTIME_FAILED, handler);
    },
    openArchonChat: () => ipcRenderer.invoke(IPC_CHANNELS.ARCHON_CHAT_OPEN),
    miniChatCreate: (chatId) => ipcRenderer.invoke(IPC_CHANNELS.MINI_CHAT_CREATE, chatId),
    miniChatClose: () => ipcRenderer.invoke(IPC_CHANNELS.MINI_CHAT_CLOSE),
    miniChatShow: () => ipcRenderer.invoke(IPC_CHANNELS.MINI_CHAT_SHOW),
    miniChatHide: () => ipcRenderer.invoke(IPC_CHANNELS.MINI_CHAT_HIDE),
    miniChatResize: (height) => ipcRenderer.invoke(IPC_CHANNELS.MINI_CHAT_RESIZE, height),
    miniChatSetIgnoreMouseEvents: (ignore) => ipcRenderer.invoke(IPC_CHANNELS.MINI_CHAT_SET_IGNORE_MOUSE_EVENTS, ignore),
    miniChatMaximize: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINI_CHAT_MAXIMIZE, params),
    ...(process.platform === 'darwin' || process.platform === 'win32'
        ? {
            bunnyCreateDesktopShortcut: () => ipcRenderer.invoke(IPC_CHANNELS.BUNNY_CREATE_DESKTOP_SHORTCUT),
        }
        : {}),
    // Independent Session windows
    sessionWindowOpen: (target) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_WINDOW_OPEN, target),
    sessionWindowOpenInMain: (target) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_WINDOW_OPEN_IN_MAIN, target),
    sessionWindowOpenSettingsInMain: (request) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_WINDOW_OPEN_SETTINGS_IN_MAIN, request),
    sessionWindowGetPresence: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_WINDOW_GET_PRESENCE),
    onSessionWindowPresenceChanged: (callback) => {
        const handler = (_, presence) => callback(presence);
        ipcRenderer.on(IPC_CHANNELS.SESSION_WINDOW_PRESENCE_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.SESSION_WINDOW_PRESENCE_CHANGED, handler);
    },
    // Main Window Actions (主窗口监听来自主进程的消息)
    onSelectChat: (callback) => {
        const handler = (_, params) => callback(params);
        ipcRenderer.on(IPC_CHANNELS.MAIN_WINDOW_SELECT_CHAT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MAIN_WINDOW_SELECT_CHAT, handler);
    },
    onMiniChatBlur: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.MINI_CHAT_BLUR, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MINI_CHAT_BLUR, handler);
    },
    onMiniChatFocus: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.MINI_CHAT_FOCUS, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MINI_CHAT_FOCUS, handler);
    },
    onScreenshotRequested: (callback) => {
        const handler = () => callback();
        ipcRenderer.on('screenshot:requested', handler);
        return () => ipcRenderer.removeListener('screenshot:requested', handler);
    },
    screenshotManageStorage: (action) => ipcRenderer.invoke(IPC_CHANNELS.SCREENSHOT_MANAGE_STORAGE, action),
    screenshotStart: (entry = 'button') => ipcRenderer.invoke(IPC_CHANNELS.SCREENSHOT_START, entry),
    screenshotOpenPermissionSettings: () => ipcRenderer.invoke(IPC_CHANNELS.SCREENSHOT_OPEN_PERMISSION_SETTINGS),
    capturePageRegion: (rect) => ipcRenderer.invoke(IPC_CHANNELS.SCREENSHOT_CAPTURE_PAGE_REGION, rect),
    ...(trackingRecorderEnabled ? { trackingRecorder: trackingRecorderAPI } : {}),
    // 系统通知（主进程 Notification API）
    showNotification: (options) => ipcRenderer.invoke(IPC_CHANNELS.NOTIFICATION_SHOW, options),
    ...(process.platform === 'win32'
        ? {
            dismissTaskUpdate: (source, sessionId) => ipcRenderer.invoke(IPC_CHANNELS.NOTIFICATION_TASK_VIEWED, { source, sessionId }),
        }
        : {}),
    // 监听通知点击事件；挂载前到达的事件由 preload 暂存，避免启动竞态丢失。
    onNotificationClick: (callback) => {
        notificationClickListeners.add(callback);
        for (const pending of pendingNotificationClicks.splice(0))
            callback(pending);
        return () => notificationClickListeners.delete(callback);
    },
    /**
     * 监听应用退出前事件
     * 当用户关闭应用时，主进程会先发送此事件，渲染进程可以执行清理操作
     * 渲染进程处理完毕后需要调用 confirmQuit() 确认退出
     */
    onBeforeQuit: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.APP_BEFORE_QUIT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.APP_BEFORE_QUIT, handler);
    },
    onQuitConfirmationRequest: (callback) => {
        const pending = new Map();
        const handler = (_event, requestId) => {
            if (typeof requestId !== 'string' || pending.has(requestId))
                return;
            const controller = new AbortController();
            pending.set(requestId, controller);
            const reply = (confirmed) => {
                pending.delete(requestId);
                if (!controller.signal.aborted) {
                    ipcRenderer.send(IPC_CHANNELS.APP_QUIT_CONFIRMATION_RESULT, { requestId, confirmed });
                }
            };
            try {
                // Proxy functions through contextBridge; AbortSignal itself is not transferable.
                const result = callback((listener) => {
                    controller.signal.addEventListener('abort', listener, { once: true });
                    return () => controller.signal.removeEventListener('abort', listener);
                });
                if (typeof result === 'boolean') {
                    reply(result);
                }
                else {
                    ipcRenderer.send(IPC_CHANNELS.APP_QUIT_CONFIRMATION_RESULT, { requestId, pending: true });
                    void result.then(reply, () => reply(false));
                }
            }
            catch {
                reply(false);
            }
        };
        const abort = (_event, requestId) => {
            pending.get(requestId)?.abort();
            pending.delete(requestId);
        };
        ipcRenderer.on(IPC_CHANNELS.APP_QUIT_CONFIRMATION_REQUEST, handler);
        ipcRenderer.on(IPC_CHANNELS.APP_QUIT_CONFIRMATION_ABORT, abort);
        return () => {
            for (const [requestId, controller] of pending) {
                ipcRenderer.send(IPC_CHANNELS.APP_QUIT_CONFIRMATION_RESULT, {
                    requestId,
                    confirmed: false,
                });
                controller.abort();
            }
            pending.clear();
            ipcRenderer.removeListener(IPC_CHANNELS.APP_QUIT_CONFIRMATION_REQUEST, handler);
            ipcRenderer.removeListener(IPC_CHANNELS.APP_QUIT_CONFIRMATION_ABORT, abort);
        };
    },
    /**
     * 确认退出应用
     * 渲染进程处理完退出前的清理工作后调用此方法确认退出
     */
    confirmQuit: () => ipcRenderer.send(IPC_CHANNELS.APP_CONFIRM_QUIT),
    /**
     * 请求恢复窗口到前台
     * 当有正在运行的任务需要显示确认弹窗时调用
     */
    bringToFront: () => ipcRenderer.send(IPC_CHANNELS.APP_BRING_TO_FRONT),
    /**
     * 监听 macOS Dock 文件拖放事件
     * 当用户将文件拖到 Dock 应用图标上时触发
     * @param callback 接收文件绝对路径
     */
    onDockFileOpened: (callback) => {
        const handler = (_, data) => {
            const filePaths = Array.isArray(data.filePaths)
                ? data.filePaths
                : data.filePath
                    ? [data.filePath]
                    : [];
            callback({
                filePaths,
                ...(data.selectedFileTokens ? { selectedFileTokens: data.selectedFileTokens } : {}),
            });
        };
        ipcRenderer.on(IPC_CHANNELS.DOCK_FILE_OPENED, handler);
        // The React consumer now exists; DOM load alone does not guarantee this.
        ipcRenderer.send(IPC_CHANNELS.DOCK_FILE_RECEIVER_READY, true);
        return () => {
            ipcRenderer.removeListener(IPC_CHANNELS.DOCK_FILE_OPENED, handler);
            ipcRenderer.send(IPC_CHANNELS.DOCK_FILE_RECEIVER_READY, false);
        };
    },
    // Sidebar terminal panel (interactive PTY)
    terminal: terminalAPI,
};
contextBridge.exposeInMainWorld('electronAPI', electronAPI);
contextBridge.exposeInMainWorld('electronObservability', electronObservability);
// Plugin appearance (plugin settings area, appearance settings). Main window only; Main also
// rejects calls from any other sender.
if (desktopWindowKind === 'main') {
    // A view can subscribe after the window was minimized or sent to the tray.
    let windowHidden;
    ipcRenderer.on(IPC_CHANNELS.PLUGIN_APPEARANCE_WINDOW_VISIBILITY, (_event, hidden) => {
        windowHidden = hidden === true;
    });
    const pluginAppearanceAPI = {
        list: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_LIST),
        select: (kind, ref) => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_SELECT, kind, ref),
        setSettings: (pluginKey, values) => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_SET_SETTINGS, pluginKey, values),
        setWallpaperAdjustments: (pluginKey, values) => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_SET_WALLPAPER_ADJUSTMENTS, pluginKey, values),
        resetPetPosition: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_RESET_PET_POSITION),
        listSystemFonts: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_LIST_SYSTEM_FONTS),
        listFontPreviews: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_LIST_FONT_PREVIEWS),
        refresh: () => ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_REFRESH),
        notifyFirstRender: () => ipcRenderer.send(IPC_CHANNELS.PLUGIN_APPEARANCE_NOTIFY_FIRST_RENDER),
        notifyAuthFailed: () => ipcRenderer.send(IPC_CHANNELS.PLUGIN_APPEARANCE_NOTIFY_AUTH_FAILED),
        reportPetSessions: (sessions) => ipcRenderer.send(IPC_CHANNELS.PLUGIN_APPEARANCE_REPORT_PET_SESSIONS, sessions),
        watchPetSessionsWanted: (callback) => {
            let watching = true;
            let changed = false;
            const handler = (_, wanted) => {
                changed = true;
                callback(wanted === true);
            };
            ipcRenderer.on(IPC_CHANNELS.PLUGIN_APPEARANCE_PET_SESSIONS_WANTED_CHANGED, handler);
            // A change that arrived first is newer than this answer.
            void ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_APPEARANCE_PET_SESSIONS_WANTED).then((wanted) => {
                if (watching && !changed)
                    callback(wanted === true);
            }, () => undefined);
            return () => {
                watching = false;
                ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_APPEARANCE_PET_SESSIONS_WANTED_CHANGED, handler);
            };
        },
        onOpenPluginSettings: (callback) => {
            const handler = (_, payload) => callback(payload);
            ipcRenderer.on(IPC_CHANNELS.PLUGIN_APPEARANCE_OPEN_SETTINGS, handler);
            return () => ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_APPEARANCE_OPEN_SETTINGS, handler);
        },
        onFillDraft: (callback) => {
            const handler = (_, payload) => callback(payload);
            ipcRenderer.on(IPC_CHANNELS.PLUGIN_APPEARANCE_FILL_DRAFT, handler);
            return () => ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_APPEARANCE_FILL_DRAFT, handler);
        },
        onWindowVisibility: (callback) => {
            const handler = (_, hidden) => callback(hidden === true);
            ipcRenderer.on(IPC_CHANNELS.PLUGIN_APPEARANCE_WINDOW_VISIBILITY, handler);
            if (windowHidden !== undefined)
                callback(windowHidden);
            return () => ipcRenderer.removeListener(IPC_CHANNELS.PLUGIN_APPEARANCE_WINDOW_VISIBILITY, handler);
        },
    };
    contextBridge.exposeInMainWorld('pluginAppearanceAPI', pluginAppearanceAPI);
}
// ============================================
// Always-on utility-process runtime transport bridge.
// The MessagePort itself cannot cross contextBridge, so the preload holds
// the port and exposes a minimal frame pipe: post / subscribe /
// subscribeDown. The port arrives via webContents.postMessage on
// RUNTIME_TRANSPORT_PORT_CHANNEL after the renderer calls requestPort().
// Only runtime-transport frames ride this pipe — no Node/Electron API leaks.
// ============================================
const RUNTIME_TRANSPORT_PORT_CHANNEL = 'runtime:transport-port';
// Sandboxed Electron preloads cannot require relative CommonJS modules, so
// this transport handshake must remain in the compiled single-file preload.
async function requestRuntimeTransport(options) {
    const result = await options.invoke();
    if (result?.mode === 'protocol') {
        return { mode: 'protocol', enabled: false, connected: false };
    }
    if (result?.connected !== true) {
        return {
            mode: 'direct',
            enabled: true,
            connected: false,
            ...(result?.terminal === true ? { terminal: true } : {}),
        };
    }
    if (options.hasPort()) {
        return { mode: 'direct', enabled: true, connected: true };
    }
    const connected = await options.waitForPort();
    return connected
        ? { mode: 'direct', enabled: true, connected: true }
        : { mode: 'direct', enabled: true, connected: false };
}
let runtimeTransportPort = null;
const runtimeTransportFrameListeners = new Set();
const runtimeTransportLostListeners = new Set();
let notifyRuntimeTransportPortReady = null;
function dropRuntimeTransportPort(message, cause) {
    if (runtimeTransportPort) {
        try {
            runtimeTransportPort.close();
        }
        catch {
            // Already closed with its renderer context.
        }
        runtimeTransportPort = null;
    }
    for (const listener of [...runtimeTransportLostListeners]) {
        try {
            listener(cause ? { message, cause } : { message });
        }
        catch {
            // Listener errors must not break the bridge.
        }
    }
}
ipcRenderer.on(RUNTIME_TRANSPORT_PORT_CHANNEL, (event) => {
    const port = event.ports[0];
    if (!port)
        return;
    if (runtimeTransportPort) {
        try {
            runtimeTransportPort.close();
        }
        catch {
            // Replacing a stale port; nothing else to release.
        }
    }
    runtimeTransportPort = port;
    port.onmessage = (messageEvent) => {
        for (const listener of [...runtimeTransportFrameListeners]) {
            try {
                listener(messageEvent.data);
            }
            catch {
                // Listener errors must not break the pipe for other listeners.
            }
        }
    };
    notifyRuntimeTransportPortReady?.();
    notifyRuntimeTransportPortReady = null;
});
ipcRenderer.on(IPC_CHANNELS.RUNTIME_TRANSPORT_LOST, (_event, info) => {
    // Forward only the known user-actionable cause; Main's other fields stay out of the page.
    const cause = typeof info === 'object' &&
        info !== null &&
        info.cause === 'agent_shell_discovery_stalled'
        ? 'agent_shell_discovery_stalled'
        : undefined;
    dropRuntimeTransportPort('runtime transport lost', cause);
});
const runtimeTransportAPI = {
    /**
     * Asks Main for the effective transport mode. Direct mode waits for the
     * transferred renderer port; protocol mode returns without allocating one.
     * The `enabled` field remains for older renderer bundles.
     */
    requestPort: () => requestRuntimeTransport({
        invoke: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_TRANSPORT_REQUEST_PORT),
        hasPort: () => runtimeTransportPort !== null,
        waitForPort: () => new Promise((resolve) => {
            let portReadyTimeout = null;
            const onPortReady = () => {
                if (portReadyTimeout)
                    clearTimeout(portReadyTimeout);
                resolve(true);
            };
            notifyRuntimeTransportPortReady = onPortReady;
            portReadyTimeout = setTimeout(() => {
                if (notifyRuntimeTransportPortReady === onPortReady) {
                    notifyRuntimeTransportPortReady = null;
                }
                resolve(runtimeTransportPort !== null);
            }, 10000);
        }),
    }),
    getCurrent: () => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_TRANSPORT_GET_CURRENT),
    requestSwitch: (targetMode) => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_TRANSPORT_REQUEST_SWITCH, targetMode),
    post: (frame) => {
        if (!runtimeTransportPort) {
            throw new Error('runtime transport port unavailable');
        }
        runtimeTransportPort.postMessage(frame);
    },
    subscribe: (listener) => {
        runtimeTransportFrameListeners.add(listener);
        return () => runtimeTransportFrameListeners.delete(listener);
    },
    subscribeLost: (listener) => {
        runtimeTransportLostListeners.add(listener);
        return () => runtimeTransportLostListeners.delete(listener);
    },
};
contextBridge.exposeInMainWorld('runtimeTransportAPI', runtimeTransportAPI);
const sshConnectionsAPI = {
    getOperationStates: () => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_OPERATION_STATES),
    onOperationState: (listener) => {
        const handler = (_event, state) => listener(state);
        ipcRenderer.on(IPC_CHANNELS.SSH_CONNECTIONS_OPERATION_STATE, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.SSH_CONNECTIONS_OPERATION_STATE, handler);
    },
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_LIST),
    add: (input, request) => request === undefined
        ? ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_ADD, input)
        : ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_ADD, input, request),
    cancelAdd: (requestId) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_CANCEL_ADD, requestId),
    onAddProgress: (listener) => {
        const handler = (_event, progress) => listener(progress);
        ipcRenderer.on(IPC_CHANNELS.SSH_CONNECTIONS_ADD_PROGRESS, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.SSH_CONNECTIONS_ADD_PROGRESS, handler);
    },
    update: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_UPDATE, input),
    setEnabled: (alias, enabled) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_SET_ENABLED, alias, enabled),
    remoteAccount: (alias, input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_REMOTE_ACCOUNT, alias, input),
    remove: (alias) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_REMOVE, alias),
    discover: () => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_DISCOVER),
    probe: (alias) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_PROBE, alias),
    connect: (alias) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_CONNECT, alias),
    setupCli: (alias) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_SETUP_CLI, alias),
    restartService: (alias, force) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_RESTART_SERVICE, alias, force === true),
    listDirectories: (alias, path) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_LIST_DIRECTORIES, alias, path),
    createDirectory: (alias, path) => ipcRenderer.invoke(IPC_CHANNELS.SSH_CONNECTIONS_CREATE_DIRECTORY, alias, path),
};
contextBridge.exposeInMainWorld('sshConnectionsAPI', sshConnectionsAPI);
/** How long a finished data read waits for its last chunks to arrive. */
const SSH_DATA_READ_TAIL_WAIT_MS = 5000;
const sshProjectsAPI = {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_LIST),
    create: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_CREATE, input),
    update: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_UPDATE, input),
    remove: (projectId) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_REMOVE, projectId),
    hashLocalAttachment: (path) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_HASH_LOCAL_ATTACHMENT, path),
    uploadAttachment: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_UPLOAD_ATTACHMENT, input),
    downloadFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_DOWNLOAD_FILE, input),
    openFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_OPEN_FILE, input),
    copyFilesToClipboard: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_COPY_FILES_TO_CLIPBOARD, input),
    checkWorkspaces: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_CHECK_WORKSPACES, input),
    openPortForward: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_PORT_FORWARD, input),
    openPreviewRelay: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_PREVIEW_RELAY, input),
    getRuntimeDataDir: (input) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_RUNTIME_DATA_DIR, input),
    cancelTransfer: (transferId) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_CANCEL_TRANSFER, transferId),
    dataChannelSelfTest: (projectId) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_DATA_CHANNEL_SELF_TEST, projectId),
    dataRead: async (readId, input, onChunk) => {
        // Chunks and the invoke reply travel separately: a burst of chunks (a cache hit replays
        // them synchronously) can still be in flight when the reply arrives. Keep listening until
        // every byte Main reported has been delivered.
        let received = 0;
        let onReceived = null;
        const receive = (_event, id, offset, bytes) => {
            if (id !== readId || typeof offset !== 'number' || !(bytes instanceof Uint8Array))
                return;
            onChunk(bytes, offset);
            received += bytes.byteLength;
            onReceived?.();
        };
        ipcRenderer.on(IPC_CHANNELS.SSH_PROJECTS_DATA_READ_CHUNK, receive);
        try {
            const result = await ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_DATA_READ, readId, input);
            if (result?.success && received < result.bytesRead) {
                await new Promise((resolve) => {
                    // A chunk that never arrives leaves the read short; the caller then falls back.
                    const timer = setTimeout(resolve, SSH_DATA_READ_TAIL_WAIT_MS);
                    onReceived = () => {
                        if (received < result.bytesRead)
                            return;
                        clearTimeout(timer);
                        resolve();
                    };
                });
            }
            return result;
        }
        finally {
            ipcRenderer.removeListener(IPC_CHANNELS.SSH_PROJECTS_DATA_READ_CHUNK, receive);
        }
    },
    cancelDataRead: (readId) => ipcRenderer.invoke(IPC_CHANNELS.SSH_PROJECTS_DATA_READ_CANCEL, readId),
    onProjectsChanged: (listener) => {
        const receive = () => listener();
        ipcRenderer.on(IPC_CHANNELS.SSH_PROJECTS_CHANGED, receive);
        return () => {
            ipcRenderer.removeListener(IPC_CHANNELS.SSH_PROJECTS_CHANGED, receive);
        };
    },
    onTransferProgress: (listener) => {
        const receive = (_event, progress) => listener(progress);
        ipcRenderer.on(IPC_CHANNELS.SSH_PROJECTS_TRANSFER_PROGRESS, receive);
        return () => {
            ipcRenderer.removeListener(IPC_CHANNELS.SSH_PROJECTS_TRANSFER_PROGRESS, receive);
        };
    },
};
contextBridge.exposeInMainWorld('sshProjectsAPI', sshProjectsAPI);
// Project-scoped SSH runtimes are independent from the process-owned local
// Runtime above. One preload may therefore hold several isolated ports.
const PROJECT_RUNTIME_TRANSPORT_PORT_CHANNEL = 'project-runtime:transport-port';
const projectRuntimePorts = new Map();
const projectRuntimeConnectionIds = new Map();
const projectRuntimeIntents = new Map();
// A fresh preload context must not accept a previous context's queued port.
const projectRuntimeIntentPrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let projectRuntimeIntentSequence = 0;
const projectRuntimeReadyListeners = new Map();
const projectRuntimeStatusListeners = new Map();
const projectRuntimeFrameListeners = new Map();
const projectRuntimeLostListeners = new Map();
const projectRuntimeFailedListeners = new Map();
const projectRuntimePortWaiters = new Map();
function readProjectRuntimeEvent(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const record = value;
    if (typeof record.runtimeId !== 'string')
        return null;
    return {
        runtimeId: record.runtimeId,
        ...(typeof record.message === 'string' ? { message: record.message } : {}),
        ...(typeof record.reasonCode === 'string' ? { reasonCode: record.reasonCode } : {}),
        ...(typeof record.connectionId === 'string' ? { connectionId: record.connectionId } : {}),
        ...(typeof record.transportIntentId === 'string'
            ? { transportIntentId: record.transportIntentId }
            : {}),
    };
}
function dropProjectRuntimePort(runtimeId, info) {
    const port = projectRuntimePorts.get(runtimeId);
    projectRuntimePorts.delete(runtimeId);
    projectRuntimeConnectionIds.delete(runtimeId);
    if (port) {
        try {
            port.close();
        }
        catch {
            // Already closed with its renderer context.
        }
    }
    if (!info)
        return;
    for (const listener of [...(projectRuntimeLostListeners.get(runtimeId) ?? [])]) {
        try {
            listener(info);
        }
        catch {
            // Listener errors must not break other project runtimes.
        }
    }
}
ipcRenderer.on(PROJECT_RUNTIME_TRANSPORT_PORT_CHANNEL, (event, payload) => {
    const metadata = readProjectRuntimeEvent(payload);
    const port = event.ports[0];
    if (!port)
        return;
    if (!metadata?.transportIntentId ||
        projectRuntimeIntents.get(metadata.runtimeId) !== metadata.transportIntentId ||
        (metadata.connectionId &&
            projectRuntimeConnectionIds.get(metadata.runtimeId) === metadata.connectionId)) {
        port.close();
        return;
    }
    // A genuine replacement also terminates pending requests on the old pipe.
    // This produces one false/true edge so EventBus replaces its stream once.
    dropProjectRuntimePort(metadata.runtimeId, projectRuntimePorts.has(metadata.runtimeId)
        ? { reasonCode: 'runtime_connection_replaced' }
        : undefined);
    projectRuntimePorts.set(metadata.runtimeId, port);
    if (metadata.connectionId) {
        projectRuntimeConnectionIds.set(metadata.runtimeId, metadata.connectionId);
    }
    port.onmessage = (messageEvent) => {
        if (projectRuntimePorts.get(metadata.runtimeId) !== port)
            return;
        for (const listener of [...(projectRuntimeFrameListeners.get(metadata.runtimeId) ?? [])]) {
            try {
                listener(messageEvent.data);
            }
            catch {
                // Listener errors must not break the pipe for other listeners.
            }
        }
    };
    for (const listener of [...(projectRuntimeReadyListeners.get(metadata.runtimeId) ?? [])]) {
        try {
            listener(metadata.connectionId ? { connectionId: metadata.connectionId } : {});
        }
        catch {
            // One observer must not interrupt the port handoff.
        }
    }
    for (const notify of [...(projectRuntimePortWaiters.get(metadata.runtimeId) ?? [])])
        notify(true);
    projectRuntimePortWaiters.delete(metadata.runtimeId);
});
function handleProjectRuntimeLost(_event, payload) {
    const metadata = readProjectRuntimeEvent(payload);
    if (!metadata)
        return;
    if (metadata.transportIntentId &&
        projectRuntimeIntents.get(metadata.runtimeId) !== metadata.transportIntentId)
        return;
    if (metadata.connectionId &&
        projectRuntimePorts.has(metadata.runtimeId) &&
        metadata.connectionId !== projectRuntimeConnectionIds.get(metadata.runtimeId))
        return;
    dropProjectRuntimePort(metadata.runtimeId, {
        ...(metadata.message ? { message: metadata.message } : {}),
        ...(metadata.reasonCode ? { reasonCode: metadata.reasonCode } : {}),
    });
}
function handleProjectRuntimeFailed(_event, payload) {
    const metadata = readProjectRuntimeEvent(payload);
    if (!metadata)
        return;
    if (metadata.transportIntentId &&
        projectRuntimeIntents.get(metadata.runtimeId) !== metadata.transportIntentId)
        return;
    // Older Main builds call this field `type`. Keep it on the failure path only.
    const legacyType = payload.type;
    const reasonCode = metadata.reasonCode ?? (typeof legacyType === 'string' ? legacyType : undefined);
    const info = {
        ...(metadata.message ? { message: metadata.message } : {}),
        ...(reasonCode ? { reasonCode } : {}),
    };
    for (const listener of [...(projectRuntimeFailedListeners.get(metadata.runtimeId) ?? [])]) {
        try {
            listener(info);
        }
        catch {
            // One recovery observer must not interrupt other observers.
        }
    }
}
ipcRenderer.on(IPC_CHANNELS.PROJECT_RUNTIME_STATUS, (_event, payload) => {
    const metadata = readProjectRuntimeEvent(payload);
    if (!metadata?.transportIntentId ||
        projectRuntimeIntents.get(metadata.runtimeId) !== metadata.transportIntentId)
        return;
    const status = { ...payload };
    delete status.transportIntentId;
    for (const listener of [...(projectRuntimeStatusListeners.get(metadata.runtimeId) ?? [])]) {
        try {
            listener(status);
        }
        catch {
            // Status observers are isolated from each other and from transport readiness.
        }
    }
});
ipcRenderer.on(IPC_CHANNELS.PROJECT_RUNTIME_TRANSPORT_LOST, handleProjectRuntimeLost);
ipcRenderer.on(IPC_CHANNELS.PROJECT_RUNTIME_FAILED, handleProjectRuntimeFailed);
const projectRuntimeTransportAPI = {
    requestPort: async (runtimeId) => {
        let intent = projectRuntimeIntents.get(runtimeId);
        if (!intent) {
            intent = `${projectRuntimeIntentPrefix}:${++projectRuntimeIntentSequence}`;
            projectRuntimeIntents.set(runtimeId, intent);
        }
        const isCurrent = () => projectRuntimeIntents.get(runtimeId) === intent;
        const hasPort = () => isCurrent() && projectRuntimePorts.has(runtimeId);
        const result = await requestRuntimeTransport({
            invoke: async () => {
                const ack = await ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RUNTIME_TRANSPORT_REQUEST_PORT, runtimeId, { transportIntentId: intent });
                if (!isCurrent())
                    return { mode: 'direct', enabled: true, connected: false };
                // Main can deliver a recovery port before an older request ACK settles.
                return hasPort() ? { mode: 'direct', enabled: true, connected: true } : ack;
            },
            hasPort,
            waitForPort: () => new Promise((resolve) => {
                let portReadyTimeout = null;
                const onPortReady = (ready) => {
                    if (portReadyTimeout)
                        clearTimeout(portReadyTimeout);
                    projectRuntimePortWaiters.get(runtimeId)?.delete(onPortReady);
                    resolve(ready && hasPort());
                };
                const waiters = projectRuntimePortWaiters.get(runtimeId) ?? new Set();
                waiters.add(onPortReady);
                projectRuntimePortWaiters.set(runtimeId, waiters);
                portReadyTimeout = setTimeout(() => onPortReady(hasPort()), 10000);
            }),
        });
        return isCurrent() ? result : { mode: 'direct', enabled: true, connected: false };
    },
    disconnect: async (runtimeId) => {
        const transportIntentId = projectRuntimeIntents.get(runtimeId);
        projectRuntimeIntents.delete(runtimeId);
        for (const notify of [...(projectRuntimePortWaiters.get(runtimeId) ?? [])])
            notify(false);
        projectRuntimePortWaiters.delete(runtimeId);
        dropProjectRuntimePort(runtimeId, { reasonCode: 'runtime_connection_stopped' });
        await ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RUNTIME_TRANSPORT_DISCONNECT, runtimeId, {
            transportIntentId,
        });
    },
    networkOnline: () => ipcRenderer.send(IPC_CHANNELS.PROJECT_RUNTIME_NETWORK_ONLINE),
    setActiveRuntime: (runtimeId) => ipcRenderer.send(IPC_CHANNELS.PROJECT_RUNTIME_ACTIVE_PROJECT, runtimeId),
    subscribeReady: (runtimeId, listener) => {
        const listeners = projectRuntimeReadyListeners.get(runtimeId) ?? new Set();
        listeners.add(listener);
        projectRuntimeReadyListeners.set(runtimeId, listeners);
        return () => {
            listeners.delete(listener);
            if (listeners.size === 0)
                projectRuntimeReadyListeners.delete(runtimeId);
        };
    },
    subscribeStatus: (runtimeId, listener) => {
        const listeners = projectRuntimeStatusListeners.get(runtimeId) ?? new Set();
        listeners.add(listener);
        projectRuntimeStatusListeners.set(runtimeId, listeners);
        return () => {
            listeners.delete(listener);
            if (listeners.size === 0)
                projectRuntimeStatusListeners.delete(runtimeId);
        };
    },
    getStatus: (runtimeId) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_RUNTIME_GET_STATUS, runtimeId),
    post: (runtimeId, frame) => {
        const port = projectRuntimePorts.get(runtimeId);
        if (!port)
            throw new Error('project runtime transport port unavailable');
        port.postMessage(frame);
    },
    subscribe: (runtimeId, listener) => {
        const listeners = projectRuntimeFrameListeners.get(runtimeId) ?? new Set();
        listeners.add(listener);
        projectRuntimeFrameListeners.set(runtimeId, listeners);
        return () => {
            listeners.delete(listener);
            if (listeners.size === 0)
                projectRuntimeFrameListeners.delete(runtimeId);
        };
    },
    subscribeLost: (runtimeId, listener) => {
        const listeners = projectRuntimeLostListeners.get(runtimeId) ?? new Set();
        listeners.add(listener);
        projectRuntimeLostListeners.set(runtimeId, listeners);
        return () => {
            listeners.delete(listener);
            if (listeners.size === 0)
                projectRuntimeLostListeners.delete(runtimeId);
        };
    },
    subscribeFailed: (runtimeId, listener) => {
        const listeners = projectRuntimeFailedListeners.get(runtimeId) ?? new Set();
        listeners.add(listener);
        projectRuntimeFailedListeners.set(runtimeId, listeners);
        return () => {
            listeners.delete(listener);
            if (listeners.size === 0)
                projectRuntimeFailedListeners.delete(runtimeId);
        };
    },
};
contextBridge.exposeInMainWorld('projectRuntimeTransportAPI', projectRuntimeTransportAPI);
// The sandbox's browser global is intentionally structural: preload is compiled without DOM lib.
const networkEventTarget = globalThis;
networkEventTarget.addEventListener?.('online', projectRuntimeTransportAPI.networkOnline);
// ============================================
// 同步暴露平台信息（无需 IPC，立即可用）
// 渲染进程可以通过 window.electronPlatform 同步访问
// ============================================
contextBridge.exposeInMainWorld('electronPlatform', platformInfo);
if (desktopWindowKind === 'main') {
    const browserWebviewHostAPI = {
        onGuestInteraction: (listener) => {
            const receive = () => listener();
            ipcRenderer.on('browser-webview:interaction', receive);
            return () => ipcRenderer.removeListener('browser-webview:interaction', receive);
        },
        onAgentPointer: (listener) => {
            const receive = (_event, id) => listener(id);
            ipcRenderer.on('browser-webview:agent-pointer', receive);
            return () => ipcRenderer.removeListener('browser-webview:agent-pointer', receive);
        },
        ready: () => ipcRenderer.invoke('browser-webview:ready'),
        takeOver: (id) => ipcRenderer.send('browser-webview:take-over', id),
        applied: (id, revision) => ipcRenderer.send('browser-webview:applied', id, revision),
        onSnapshot: (listener) => {
            const receive = (_event, snapshot) => listener(snapshot);
            ipcRenderer.on('browser-webview:snapshot', receive);
            return () => ipcRenderer.removeListener('browser-webview:snapshot', receive);
        },
    };
    contextBridge.exposeInMainWorld('browserWebviewHostAPI', browserWebviewHostAPI);
    const genUiSandboxAPI = {
        create: () => ipcRenderer.invoke('gen-ui-sandbox:create'),
        destroy: (sandboxId) => ipcRenderer.send('gen-ui-sandbox:destroy', sandboxId),
        consumeGesture: (sandboxId, context) => ipcRenderer.invoke('gen-ui-sandbox:consume-gesture', sandboxId, context),
        exportCard: (request) => ipcRenderer.invoke('gen-ui-sandbox:export', request),
        onClosed: (listener) => {
            const receive = (_event, closed) => listener(closed);
            ipcRenderer.on('gen-ui-sandbox:closed', receive);
            return () => ipcRenderer.removeListener('gen-ui-sandbox:closed', receive);
        },
    };
    contextBridge.exposeInMainWorld('genUiSandboxAPI', genUiSandboxAPI);
    const browserTelemetryAPI = {
        reportTelemetry: (batch) => ipcRenderer.send(IPC_CHANNELS.BROWSER_TELEMETRY_REPORT, batch),
        onDiagnosticsRequest: (provider) => {
            const respond = (_event, requestId) => {
                let state = null;
                try {
                    state = provider();
                }
                catch {
                    state = null;
                }
                ipcRenderer.send(IPC_CHANNELS.BROWSER_TELEMETRY_DIAGNOSTICS_RESPONSE, requestId, state);
            };
            ipcRenderer.on(IPC_CHANNELS.BROWSER_TELEMETRY_DIAGNOSTICS_REQUEST, respond);
            return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_TELEMETRY_DIAGNOSTICS_REQUEST, respond);
        },
    };
    contextBridge.exposeInMainWorld('browserTelemetryAPI', browserTelemetryAPI);
}
const embeddedBrowserAPI = {
    create: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_CREATE, params),
    show: (bounds, params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_SHOW, bounds, params),
    setBounds: (bounds, params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_SET_BOUNDS, bounds, params),
    setDevicePreviewMode: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_SET_DEVICE_PREVIEW_MODE, params),
    updateDevicePreview: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_UPDATE_DEVICE_PREVIEW, params),
    hide: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_HIDE, params),
    destroy: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_DESTROY, params),
    adoptSession: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_ADOPT_SESSION, params),
    getState: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_GET_STATE, params),
    executeTool: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_EXECUTE_TOOL, params),
    navigate: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_NAVIGATE, params),
    goBack: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_GO_BACK, params),
    goForward: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_GO_FORWARD, params),
    reload: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_RELOAD, params),
    forceReload: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_FORCE_RELOAD, params),
    setZoom: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_SET_ZOOM, params),
    screenshot: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_SCREENSHOT, params),
    clearCookies: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_CLEAR_COOKIES, params),
    clearCache: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_CLEAR_CACHE, params),
    setCommentMode: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_SET_COMMENT_MODE, params),
    openDevTools: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_OPEN_DEVTOOLS, params),
    /** A page asks the host to toggle comments or focus the composer. */
    onCommentHostRequest: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, tabId, action } = payload;
            if (typeof tabId !== 'number')
                return;
            if (action !== 'toggle' && action !== 'compose')
                return;
            callback({ sessionId: typeof sessionId === 'string' ? sessionId : null, tabId, action });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_HOST_REQUEST, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_HOST_REQUEST, handler);
    },
    clearComments: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_CLEAR_COMMENTS, params),
    resolveSentComments: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_RESOLVE_SENT_COMMENTS, params),
    removeComment: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_REMOVE_COMMENT, params),
    updateCommentVoice: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_VOICE_UPDATE, params),
    setCommentHostObstacle: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_HOST_OBSTACLE, params),
    onCommentModeExited: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, tabId, modeId } = payload;
            if (typeof tabId !== 'number' || !Number.isInteger(tabId))
                return;
            if (sessionId !== null && typeof sessionId !== 'string')
                return;
            if (typeof modeId !== 'string' || !modeId)
                return;
            callback({ sessionId, tabId, modeId });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_MODE_EXITED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_MODE_EXITED, handler);
    },
    onCommentVoiceRequest: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, tabId, action } = payload;
            if (typeof tabId !== 'number')
                return;
            if (action !== 'start' && action !== 'stop' && action !== 'cancel')
                return;
            callback({ sessionId: typeof sessionId === 'string' ? sessionId : null, tabId, action });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_VOICE_REQUEST, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_COMMENT_VOICE_REQUEST, handler);
    },
    ackCommentEvents: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_ACK_COMMENT_EVENTS, params),
    openExternal: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_OPEN_EXTERNAL, params),
    listLocalServers: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_LIST_LOCAL_SERVERS, params),
    onAgentAction: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, action, pluginId } = payload;
            if (typeof sessionId !== 'string' || typeof action !== 'string')
                return;
            callback({
                sessionId,
                action,
                ...(typeof pluginId === 'string' && pluginId ? { pluginId } : {}),
            });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_AGENT_ACTION, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_AGENT_ACTION, handler);
    },
    /** The user takes over the tab the Agent controls in this session. */
    takeOver: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_TAKE_OVER, params),
    /** Theme, typography and copy for the takeover pill drawn in the controlled page. */
    consumePendingReveal: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_CONSUME_PENDING_REVEAL, params),
    describeTabs: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_DESCRIBE_TABS, params),
    onControlChanged: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, mode, controlledTabId } = payload;
            if (typeof sessionId !== 'string')
                return;
            if (mode !== 'idle' && mode !== 'agent' && mode !== 'user')
                return;
            callback({
                sessionId,
                mode,
                controlledTabId: typeof controlledTabId === 'number' ? controlledTabId : null,
            });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_CONTROL_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_CONTROL_CHANGED, handler);
    },
    onInputBlocked: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, tabId } = payload;
            if (typeof sessionId !== 'string' || typeof tabId !== 'number')
                return;
            callback({ sessionId, tabId });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_INPUT_BLOCKED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_INPUT_BLOCKED, handler);
    },
    findInPage: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_FIND_IN_PAGE, params),
    stopFindInPage: (params) => ipcRenderer.invoke(IPC_CHANNELS.EMBEDDED_BROWSER_STOP_FIND_IN_PAGE, params),
    onFindResult: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const raw = payload;
            if (typeof raw.tabId !== 'number' ||
                typeof raw.text !== 'string' ||
                typeof raw.requestId !== 'number' ||
                typeof raw.activeMatchOrdinal !== 'number' ||
                typeof raw.matches !== 'number') {
                return;
            }
            callback({
                sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
                tabId: raw.tabId,
                text: raw.text,
                requestId: raw.requestId,
                activeMatchOrdinal: raw.activeMatchOrdinal,
                matches: raw.matches,
                finalUpdate: raw.finalUpdate === true,
            });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_FIND_RESULT, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_FIND_RESULT, handler);
    },
    onFindRequested: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, tabId } = payload;
            if (typeof tabId !== 'number')
                return;
            callback({ sessionId: typeof sessionId === 'string' ? sessionId : null, tabId });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_FIND_REQUESTED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_FIND_REQUESTED, handler);
    },
    /** Main rebuilt (or failed to rebuild) a tab whose webview page was lost. */
    onTabRecovered: (callback) => {
        const handler = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const { sessionId, tabId, recovered } = payload;
            if (typeof tabId !== 'number')
                return;
            callback({
                sessionId: typeof sessionId === 'string' ? sessionId : null,
                tabId,
                recovered: recovered === true,
            });
        };
        ipcRenderer.on(IPC_CHANNELS.EMBEDDED_BROWSER_TAB_RECOVERED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.EMBEDDED_BROWSER_TAB_RECOVERED, handler);
    },
};
contextBridge.exposeInMainWorld('embeddedBrowserAPI', embeddedBrowserAPI);
const openMiniApp = (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_OPEN, params);
// Host-only bridge. This file is an unbundled sandbox preload: keep imports type-only.
let miniAppHostEpoch = null;
let miniAppHostHandshakeSequence = 0;
let miniAppHostOpenHandler = null;
let miniAppHostCancelHandler = null;
ipcRenderer.on(IPC_CHANNELS.MINIAPP_HOST_OPEN_REQUEST, async (_event, request) => {
    if (!request || typeof request.epoch !== 'string' || typeof request.requestId !== 'string')
        return;
    const epoch = request.epoch;
    let result = { success: false, code: 'host_unavailable' };
    try {
        if (epoch === miniAppHostEpoch && miniAppHostOpenHandler) {
            result = await miniAppHostOpenHandler({
                requestId: request.requestId,
                target: request.target,
            });
        }
    }
    catch {
        result = { success: false, code: 'result_unknown' };
    }
    try {
        ipcRenderer.send(IPC_CHANNELS.MINIAPP_HOST_OPEN_REPLY, {
            epoch,
            requestId: request.requestId,
            result,
        });
    }
    catch {
        // Main settles the original call when this document ends.
    }
});
ipcRenderer.on(IPC_CHANNELS.MINIAPP_HOST_OPEN_CANCEL, (_event, request) => {
    if (request?.epoch !== miniAppHostEpoch || typeof request?.requestId !== 'string')
        return;
    try {
        miniAppHostCancelHandler?.(request.requestId);
    }
    catch {
        /* cancellation is best-effort */
    }
});
const miniAppHost = {
    async handshake() {
        const sequence = ++miniAppHostHandshakeSequence;
        miniAppHostEpoch = null;
        let response;
        try {
            response = await ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_HOST_HANDSHAKE);
        }
        catch {
            return { success: false, code: 'host_unavailable' };
        }
        if (sequence !== miniAppHostHandshakeSequence) {
            return { success: false, code: 'host_unavailable' };
        }
        if (response?.success === true && typeof response.epoch === 'string') {
            miniAppHostEpoch = response.epoch;
            return { success: true, epoch: response.epoch };
        }
        miniAppHostEpoch = null;
        return { success: false, code: 'host_unavailable' };
    },
    publish(epoch, state) {
        if (epoch !== miniAppHostEpoch)
            return;
        ipcRenderer.send(IPC_CHANNELS.MINIAPP_HOST_PUBLISH, { epoch, state });
    },
    onOpenRequest(handler) {
        miniAppHostOpenHandler = handler;
        return () => {
            if (miniAppHostOpenHandler === handler)
                miniAppHostOpenHandler = null;
        };
    },
    onCancelOpen(handler) {
        miniAppHostCancelHandler = handler;
        return () => {
            if (miniAppHostCancelHandler === handler)
                miniAppHostCancelHandler = null;
        };
    },
};
let miniAppAppendHandler = null;
// Install before React mounts so an unavailable receiver returns a result instead of losing a request.
ipcRenderer.on(IPC_CHANNELS.MINIAPP_COMPOSER_REQUEST, async (_event, request) => {
    let result = { success: false, code: 'target_unavailable' };
    try {
        if (miniAppAppendHandler) {
            result = await miniAppAppendHandler(request);
        }
    }
    catch {
        result = { success: false, code: 'result_unknown' };
    }
    try {
        ipcRenderer.send(IPC_CHANNELS.MINIAPP_COMPOSER_REPLY, {
            requestId: request.requestId,
            result,
        });
    }
    catch {
        // The Host document may be exiting. Main settles its outstanding request on document teardown.
    }
});
const miniAppComposer = {
    onAppendRequest: (handler) => {
        miniAppAppendHandler = handler;
        return () => {
            if (miniAppAppendHandler === handler)
                miniAppAppendHandler = null;
        };
    },
};
let miniAppToolPermissionHandler = null;
let miniAppToolPermissionCancelHandler = null;
// Install before React mounts so Main learns "no Host UI" (null) instead of waiting.
ipcRenderer.on(IPC_CHANNELS.MINIAPP_TOOL_PERMISSION_REQUEST, async (_event, request) => {
    let result = null;
    try {
        if (miniAppToolPermissionHandler)
            result = await miniAppToolPermissionHandler(request);
    }
    catch {
        // A Host UI failure never allows; Main reads a malformed answer as a deny.
        result = { decision: 'deny' };
    }
    try {
        ipcRenderer.send(IPC_CHANNELS.MINIAPP_TOOL_PERMISSION_REPLY, {
            requestId: request.requestId,
            result,
        });
    }
    catch {
        // The Host document may be exiting. Main settles its outstanding request on document teardown.
    }
});
ipcRenderer.on(IPC_CHANNELS.MINIAPP_TOOL_PERMISSION_CANCEL, (_event, message) => {
    const requestId = message?.requestId;
    if (typeof requestId === 'string')
        miniAppToolPermissionCancelHandler?.(requestId);
});
const miniAppToolPermission = {
    onRequest: (handler) => {
        miniAppToolPermissionHandler = handler;
        return () => {
            if (miniAppToolPermissionHandler === handler)
                miniAppToolPermissionHandler = null;
        };
    },
    onCancel: (handler) => {
        miniAppToolPermissionCancelHandler = handler;
        return () => {
            if (miniAppToolPermissionCancelHandler === handler)
                miniAppToolPermissionCancelHandler = null;
        };
    },
};
let miniAppOpenSessionHandler = null;
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
// Install before React mounts so Main learns "no Host UI yet" instead of waiting out its bound.
// The sandboxed preload cannot load `@mavis/shared` at runtime, so the field checks mirror
// `MiniAppAgentOpenSessionMessage` by hand.
ipcRenderer.on(IPC_CHANNELS.MINIAPP_AGENT_OPEN_SESSION, async (_event, message) => {
    const { requestId, hostSessionId, sessionId } = (message ?? {});
    if (!isNonEmptyString(requestId))
        return;
    if (!isNonEmptyString(hostSessionId) || !isNonEmptyString(sessionId))
        return;
    let result;
    try {
        const handler = miniAppOpenSessionHandler;
        const shown = handler ? await handler({ hostSessionId, sessionId }) : false;
        result = shown === true ? { ok: true } : { ok: false, code: 'target_unavailable' };
    }
    catch {
        // A Host UI failure must not surface in the preload; the tab may or may not be shown.
        result = { ok: false, code: 'result_unknown' };
    }
    try {
        ipcRenderer.send(IPC_CHANNELS.MINIAPP_AGENT_OPEN_SESSION_REPLY, {
            requestId,
            result,
        });
    }
    catch {
        // The Host document may be exiting. Main settles its outstanding request on document teardown.
    }
});
const miniAppAgentSessions = {
    onOpenRequest: (handler) => {
        miniAppOpenSessionHandler = handler;
        return () => {
            if (miniAppOpenSessionHandler === handler)
                miniAppOpenSessionHandler = null;
        };
    },
    notifyClosed: ({ hostSessionId, sessionId }) => {
        ipcRenderer.send(IPC_CHANNELS.MINIAPP_AGENT_PANEL_CLOSED, { hostSessionId, sessionId });
    },
};
// Hand-written mirror of `MiniAppSleptEvent` (see the sandbox note above); only contract fields
// reach the Host UI. `satisfies` keeps the reason set in step with `MiniAppSleepReason`.
const MINIAPP_SLEEP_REASON_SET = {
    'count-cap': true,
    'pressure-moderate': true,
    'pressure-critical': true,
};
const isMiniAppSleepReasonValue = (value) => typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(MINIAPP_SLEEP_REASON_SET, value);
const readMiniAppSleptEvent = (value) => {
    if (!value || typeof value !== 'object')
        return null;
    const { pluginId, displayName, reason, unit, notify } = value;
    if (!isNonEmptyString(pluginId))
        return null;
    if (displayName !== undefined && typeof displayName !== 'string')
        return null;
    if (!isMiniAppSleepReasonValue(reason))
        return null;
    if ((unit !== 'page' && unit !== 'app') || typeof notify !== 'boolean')
        return null;
    return { pluginId, ...(displayName !== undefined ? { displayName } : {}), reason, unit, notify };
};
const onMiniAppSlept = (listener) => {
    const forward = (_event, message) => {
        const event = readMiniAppSleptEvent(message);
        if (event)
            listener(event);
    };
    ipcRenderer.on(IPC_CHANNELS.MINIAPP_SLEPT, forward);
    return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.MINIAPP_SLEPT, forward);
    };
};
const miniAppAPI = {
    pagePreviews: (request) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_PREVIEW_CACHE, request),
    presentWidget: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_WIDGET, params),
    host: miniAppHost,
    agentSessions: miniAppAgentSessions,
    composer: miniAppComposer,
    capturePreview: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_PREVIEW, params),
    onPresentationChanged: (callback) => {
        const listener = (_event, event) => callback(event);
        ipcRenderer.on(IPC_CHANNELS.MINIAPP_PRESENTATION_CHANGED, listener);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MINIAPP_PRESENTATION_CHANGED, listener);
    },
    onPreviewCaptured: (callback) => {
        const listener = (_event, snapshot) => callback(snapshot);
        ipcRenderer.on(IPC_CHANNELS.MINIAPP_PREVIEW_CAPTURED, listener);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MINIAPP_PREVIEW_CAPTURED, listener);
    },
    toolPermission: miniAppToolPermission,
    list: () => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_LIST),
    open: openMiniApp,
    present: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_PRESENT, params),
    refresh: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_REFRESH, params),
    stop: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_STOP, params),
    close: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_CLOSE, params),
    detach: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_DETACH, params),
    attach: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_ATTACH, params),
    applyUpdate: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_APPLY_UPDATE, params),
    listPermissions: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_PERMISSIONS_LIST, params),
    setPermission: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_PERMISSIONS_SET, params),
    submitPermissions: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_PERMISSIONS_SUBMIT, params),
    /** `{ pluginId }` when one Mini App's grants changed, `{}` when every Mini App's may have. */
    onPermissionsChanged: (listener) => {
        const forward = (_event, change) => listener(change);
        ipcRenderer.on(IPC_CHANNELS.MINIAPP_PERMISSIONS_CHANGED, forward);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.MINIAPP_PERMISSIONS_CHANGED, forward);
    },
    getAutostart: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_AUTOSTART_GET, params),
    setAutostart: (params) => ipcRenderer.invoke(IPC_CHANNELS.MINIAPP_AUTOSTART_SET, params),
    onSlept: onMiniAppSlept,
};
contextBridge.exposeInMainWorld('miniAppAPI', miniAppAPI);
const browserProfileImportAPI = {
    listProfiles: (source) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PROFILE_IMPORT_LIST, source),
    importCookies: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PROFILE_IMPORT_START, params),
    cancel: (requestId) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PROFILE_IMPORT_CANCEL, { requestId }),
    onProgress: (callback) => {
        const listener = (_event, progress) => callback(progress);
        ipcRenderer.on(IPC_CHANNELS.BROWSER_PROFILE_IMPORT_PROGRESS, listener);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_PROFILE_IMPORT_PROGRESS, listener);
    },
};
contextBridge.exposeInMainWorld('browserProfileImportAPI', browserProfileImportAPI);
const browserHistoryAPI = {
    queryVisits: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_QUERY_VISITS, params),
    queryUrls: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_QUERY_URLS, params),
    deleteVisits: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_DELETE_VISITS, params),
    restoreVisits: (snapshot) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_RESTORE_VISITS, snapshot),
    clear: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_CLEAR, params),
    getRetention: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_GET_RETENTION),
    previewRetention: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_PREVIEW_RETENTION, params),
    setRetention: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_SET_RETENTION, params),
    listBookmarks: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_BOOKMARKS_LIST),
    addBookmark: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_BOOKMARKS_ADD, params),
    removeBookmark: (params) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_BOOKMARKS_REMOVE, params),
    onChanged: (callback) => {
        const listener = (_event, change) => callback(change);
        ipcRenderer.on(IPC_CHANNELS.BROWSER_HISTORY_CHANGED, listener);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_HISTORY_CHANGED, listener);
    },
};
contextBridge.exposeInMainWorld('browserHistoryAPI', browserHistoryAPI);
const updaterOpenModalCallbacks = new Set();
let updaterOpenModalPending = false;
// 登录页和首次引导页会异步加载更新 UI。preload 先接住菜单事件，
// renderer 注册监听后再交付，避免用户快速点击时事件丢失。
ipcRenderer.on(IPC_CHANNELS.UPDATER_OPEN_MODAL, () => {
    if (updaterOpenModalCallbacks.size === 0) {
        updaterOpenModalPending = true;
        return;
    }
    for (const callback of updaterOpenModalCallbacks)
        callback();
});
const updaterAPI = {
    getTestBranchInfo: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_BRANCH_INFO),
    queryTestBranch: (branch) => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_BRANCH_QUERY, branch),
    switchTestBranch: (branch) => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_BRANCH_SWITCH, branch),
    checkForUpdates: (options) => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_CHECK, options),
    // 用户确认后下载更新
    downloadUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_DOWNLOAD),
    quitAndInstall: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_INSTALL),
    // 设置是否自动安装更新（由 Apollo agentConfig.autoUpdateDesktopVersion 推送）
    setAutoUpdate: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_SET_AUTO_UPDATE, enabled),
    getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_GET_VERSION),
    onStatusChange: (callback) => {
        const handler = (_, event) => callback(event);
        ipcRenderer.on(IPC_CHANNELS.UPDATER_STATUS, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATER_STATUS, handler);
    },
    // 监听打开更新弹窗事件（由菜单栏触发）
    onOpenModal: (callback) => {
        updaterOpenModalCallbacks.add(callback);
        if (updaterOpenModalPending) {
            updaterOpenModalPending = false;
            callback();
        }
        return () => {
            updaterOpenModalCallbacks.delete(callback);
        };
    },
};
contextBridge.exposeInMainWorld('updaterAPI', updaterAPI);
// ============================================
// Deep Link API
// 用于接收从网页唤起时传递的参数
// ============================================
const deepLinkAPI = {
    onDeepLink: (callback) => {
        const handler = (_, action) => callback(action);
        ipcRenderer.on(IPC_CHANNELS.DEEPLINK_RECEIVED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.DEEPLINK_RECEIVED, handler);
    },
    // 拉取冷启动 / 登录阶段暂存的 share 深链（读取即清空）
    consumePendingShareLink: () => ipcRenderer.invoke(IPC_CHANNELS.DEEPLINK_CONSUME_PENDING_SHARE),
    // 监听主窗口聚焦时在剪贴板中识别到的分享链接
    onShareLinkDetected: (callback) => {
        const handler = (_, payload) => callback(payload);
        ipcRenderer.on(IPC_CHANNELS.SHARE_LINK_DETECTED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.SHARE_LINK_DETECTED, handler);
    },
    // 拉取本窗口尚未送达的剪贴板识别结果（读取即清空），覆盖渲染层订阅前的首次聚焦
    consumePendingShareLinkDetection: () => ipcRenderer.invoke(IPC_CHANNELS.SHARE_LINK_CONSUME_PENDING_DETECTION),
    takePendingBunnyOpen: () => ipcRenderer.invoke(IPC_CHANNELS.DEEPLINK_TAKE_BUNNY_OPEN),
    completeBunnyOpen: (requestId, sessionId) => ipcRenderer.invoke(IPC_CHANNELS.DEEPLINK_COMPLETE_BUNNY_OPEN, requestId, sessionId),
    // Claim the directory from the latest `workspace/open` link; null once taken.
    takePendingWorkspaceOpen: () => ipcRenderer.invoke(IPC_CHANNELS.DEEPLINK_TAKE_WORKSPACE_OPEN),
    // Claim the plugin name from the latest `plugin/try` link; null once taken.
    takePendingPluginTry: () => ipcRenderer.invoke(IPC_CHANNELS.DEEPLINK_TAKE_PLUGIN_TRY),
    // Claim the plugin name from the latest `plugin/marketplace` link; null once taken.
    takePendingPluginMarketplace: () => ipcRenderer.invoke(IPC_CHANNELS.DEEPLINK_TAKE_PLUGIN_MARKETPLACE),
    // Claim the target tab from the latest `settings/connection` link; null once taken.
    takePendingConnectionSettings: () => ipcRenderer.invoke(IPC_CHANNELS.DEEPLINK_TAKE_CONNECTION_SETTINGS),
};
contextBridge.exposeInMainWorld('deepLinkAPI', deepLinkAPI);
const fileToolAPI = {
    stageAttachment: (fileName, bytes) => ipcRenderer.invoke(IPC_CHANNELS.FILE_STAGE_ATTACHMENT, fileName, bytes),
    saveWorkbook: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_SAVE_WORKBOOK, params),
    read: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_READ, params),
    write: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_WRITE, params),
    edit: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_EDIT, params),
    multiEdit: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_MULTI_EDIT, params),
    glob: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_GLOB, params),
    grep: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_GREP, params),
    list: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_LIST, params),
    stat: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_STAT, params),
    delete: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_DELETE, params),
    move: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_MOVE, params),
    copy: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_COPY, params),
    trash: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_TRASH, params),
    download: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_DOWNLOAD, params),
    upload: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_UPLOAD, params),
    chmod: (params) => ipcRenderer.invoke(IPC_CHANNELS.FILE_CHMOD, params),
};
contextBridge.exposeInMainWorld('fileToolAPI', fileToolAPI);
// ============================================
// Logger API
// 用于渲染进程上报关键日志到主进程
// ============================================
const loggerAPI = {
    debug: (message, data, options) => ipcRenderer.invoke(IPC_CHANNELS.LOGGER_LOG, {
        level: 'debug',
        message,
        data,
        category: options?.category,
        filenamePrefix: options?.filenamePrefix,
    }),
    info: (message, data, options) => ipcRenderer.invoke(IPC_CHANNELS.LOGGER_LOG, {
        level: 'info',
        message,
        data,
        category: options?.category,
        filenamePrefix: options?.filenamePrefix,
    }),
    warn: (message, data, options) => ipcRenderer.invoke(IPC_CHANNELS.LOGGER_LOG, {
        level: 'warn',
        message,
        data,
        category: options?.category,
        filenamePrefix: options?.filenamePrefix,
    }),
    error: (message, data, options) => ipcRenderer.invoke(IPC_CHANNELS.LOGGER_LOG, {
        level: 'error',
        message,
        data,
        category: options?.category,
        filenamePrefix: options?.filenamePrefix,
    }),
};
contextBridge.exposeInMainWorld('loggerAPI', loggerAPI);
// ============================================
// Document Preview API
// Keeps filesystem paths in the trusted main process after source opening.
// ============================================
const pptxCorePorts = new Map();
const pptxCoreFrameListeners = new Set();
const PPTX_CORE_OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,255}$/u;
function decodePptxCoreCapability(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return null;
    const input = value;
    const keys = Object.keys(input).sort();
    if (keys.join(',') !== ['coreSessionId', 'nonce', 'schema'].sort().join(','))
        return null;
    if (input.schema !== 'mavis.pptx_core_session.v1' ||
        typeof input.coreSessionId !== 'string' ||
        !PPTX_CORE_OPAQUE_ID.test(input.coreSessionId) ||
        typeof input.nonce !== 'string' ||
        !PPTX_CORE_OPAQUE_ID.test(input.nonce)) {
        return null;
    }
    return Object.freeze({
        schema: 'mavis.pptx_core_session.v1',
        coreSessionId: input.coreSessionId,
        nonce: input.nonce,
    });
}
function closePptxCorePort(coreSessionId) {
    const current = pptxCorePorts.get(coreSessionId);
    if (!current)
        return;
    pptxCorePorts.delete(coreSessionId);
    try {
        current.port.close();
    }
    catch {
        // The renderer context or main peer already closed the data plane.
    }
}
ipcRenderer.on(IPC_CHANNELS.DOCUMENT_PREVIEW_PPTX_CORE_PORT, (event, payload) => {
    const capability = decodePptxCoreCapability(payload);
    const port = event.ports[0];
    if (!capability || !port) {
        try {
            port?.close();
        }
        catch {
            // Reject malformed delivery without retaining the transferred port.
        }
        return;
    }
    closePptxCorePort(capability.coreSessionId);
    pptxCorePorts.set(capability.coreSessionId, { capability, port });
    port.onmessage = (messageEvent) => {
        const current = pptxCorePorts.get(capability.coreSessionId);
        if (!current || current.port !== port || current.capability.nonce !== capability.nonce)
            return;
        const frame = { capability, message: messageEvent.data };
        for (const listener of [...pptxCoreFrameListeners]) {
            try {
                listener(frame);
            }
            catch {
                // One renderer listener must not prevent ACK delivery by another.
            }
        }
    };
});
const documentPreviewAPI = {
    pptxEditing: {
        request: (input) => ipcRenderer.invoke('pptx-edit:request', input),
        onStatus: (callback) => {
            const handler = (_event, input) => callback(input);
            ipcRenderer.on('pptx-edit:status', handler);
            return () => ipcRenderer.removeListener('pptx-edit:status', handler);
        },
    },
    pptxEditingHost: {
        ready: () => ipcRenderer.invoke('pptx-edit-host:ready'),
        onRequest: (callback) => {
            const handler = (_event, input) => callback(input);
            ipcRenderer.on('pptx-edit-host:request', handler);
            return () => ipcRenderer.removeListener('pptx-edit-host:request', handler);
        },
        reply: (input) => ipcRenderer.send('pptx-edit-host:reply', input),
    },
    openSource: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_OPEN_SOURCE, input),
    savePptxNotes: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_SAVE_PPTX_NOTES, input),
    openInSystem: (claim) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_OPEN_IN_SYSTEM, claim),
    openAssetInApp: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_OPEN_ASSET_IN_APP, input),
    stageSource: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_STAGE_SOURCE, input),
    openLegacySource: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_OPEN_LEGACY_SOURCE, input),
    stageLegacySource: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_STAGE_LEGACY_SOURCE, input),
    readSource: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_READ_SOURCE, input),
    resolvePptxSelection: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_RESOLVE_PPTX_SELECTION, input),
    createPptxCoreSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_PPTX_CORE_CREATE, input),
    bindPptxCoreSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_PPTX_CORE_BIND, input),
    cancelPptxCoreSession: async (input) => {
        const result = await ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_PPTX_CORE_CANCEL, input);
        if (result?.ok === true)
            closePptxCorePort(input.coreSessionId);
        return result;
    },
    postPptxCorePortMessage: (frame) => {
        const capability = decodePptxCoreCapability(frame?.capability);
        if (!capability)
            return false;
        const current = pptxCorePorts.get(capability.coreSessionId);
        if (!current || current.capability.nonce !== capability.nonce)
            return false;
        try {
            current.port.postMessage(frame.message);
            return true;
        }
        catch {
            closePptxCorePort(capability.coreSessionId);
            return false;
        }
    },
    onPptxCorePortMessage: (callback) => {
        pptxCoreFrameListeners.add(callback);
        return () => pptxCoreFrameListeners.delete(callback);
    },
    prepare: (request) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_PREPARE, request),
    cancel: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_CANCEL, input),
    release: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_RELEASE, input),
    getBackendStatuses: () => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_GET_BACKEND_STATUSES),
    captureRendererRegion: (rect) => ipcRenderer.invoke(IPC_CHANNELS.DOCUMENT_PREVIEW_CAPTURE_RENDERER_REGION, rect),
    onProgress: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on(IPC_CHANNELS.DOCUMENT_PREVIEW_PROGRESS, listener);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.DOCUMENT_PREVIEW_PROGRESS, listener);
    },
};
contextBridge.exposeInMainWorld('documentPreviewAPI', documentPreviewAPI);
const previewClipboardAPI = {
    readFiles: () => ipcRenderer.invoke(IPC_CHANNELS.PREVIEW_CLIPBOARD_READ_FILES),
    writeFiles: (sessionId, paths) => ipcRenderer.invoke(IPC_CHANNELS.PREVIEW_CLIPBOARD_WRITE_FILES, sessionId, paths),
    write: (payload) => ipcRenderer.invoke(IPC_CHANNELS.PREVIEW_CLIPBOARD_WRITE, payload),
};
contextBridge.exposeInMainWorld('previewClipboardAPI', previewClipboardAPI);
const htmlThumbnailAPI = {
    capture: (input) => ipcRenderer.invoke(IPC_CHANNELS.HTML_THUMBNAIL_CAPTURE, input),
    cancel: (requestId) => ipcRenderer.send(IPC_CHANNELS.HTML_THUMBNAIL_CANCEL, requestId),
};
contextBridge.exposeInMainWorld('htmlThumbnailAPI', htmlThumbnailAPI);
const mcodeToolsAssetsAPI = {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.MCODE_TOOLS_ASSETS_STATUS),
    upload: (input) => ipcRenderer.invoke(IPC_CHANNELS.MCODE_TOOLS_ASSETS_UPLOAD, input),
    stat: (input) => ipcRenderer.invoke(IPC_CHANNELS.MCODE_TOOLS_ASSETS_STAT, input),
};
contextBridge.exposeInMainWorld('mcodeToolsAssetsAPI', mcodeToolsAssetsAPI);
// ============================================
// PPT Preview WebContentsView API
// Manages a native overlay for rendering qlmanage HTML previews
// ============================================
const pptPreviewViewAPI = {
    create: (bounds, viewport) => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_CREATE, bounds, viewport),
    renderQuickLookSlides: (sourceId) => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_RENDER_SLIDES, sourceId),
    loadSource: (sourceId) => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_LOAD_SOURCE, sourceId),
    setBounds: (bounds, viewport) => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_SET_BOUNDS, bounds, viewport),
    setSelectionMode: (options) => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_SET_SELECTION_MODE, options),
    clearSelection: () => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_CLEAR_SELECTION),
    getSelectionEvents: () => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_GET_SELECTION_EVENTS),
    captureSelection: (rect) => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_CAPTURE_SELECTION, rect),
    captureFrame: () => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_CAPTURE_FRAME),
    getDebugState: () => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_GET_DEBUG_STATE),
    onSelectionEvent: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on(IPC_CHANNELS.PPT_PREVIEW_SELECTION_EVENT, listener);
        return () => {
            ipcRenderer.removeListener(IPC_CHANNELS.PPT_PREVIEW_SELECTION_EVENT, listener);
        };
    },
    onSelectionIntent: (callback) => {
        const listener = (_event, payload) => {
            if (!payload || typeof payload !== 'object')
                return;
            const event = payload;
            if (event.type !== 'selection-box-drawn' || event.source !== 'native')
                return;
            callback({ type: 'selection-box-drawn', source: 'native' });
        };
        ipcRenderer.on(IPC_CHANNELS.PPT_PREVIEW_SELECTION_INTENT_EVENT, listener);
        return () => {
            ipcRenderer.removeListener(IPC_CHANNELS.PPT_PREVIEW_SELECTION_INTENT_EVENT, listener);
        };
    },
    destroy: (options) => ipcRenderer.invoke(IPC_CHANNELS.PPT_PREVIEW_DESTROY, options),
};
contextBridge.exposeInMainWorld('pptPreviewViewAPI', pptPreviewViewAPI);
const logViewerAPI = {
    open: () => ipcRenderer.invoke(IPC_CHANNELS.LOG_VIEWER_OPEN),
    getFiles: () => ipcRenderer.invoke(IPC_CHANNELS.LOG_VIEWER_GET_FILES),
    getContent: (filePath, maxLines) => ipcRenderer.invoke(IPC_CHANNELS.LOG_VIEWER_GET_CONTENT, filePath, maxLines),
};
contextBridge.exposeInMainWorld('logViewerAPI', logViewerAPI);
// ============================================
// Hot Update API
// 用于渲染进程热更新
// ============================================
const hotUpdateAPI = {
    check: (force) => ipcRenderer.invoke(IPC_CHANNELS.HOT_UPDATE_CHECK, force),
    clearCache: () => ipcRenderer.invoke(IPC_CHANNELS.HOT_UPDATE_CLEAR_CACHE),
    reload: () => ipcRenderer.invoke(IPC_CHANNELS.HOT_UPDATE_RELOAD),
    getCurrentVersion: () => ipcRenderer.invoke(IPC_CHANNELS.HOT_UPDATE_GET_VERSION),
};
contextBridge.exposeInMainWorld('hotUpdateAPI', hotUpdateAPI);
// ============================================
// Computer Use Permission API
// 屏幕录制权限的 IPC bridge (B 流程):
// status / request / openSettings 三个 channel.
// 权限逻辑在 main/modules/screenshot/permission.ts，本入口仅做 IPC 透传。
// ============================================
const cuPermissionAPI = {
    onRequired: (listener) => {
        const handler = () => listener();
        ipcRenderer.on('cu:permission:required', handler);
        return () => ipcRenderer.removeListener('cu:permission:required', handler);
    },
    getStatus: () => ipcRenderer.invoke('cu:permission:status'),
    request: (kind) => ipcRenderer.invoke('cu:permission:request', kind),
    openSettings: (kind, presentation) => ipcRenderer.invoke('cu:permission:openSettings', kind, presentation),
};
contextBridge.exposeInMainWorld('cuPermissionAPI', cuPermissionAPI);
function phaseToBinding(phase) {
    switch (phase) {
        case 'pairing':
            return 'pairing';
        case 'connecting':
        case 'connected':
        case 'reconnecting':
            return 'bound';
        default:
            return 'unbound';
    }
}
function toUIStatus(s) {
    return {
        binding: phaseToBinding(s.phase),
        connected: s.phase === 'connected',
        pairingCode: s.pairing_code,
        pairingExpiresAt: s.expires_in !== undefined ? Date.now() + s.expires_in * 1000 : undefined,
        ...(typeof s.binding_id === 'number' ? { bindingId: s.binding_id } : {}),
        ...(typeof s.request_epoch === 'number' ? { requestEpoch: s.request_epoch } : {}),
        ...(typeof s.producer_generation === 'number'
            ? { producerGeneration: s.producer_generation }
            : {}),
        ...(typeof s.pending_unbind_request_id === 'string'
            ? { pendingUnbindRequestId: s.pending_unbind_request_id }
            : {}),
    };
}
function isErrorResult(v) {
    return typeof v === 'object' && v !== null && v.phase === 'error';
}
const remoteControlAPI = {
    getDeviceId: () => ipcRenderer.invoke(IPC_CHANNELS.RC_GET_DEVICE_ID),
    getDeviceName: () => ipcRenderer.invoke(IPC_CHANNELS.RC_GET_DEVICE_NAME),
    getStatus: async () => {
        const status = await ipcRenderer.invoke(IPC_CHANNELS.RC_GET_STATUS);
        return toUIStatus(status);
    },
    onStatusChanged: (callback) => {
        const handler = (_event, status) => {
            callback(toUIStatus(status));
        };
        ipcRenderer.on(IPC_CHANNELS.RC_STATUS_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.RC_STATUS_CHANGED, handler);
    },
    requestBind: async () => {
        // Trigger main-process proxy.connect() for WS lifecycle after binding confirmed
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_CONNECT);
        if (isErrorResult(raw)) {
            return {
                code: raw.last_error?.code ?? 'unknown',
                message: raw.last_error?.message ?? 'Connection failed',
            };
        }
        return toUIStatus(raw);
    },
    notifyBindingReady: async (payload) => {
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_BINDING_READY, payload);
        if (raw && raw.success === false) {
            return { code: 'connect_failed', message: raw.error ?? 'Connect failed' };
        }
        const status = await ipcRenderer.invoke(IPC_CHANNELS.RC_GET_STATUS);
        return toUIStatus(status);
    },
    onRefreshBinding: (callback) => {
        const handler = () => callback();
        ipcRenderer.on(IPC_CHANNELS.RC_REFRESH_BINDING, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.RC_REFRESH_BINDING, handler);
    },
    publishSessionComposerMode: (input) => ipcRenderer.invoke(IPC_CHANNELS.RC_PUBLISH_SESSION_COMPOSER_MODE, input),
    onSessionComposerModeChanged: (callback) => {
        const handler = (_event, input) => callback(input);
        ipcRenderer.on(IPC_CHANNELS.RC_SESSION_COMPOSER_MODE_CHANGED, handler);
        return () => ipcRenderer.removeListener(IPC_CHANNELS.RC_SESSION_COMPOSER_MODE_CHANGED, handler);
    },
    notifyBindingLost: async () => {
        await ipcRenderer.invoke(IPC_CHANNELS.RC_BINDING_LOST);
    },
    markUnbound: async () => {
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_MARK_UNBOUND);
        if (raw && raw.success === false) {
            return { code: 'mark_unbound_failed', message: raw.error ?? 'Mark unbound failed' };
        }
        const status = await ipcRenderer.invoke(IPC_CHANNELS.RC_GET_STATUS);
        return toUIStatus(status);
    },
    beginUnbind: async () => {
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_BEGIN_UNBIND);
        if (!raw || raw.success === false || !raw.pending) {
            return { code: 'begin_unbind_failed', message: raw?.error ?? 'Begin unbind failed' };
        }
        return raw.pending;
    },
    getPendingUnbind: async () => {
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_GET_PENDING_UNBIND);
        if (!raw || raw.success === false)
            return undefined;
        return raw.pending;
    },
    resolveUnbind: async (input) => {
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_RESOLVE_UNBIND, input);
        if (raw && raw.success === false) {
            return { code: 'resolve_unbind_failed', message: raw.error ?? 'Resolve unbind failed' };
        }
        const status = await ipcRenderer.invoke(IPC_CHANNELS.RC_GET_STATUS);
        return toUIStatus(status);
    },
    cancelBind: async () => {
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_DISCONNECT);
        if (raw && !raw.success) {
            return { code: 'cancel_failed', message: raw.error ?? 'Cancel failed' };
        }
        // After cancel, return idle status
        const status = await ipcRenderer.invoke(IPC_CHANNELS.RC_GET_STATUS);
        return toUIStatus(status);
    },
    unbind: async () => {
        const raw = await ipcRenderer.invoke(IPC_CHANNELS.RC_DISCONNECT, { unbind: true });
        if (raw && !raw.success) {
            return { code: 'unbind_failed', message: raw.error ?? 'Unbind failed' };
        }
        const status = await ipcRenderer.invoke(IPC_CHANNELS.RC_GET_STATUS);
        return toUIStatus(status);
    },
};
contextBridge.exposeInMainWorld('remoteControlAPI', remoteControlAPI);
const computeConnectorBuildEnabled = process.env.__MAVIS_BUILD_INSIDE !== 'true' &&
    (isDev ||
        proxyFetchDebugBuildEnv === 'dev' ||
        proxyFetchDebugBuildEnv === 'development' ||
        proxyFetchDebugBuildEnv === 'test' ||
        process.env.__MAVIS_BUILD_INTERNAL === 'true');
if (computeConnectorBuildEnabled) {
    contextBridge.exposeInMainWorld('computeConnectorAPI', {
        getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.COMPUTE_CONNECTOR_GET_STATUS),
        updateSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTE_CONNECTOR_UPDATE_SETTINGS, patch),
        selectWorkspaceDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.COMPUTE_CONNECTOR_SELECT_WORKSPACE_DIR),
        onStatusChanged: (callback) => {
            const handler = (_event, status) => callback(status);
            ipcRenderer.on(IPC_CHANNELS.COMPUTE_CONNECTOR_STATUS_CHANGED, handler);
            return () => ipcRenderer.removeListener(IPC_CHANNELS.COMPUTE_CONNECTOR_STATUS_CHANGED, handler);
        },
    });
}
try {
    ipcRenderer.send(IPC_CHANNELS.OBSERVABILITY_STARTUP_MILESTONE, {
        milestone: 'preload_ready',
        timestampEpochMs: performance.timeOrigin + performance.now(),
    });
}
catch {
    // Startup telemetry is best-effort and must never block preload completion.
}
contextBridge.exposeInMainWorld('cuPreviewAPI', {
    inspect: (sessionId, capture) => ipcRenderer.invoke('cu:preview:inspect', sessionId, capture),
    frame: (sessionId, highRes) => highRes === undefined
        ? ipcRenderer.invoke('cu:preview:frame', sessionId)
        : ipcRenderer.invoke('cu:preview:frame', sessionId, highRes),
    shadow: (sessionId, refresh, highRes) => highRes === undefined
        ? ipcRenderer.invoke('cu:preview:shadow', sessionId, refresh)
        : ipcRenderer.invoke('cu:preview:shadow', sessionId, refresh, highRes),
    onShadowPhase: (callback) => {
        const handler = (_event, sessionId, phase) => callback(sessionId, phase);
        ipcRenderer.on('cu:preview:shadow-phase', handler);
        return () => ipcRenderer.removeListener('cu:preview:shadow-phase', handler);
    },
    takeover: (sessionId, takeover) => ipcRenderer.invoke('cu:preview:takeover', sessionId, takeover),
    hold: (sessionId) => ipcRenderer.invoke('cu:preview:hold', sessionId),
    desktopPermission: () => ipcRenderer.invoke('cu:preview:desktopPermission'),
    openDesktopPermissionSettings: () => ipcRenderer.invoke('cu:preview:openDesktopPermissionSettings'),
    shadowSupport: () => ipcRenderer.invoke('cu:preview:shadowSupport'),
    shadowFallbackReason: () => ipcRenderer.invoke('cu:preview:shadowFallbackReason'),
    shadowAccount: () => ipcRenderer.invoke('cu:preview:shadowAccount'),
    saveShadowCredentials: (input) => ipcRenderer.invoke('cu:preview:saveShadowCredentials', input),
    clearShadowCredentials: () => ipcRenderer.invoke('cu:preview:clearShadowCredentials'),
    enableShadowDesktop: () => ipcRenderer.invoke('cu:preview:enableShadowDesktop'),
    signOutForShadowDesktop: () => ipcRenderer.invoke('cu:preview:signOutForShadowDesktop'),
    useHostDesktop: () => ipcRenderer.invoke('cu:preview:useHostDesktop'),
    setUseHostDesktop: (value) => ipcRenderer.invoke('cu:preview:setUseHostDesktop', value),
    hostDesktopChoice: () => ipcRenderer.invoke('cu:preview:hostDesktopChoice'),
    useHostDesktopForSession: (sessionId) => ipcRenderer.invoke('cu:preview:useHostDesktopForSession', sessionId),
    onShadowSetup: (callback) => {
        const handler = (_event, support) => callback(support);
        ipcRenderer.on('cu:preview:shadow-setup', handler);
        return () => ipcRenderer.removeListener('cu:preview:shadow-setup', handler);
    },
});
contextBridge.exposeInMainWorld('pptPreviewAPI', {
    listArtifacts: (sessionId) => ipcRenderer.invoke('ppt-preview:list-artifacts', sessionId),
    ready: () => ipcRenderer.invoke('ppt-preview-render:ready'),
    onPrepare: (callback) => {
        const handler = (_event, request) => callback(request);
        ipcRenderer.on('ppt-preview-render:prepare', handler);
        return () => ipcRenderer.removeListener('ppt-preview-render:prepare', handler);
    },
    onCancel: (callback) => {
        const handler = (_event, requestId) => callback(requestId);
        ipcRenderer.on('ppt-preview-render:cancel', handler);
        return () => ipcRenderer.removeListener('ppt-preview-render:cancel', handler);
    },
    reply: (result) => ipcRenderer.send('ppt-preview-render:result', result),
    openVersion: (input) => ipcRenderer.invoke('ppt-preview:open-version', input),
});
