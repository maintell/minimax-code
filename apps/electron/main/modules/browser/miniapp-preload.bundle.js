"use strict";

// main/modules/browser/preload.ts
var import_electron = require("electron");
var EMBEDDED_BROWSER_COMMENT_BRIDGE_EVENT = "embedded-browser:comment-bridge-event";
var EMBEDDED_BROWSER_AGENT_CURSOR_EVENT = "embedded-browser:agent-cursor-event";
var EMBEDDED_BROWSER_PAGE_SHORTCUT_KEY = "embedded-browser:page-shortcut-key";
var EMBEDDED_COMMENT_WORLD_ID = 1004;
var EMBEDDED_AGENT_CURSOR_WORLD_ID = 1005;
var EMBEDDED_COMMENT_BRIDGE_API_KEY = "mavisEmbeddedBrowserBridge";
var EMBEDDED_AGENT_CURSOR_BRIDGE_API_KEY = "mavisEmbeddedBrowserCursorBridge";
var MAX_PENDING_COMMENT_MESSAGES = 256;
var pendingMessages = [];
var inFlightMessage = null;
var drainPromise = null;
var retryTimer = null;
var drainWaiters = [];
function flushDrainWaiters() {
  if (pendingMessages.length > 0 || drainPromise || retryTimer) return;
  while (drainWaiters.length > 0) {
    drainWaiters.shift()?.();
  }
}
function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void drainPendingMessages();
  }, 250);
}
function drainPendingMessages() {
  if (drainPromise) return drainPromise;
  drainPromise = (async () => {
    while (pendingMessages.length > 0) {
      const pending = pendingMessages[0];
      inFlightMessage = pending;
      try {
        const result = await import_electron.ipcRenderer.invoke(
          EMBEDDED_BROWSER_COMMENT_BRIDGE_EVENT,
          pending.envelope
        );
        if (result && typeof result === "object" && result.success === false && result.retryable === true) {
          scheduleRetry();
          return;
        }
        pendingMessages.shift();
        pending.resolve(result);
      } catch {
        scheduleRetry();
        return;
      } finally {
        inFlightMessage = null;
      }
    }
  })().finally(() => {
    drainPromise = null;
    flushDrainWaiters();
  });
  return drainPromise;
}
import_electron.contextBridge.exposeInIsolatedWorld(EMBEDDED_COMMENT_WORLD_ID, EMBEDDED_COMMENT_BRIDGE_API_KEY, {
  emitCommentEvent(envelope) {
    if (envelope.type === "mode-exited") {
      const supersededIndex = pendingMessages.findIndex(
        (pending) => pending !== inFlightMessage && pending.envelope.type === "mode-exited"
      );
      if (supersededIndex !== -1) {
        const [superseded] = pendingMessages.splice(supersededIndex, 1);
        superseded.resolve({ success: true, dropped: "superseded-comment-mode" });
      }
    } else if (pendingMessages.length >= MAX_PENDING_COMMENT_MESSAGES) {
      return Promise.resolve({ success: false, error: "Browser comment transport queue is full" });
    }
    return new Promise((resolve) => {
      pendingMessages.push({ envelope, resolve });
      void drainPendingMessages();
    });
  },
  /**
   * Resolves once every queued comment event has finished delivering to Main,
   * including one waiting out a retryable backpressure gap. Main awaits this
   * before turning comment mode off so a comment the user already saved is
   * never rejected for arriving after the mode changed.
   */
  whenCommentQueueIdle() {
    if (pendingMessages.length === 0 && !drainPromise && !retryTimer) return Promise.resolve();
    return new Promise((resolve) => {
      drainWaiters.push(() => resolve());
    });
  }
});
import_electron.contextBridge.exposeInIsolatedWorld(
  EMBEDDED_AGENT_CURSOR_WORLD_ID,
  EMBEDDED_AGENT_CURSOR_BRIDGE_API_KEY,
  {
    emitCursorEvent(envelope) {
      return import_electron.ipcRenderer.invoke(EMBEDDED_BROWSER_AGENT_CURSOR_EVENT, envelope);
    }
  }
);
var STANDALONE_MODIFIER_KEYS = /* @__PURE__ */ new Set(["Control", "Meta", "Alt", "Shift", "AltGraph", "Fn"]);
var pageWindow = globalThis;
function reportUnhandledShortcutKey(event) {
  if (!event.isTrusted || event.repeat || event.isComposing) return;
  const fnKey = event.getModifierState("Fn");
  if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !fnKey) return;
  if (STANDALONE_MODIFIER_KEYS.has(event.key)) return;
  const report = {
    key: event.key,
    code: event.code,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    altGraph: event.getModifierState("AltGraph"),
    ...fnKey ? { fnKey: true } : {}
  };
  setTimeout(() => {
    if (event.defaultPrevented) return;
    import_electron.ipcRenderer.send(EMBEDDED_BROWSER_PAGE_SHORTCUT_KEY, report);
  }, 0);
}
pageWindow.addEventListener?.("keydown", reportUnhandledShortcutKey, true);

// main/modules/browser/miniapp-preload.ts
var import_electron4 = require("electron");

// main/modules/browser/miniapp-files-preload.ts
var import_electron2 = require("electron");

// ../../packages/shared/dist/miniapp-host.js
var MINIAPP_HOST_ERROR_CODES = Object.freeze([
  "invalid_request",
  "not_permitted",
  "permission_denied",
  "host_unavailable",
  "unsupported_source",
  "unsupported_target",
  "target_unavailable",
  "result_unknown"
]);
function isMiniAppHostErrorCode(value) {
  return MINIAPP_HOST_ERROR_CODES.includes(value);
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
var VIEWS = ["home", "conversation", "plugins", "schedule", "other"];
function parseView(value) {
  return VIEWS.includes(value) ? value : null;
}
function readOverlay(value) {
  if (value === null)
    return null;
  return isRecord(value) && value.type === "settings" ? { type: "settings" } : void 0;
}
function parseMiniAppHostUIState(value) {
  if (!isRecord(value))
    return null;
  const { theme, language } = value;
  return (theme === "light" || theme === "dark") && typeof language === "string" && language.length > 0 && language.length <= 64 && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u.test(language) ? { theme, language } : null;
}
function parseMiniAppHostNavigationState(value) {
  if (!isRecord(value))
    return null;
  const { key } = value;
  const view = parseView(value.view);
  const overlay = readOverlay(value.overlay);
  return typeof key === "string" && key.length > 0 && key.length <= 256 && view && overlay !== void 0 ? { key, view, overlay } : null;
}
function readMiniAppHostOpenTarget(value) {
  if (!isRecord(value) || typeof value.id !== "string")
    return { success: false, code: "invalid_request" };
  const exact = (keys) => Object.keys(value).every((key) => keys.includes(key));
  if (value.id === "home" || value.id === "plugins" || value.id === "schedule") {
    return exact(["id"]) ? { success: true, target: { id: value.id } } : { success: false, code: "invalid_request" };
  }
  if (value.id === "settings") {
    if (!exact(["id", "section"]))
      return { success: false, code: "invalid_request" };
    if (value.section === void 0)
      return { success: true, target: { id: "settings" } };
    return value.section === "appearance" || value.section === "language" ? { success: true, target: { id: "settings", section: value.section } } : { success: false, code: "unsupported_target" };
  }
  if (value.id === "session") {
    if (!exact(["id", "sessionId", "source"]) || typeof value.sessionId !== "string" || !value.sessionId.trim() || value.sessionId.length > 256 || /[\u0000-\u001f\u007f]/u.test(value.sessionId)) {
      return { success: false, code: "invalid_request" };
    }
    if (typeof value.source !== "string")
      return { success: false, code: "invalid_request" };
    if (value.source !== "local")
      return { success: false, code: "unsupported_source" };
    return {
      success: true,
      target: { id: "session", sessionId: value.sessionId, source: "local" }
    };
  }
  return { success: false, code: "unsupported_target" };
}
function parseMiniAppHostOpenResult(value) {
  if (!isRecord(value))
    return null;
  if (value.status === "opened")
    return { status: "opened" };
  return value.status === "cancelled" && (value.reason === "user_cancelled" || value.reason === "superseded") ? { status: "cancelled", reason: value.reason } : null;
}
function parseFailure(value) {
  return value.success === false && isMiniAppHostErrorCode(value.code) ? { success: false, code: value.code } : null;
}
function parseMiniAppHostUIResponse(value) {
  if (!isRecord(value))
    return null;
  const state = value.success === true ? parseMiniAppHostUIState(value.state) : null;
  return state ? { success: true, state } : parseFailure(value);
}
function parseMiniAppHostNavigationResponse(value) {
  if (!isRecord(value))
    return null;
  const state = value.success === true ? parseMiniAppHostNavigationState(value.state) : null;
  return state ? { success: true, state } : parseFailure(value);
}
function parseMiniAppHostOpenResponse(value) {
  if (!isRecord(value))
    return null;
  const result = value.success === true ? parseMiniAppHostOpenResult(value.result) : null;
  return result ? { success: true, result } : parseFailure(value);
}

// ../../packages/shared/dist/miniapp-window.js
var MINIAPP_SURFACE_ID_ARGUMENT_PREFIX = "--mavis-miniapp-surface-id=";
var MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS = [
  "width",
  "height",
  "minWidth",
  "minHeight"
];
var MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS = [
  "resizable",
  "frame",
  "transparent",
  "alwaysOnTop",
  "skipTaskbar",
  "clickThrough"
];
var MINIAPP_SURFACE_WINDOW_FIELDS = [
  ...MINIAPP_SURFACE_WINDOW_DIMENSION_FIELDS,
  ...MINIAPP_SURFACE_WINDOW_BOOLEAN_FIELDS
];
var MINIAPP_SURFACE_WINDOW_DIMENSION_MAX = 1e4;
var MINIAPP_SURFACE_WINDOW_FIELD_SET = new Set(MINIAPP_SURFACE_WINDOW_FIELDS);
var MINIAPP_WINDOW_ERROR_CODES = [
  "inline_mode",
  "not_permitted",
  "busy",
  "result_unknown",
  "invalid_request"
];
var MINIAPP_WINDOW_PATCH_DIMENSIONS = ["width", "height"];
var MINIAPP_WINDOW_PATCH_COORDINATES = ["x", "y"];
var MINIAPP_WINDOW_COORDINATE_MAX = 1e5;
var MINIAPP_WINDOW_PATCH_BOOLEANS = [
  "visible",
  "resizable",
  "alwaysOnTop",
  "clickThrough",
  "skipTaskbar"
];
var MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS = /* @__PURE__ */ new Set([
  "frame",
  "transparent",
  "minWidth",
  "minHeight"
]);
var MINIAPP_WINDOW_PATCH_KEYS = /* @__PURE__ */ new Set([
  "mode",
  ...MINIAPP_WINDOW_PATCH_DIMENSIONS,
  ...MINIAPP_WINDOW_PATCH_COORDINATES,
  ...MINIAPP_WINDOW_PATCH_BOOLEANS
]);
function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function readPatchValue(key, value) {
  if (key === "mode")
    return value === "inline" || value === "window";
  if (MINIAPP_WINDOW_PATCH_DIMENSIONS.includes(key)) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MINIAPP_SURFACE_WINDOW_DIMENSION_MAX;
  }
  if (MINIAPP_WINDOW_PATCH_COORDINATES.includes(key)) {
    return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MINIAPP_WINDOW_COORDINATE_MAX;
  }
  return typeof value === "boolean";
}
function parseMiniAppWindowPatch(value) {
  if (!isPlainRecord(value))
    return { ok: false, code: "invalid_request" };
  const entries = Object.entries(value).filter(([, entry]) => entry !== void 0);
  if (entries.some(([key]) => !MINIAPP_WINDOW_PATCH_KEYS.has(key) && !MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS.has(key))) {
    return { ok: false, code: "invalid_request" };
  }
  if (entries.some(([key]) => MINIAPP_WINDOW_CONSTRUCTION_ONLY_KEYS.has(key))) {
    return { ok: false, code: "not_permitted" };
  }
  if (entries.some(([key, entry]) => !readPatchValue(key, entry))) {
    return { ok: false, code: "invalid_request" };
  }
  return { ok: true, patch: Object.fromEntries(entries) };
}
var MINIAPP_WINDOW_OPTION_NUMBERS = [
  "width",
  "height",
  "minWidth",
  "minHeight",
  "x",
  "y"
];
var MINIAPP_WINDOW_OPTION_BOOLEANS = [
  "visible",
  "resizable",
  "frame",
  "transparent",
  "alwaysOnTop",
  "clickThrough",
  "skipTaskbar"
];
function parseMiniAppWindowOptions(value) {
  if (!isPlainRecord(value))
    return null;
  const options = {};
  for (const key of MINIAPP_WINDOW_OPTION_NUMBERS) {
    const entry = value[key];
    if (typeof entry !== "number" || !Number.isFinite(entry))
      return null;
    options[key] = entry;
  }
  for (const key of MINIAPP_WINDOW_OPTION_BOOLEANS) {
    const entry = value[key];
    if (typeof entry !== "boolean")
      return null;
    options[key] = entry;
  }
  return options;
}
function parseMiniAppWindowState(value) {
  if (!isPlainRecord(value))
    return null;
  const behavior = value.modeChangeReloadsPage === true ? { modeChangeReloadsPage: true } : {};
  if (value.mode === "inline")
    return { mode: "inline", ...behavior };
  if (value.mode !== "window")
    return null;
  const window = parseMiniAppWindowOptions(value.window);
  return window ? { mode: "window", window, ...behavior } : null;
}
function parseMiniAppWindowResult(value) {
  if (!isPlainRecord(value))
    return null;
  if (value.success === true) {
    const state = parseMiniAppWindowState(value.state);
    return state ? { success: true, state } : null;
  }
  const code = MINIAPP_WINDOW_ERROR_CODES.find((candidate) => candidate === value.code);
  return value.success === false && code ? { success: false, code } : null;
}

// ../../packages/shared/dist/miniapp-permissions.js
var MINIAPP_SWITCH_BY_CAPABILITY = Object.freeze({
  "agent.run": "agent:run",
  "session.read": "session:read",
  "session.run": "session:run"
});
var MINIAPP_CAPABILITY_BY_LEGACY_AGENT_ACCESS = Object.freeze({
  "session.run": "agent.run",
  "session.read": "session.read"
});
var MINIAPP_DEVICE_ACCESS_ITEMS = Object.freeze([
  "microphone",
  "camera",
  "notifications"
]);
var MINIAPP_PERMISSION_DOMAINS = Object.freeze([
  "agent",
  "session",
  "tool",
  "device",
  "host",
  "connector"
]);
var MINIAPP_PERMISSION_DESCRIPTOR_BY_DOMAIN = Object.freeze({
  agent: { fallback: "ask", prompt: "checklist" },
  session: { fallback: "ask", prompt: "checklist" },
  connector: { fallback: "ask", prompt: "checklist" },
  tool: { fallback: "ask", prompt: "call" },
  device: { fallback: "allow", prompt: "none" },
  host: { fallback: "allow", prompt: "none" }
});
var MINIAPP_STORED_PERMISSION_KEY = Object.freeze({
  "agent:run": "agent:session.run",
  "session:read": "agent:session.read"
});
var MINIAPP_PERMISSION_ID_BY_STORED_KEY = new Map(Object.entries(MINIAPP_STORED_PERMISSION_KEY).map(([id, stored]) => [stored, id]));

// ../../packages/shared/dist/miniapp-surface.js
var MINIAPP_MEMORY_PROTECTIONS = Object.freeze([
  "visible",
  "in_use",
  "transition",
  "active"
]);
var MINIAPP_FILE_HANDLER_ID = /^[a-z0-9-]{1,32}$/u;
var MINIAPP_FILE_EXTENSION = /^\.[a-z0-9]{1,16}$/u;
function isMiniAppFileOpen(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const record = value;
  if (Object.keys(record).some((key) => key !== "handlerId" && key !== "files"))
    return false;
  if (typeof record.handlerId !== "string" || !MINIAPP_FILE_HANDLER_ID.test(record.handlerId))
    return false;
  const files = record.files;
  if (!Array.isArray(files) || files.length === 0)
    return false;
  return files.every((file) => {
    if (!file || typeof file !== "object" || Array.isArray(file))
      return false;
    const entry = file;
    if (Object.keys(entry).some((key) => !["path", "name", "extension"].includes(key)))
      return false;
    return typeof entry.path === "string" && typeof entry.name === "string" && typeof entry.extension === "string" && MINIAPP_FILE_EXTENSION.test(entry.extension);
  });
}
var MINIAPP_SLEEP_REASONS = Object.freeze([
  "count-cap",
  "pressure-moderate",
  "pressure-critical"
]);
var MINIAPP_COMPOSER_MAX_TEXT_LENGTH = 1e5;
var MINIAPP_COMPOSER_FAILURE_CODES = [
  "user_cancelled",
  "invalid_request",
  "text_too_large",
  "not_allowed",
  "target_unavailable",
  "result_unknown"
];
function parseMiniAppComposerAppendResult(value) {
  if (!value || typeof value !== "object")
    return null;
  const result = value;
  if (result.success === true)
    return { success: true };
  const code = MINIAPP_COMPOSER_FAILURE_CODES.find((candidate) => candidate === result.code);
  return result.success === false && code ? { success: false, code } : null;
}
var MINIAPP_TOOL_REQUEST_MAX_NAMES = 10;
var MINIAPP_AGENT_MAX_TEXT_LENGTH = 1e5;
var MINIAPP_SPEECH_AUDIO_FORMAT = Object.freeze({
  sampleRate: 16e3,
  channelCount: 1,
  sampleFormat: "s16"
});
var MINIAPP_SPEECH_MAX_AUDIO_BYTES = 16e6;
var MINIAPP_SPEECH_FAILURE_CODES = [
  "invalid_request",
  "not_permitted",
  "permission_denied",
  "audio_too_large",
  "busy",
  "runtime_unavailable",
  "transcription_failed",
  "result_unknown"
];
function isMiniAppSpeechFailureCode(value) {
  return MINIAPP_SPEECH_FAILURE_CODES.includes(value);
}
function isMiniAppSpeechAudioFormat(value) {
  if (!isPlainRecord2(value))
    return false;
  const keys = Object.keys(value);
  const expected = Object.keys(MINIAPP_SPEECH_AUDIO_FORMAT);
  return keys.length === expected.length && expected.every((key) => value[key] === MINIAPP_SPEECH_AUDIO_FORMAT[key]);
}
var MINIAPP_SPEECH_CONTAINER_MAGIC = [
  [82, 73, 70, 70],
  // RIFF (WAV)
  [26, 69, 223, 163],
  // EBML (WebM / Matroska)
  [79, 103, 103, 83],
  // OggS
  [102, 76, 97, 67],
  // fLaC
  [73, 68, 51]
  // ID3 (MP3)
];
function isSharedArrayBuffer(buffer) {
  return typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer;
}
function readMiniAppSpeechAudio(value) {
  let audio;
  if (value instanceof ArrayBuffer)
    audio = new Uint8Array(value);
  else if (ArrayBuffer.isView(value) && !isSharedArrayBuffer(value.buffer)) {
    audio = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else
    return { ok: false, code: "invalid_request" };
  if (audio.byteLength > MINIAPP_SPEECH_MAX_AUDIO_BYTES)
    return { ok: false, code: "audio_too_large" };
  if (audio.byteLength === 0 || audio.byteLength % 2 !== 0) {
    return { ok: false, code: "invalid_request" };
  }
  const container = MINIAPP_SPEECH_CONTAINER_MAGIC.some((magic) => magic.every((byte, index) => audio[index] === byte));
  return container ? { ok: false, code: "invalid_request" } : { ok: true, audio };
}
function parseMiniAppSpeechTranscribeResponse(value) {
  if (!isPlainRecord2(value))
    return null;
  if (value.ok === true) {
    const text = isPlainRecord2(value.result) ? value.result.text : void 0;
    return typeof text === "string" ? { ok: true, result: { text } } : null;
  }
  return value.ok === false && isMiniAppSpeechFailureCode(value.code) ? { ok: false, code: value.code } : null;
}
function readMiniAppSpeechPartialMessage(value) {
  if (!isPlainRecord2(value))
    return null;
  const { requestId, text } = value;
  return typeof requestId === "string" && requestId && typeof text === "string" ? { requestId, text } : null;
}
var MINIAPP_PAGE_CAPABILITIES = Object.freeze([
  "agent.agents",
  "agent.answer",
  "agent.cancel",
  "agent.create",
  "agent.list",
  "agent.models",
  "agent.observe",
  "agent.open",
  "agent.reply",
  "agent.run",
  "agent.session",
  "agent.sessions",
  "files.subscribe",
  "host.composer.append",
  "host.navigation.getState",
  "host.navigation.open",
  "host.navigation.subscribe",
  "host.ui.getState",
  "host.ui.subscribe",
  "message.append",
  "session.cancel",
  "session.get",
  "session.list",
  "session.observe",
  "session.run",
  "speech.transcribe",
  "tool",
  "tool.request",
  "window",
  "window.focus",
  "window.getState",
  "window.onDidChangeState",
  "window.update"
]);
var MINIAPP_NODE_CAPABILITIES = Object.freeze([
  "agent.agents",
  "agent.answer",
  "agent.create",
  "agent.list",
  "agent.models",
  "agent.observe",
  "agent.reply",
  "agent.run",
  "agent.session",
  "agent.sessions",
  "connector",
  "connector.call",
  "connector.list",
  "hostConnector",
  "hostConnector.call",
  "hostConnector.list",
  "session.get",
  "session.list",
  "session.observe",
  "session.run",
  "tool",
  "tool.call",
  "tool.list",
  "tool.request"
]);
function hasMiniAppCapability(surface, name) {
  const list = surface === "page" ? MINIAPP_PAGE_CAPABILITIES : MINIAPP_NODE_CAPABILITIES;
  return list.includes(name);
}
function hasMiniAppCapabilityOnAnySurface(name) {
  return hasMiniAppCapability("page", name) || hasMiniAppCapability("node", name);
}
var MINIAPP_PAGE_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENTS: "invalid_request",
  NOT_PERMITTED: "not_permitted",
  PERMISSION_DENIED: "permission_denied",
  APPROVAL_REQUIRED: "approval_required",
  BUSY: "busy",
  SESSION_NOT_FOUND: "session_not_found",
  REQUEST_NOT_FOUND: "request_not_found",
  RUNTIME_UNAVAILABLE: "runtime_unavailable",
  RESULT_UNKNOWN: "result_unknown",
  CANCELLED: "cancelled",
  TEXT_TOO_LARGE: "text_too_large",
  AUDIO_TOO_LARGE: "audio_too_large",
  USER_CANCELLED: "user_cancelled",
  TARGET_UNAVAILABLE: "target_unavailable",
  NOT_ALLOWED: "not_allowed",
  HOST_UNAVAILABLE: "host_unavailable",
  UNSUPPORTED_SOURCE: "unsupported_source",
  UNSUPPORTED_TARGET: "unsupported_target",
  TRANSCRIPTION_FAILED: "transcription_failed",
  INLINE_MODE: "inline_mode"
});
var PAGE_CODE_BY_MESSAGE = new Map(Object.entries(MINIAPP_PAGE_ERROR_CODES).map(([code, message]) => [message, code]));
function miniAppPageFailure(message, detail = {}) {
  const { reason, retryable } = detail;
  return {
    code: PAGE_CODE_BY_MESSAGE.get(message) ?? message.toUpperCase(),
    message,
    ...reason !== void 0 ? { reason } : {},
    ...retryable !== void 0 ? { retryable } : {}
  };
}
function isMiniAppPageFailure(value) {
  if (!value || typeof value !== "object")
    return false;
  const failure3 = value;
  return typeof failure3.code === "string" && typeof failure3.message === "string";
}
var MINIAPP_DEPRECATIONS = Object.freeze({
  "MINIAPP-DEP-001": { old: "agent.agents", replacement: "agent.list", since: "3.1.20" },
  "MINIAPP-DEP-002": { old: "agent.sessions", replacement: "session.list", since: "3.1.20" },
  "MINIAPP-DEP-003": { old: "agent.session", replacement: "session.get", since: "3.1.20" },
  "MINIAPP-DEP-004": { old: "agent.observe", replacement: "session.observe", since: "3.1.20" },
  "MINIAPP-DEP-005": {
    old: "message.append",
    replacement: "host.composer.append",
    since: "3.1.20"
  },
  // The only retired name that is already absolute: it names a global, not a method.
  "MINIAPP-DEP-006": {
    old: "window.mcode.miniapp",
    replacement: "window.miniapp",
    since: "3.1.20",
    absolute: true
  },
  "MINIAPP-DEP-007": { old: "hostConnector", replacement: "connector", since: "3.1.20" }
});
function miniAppDeprecationWarning(id, prefix) {
  const entry = MINIAPP_DEPRECATIONS[id];
  const absolute = "absolute" in entry;
  const name = (value) => absolute ? value : `${prefix}${value}`;
  return `[${id}] ${name(entry.old)} is deprecated and will be removed in a later MCode version; use ${name(entry.replacement)} instead.`;
}
var MINIAPP_AGENT_FAILURE_CODES = [
  "invalid_request",
  "not_permitted",
  "permission_denied",
  "busy",
  "session_not_found",
  "runtime_unavailable",
  "cancelled",
  "result_unknown",
  "request_not_found",
  "approval_required"
];
function isMiniAppAgentBusyReason(value) {
  return value === "session_busy" || value === "queue_full";
}
function isMiniAppAgentFailureRetryable(failure3) {
  return typeof failure3.retryable === "boolean" ? failure3.retryable : failure3.code === "runtime_unavailable";
}
var MINIAPP_AGENT_MAX_REQUEST_ID_LENGTH = 128;
function isMiniAppAgentWhenBusy(value) {
  return value === "queue" || value === "steer";
}
function isMiniAppAgentRequestId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MINIAPP_AGENT_MAX_REQUEST_ID_LENGTH && !/[\u0000-\u001f\u007f]/u.test(value);
}
var MINIAPP_AGENT_MAX_ANSWERS = 64;
var MINIAPP_AGENT_MAX_ANSWER_TEXT_LENGTH = 4096;
function isMiniAppAgentPermissionDecision(value) {
  return value === "allowOnce" || value === "deny";
}
function isBoundedAnswerText(value) {
  return typeof value === "string" && value.length <= MINIAPP_AGENT_MAX_ANSWER_TEXT_LENGTH;
}
var ANSWER_KEYS = /* @__PURE__ */ new Set([
  "stepId",
  "selectedOptionIds",
  "selectedOther",
  "otherText",
  "skipped"
]);
function readMiniAppAgentAnswer(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const input = value;
  if (!Object.keys(input).every((key) => ANSWER_KEYS.has(key)))
    return null;
  const { stepId, selectedOptionIds, selectedOther, otherText, skipped } = input;
  if (!isNonEmptyString(stepId) || !isBoundedAnswerText(stepId))
    return null;
  if (!Array.isArray(selectedOptionIds) || selectedOptionIds.length > MINIAPP_AGENT_MAX_ANSWERS || !selectedOptionIds.every(isBoundedAnswerText)) {
    return null;
  }
  if (typeof selectedOther !== "boolean")
    return null;
  if (otherText !== void 0 && !isBoundedAnswerText(otherText))
    return null;
  if (skipped !== void 0 && typeof skipped !== "boolean")
    return null;
  return {
    stepId,
    selectedOptionIds: [...selectedOptionIds],
    selectedOther,
    ...otherText !== void 0 ? { otherText } : {},
    ...skipped !== void 0 ? { skipped } : {}
  };
}
function readMiniAppAgentAnswers(value) {
  if (!Array.isArray(value) || value.length > MINIAPP_AGENT_MAX_ANSWERS)
    return null;
  const answers = [];
  for (const entry of value) {
    const answer = readMiniAppAgentAnswer(entry);
    if (!answer)
      return null;
    answers.push(answer);
  }
  return answers;
}
function readMiniAppAgentReplyRequest(value) {
  if (!value || typeof value !== "object")
    return null;
  const { sessionId, requestId, decision } = value;
  return isNonEmptyString(sessionId) && isNonEmptyString(requestId) && isMiniAppAgentPermissionDecision(decision) ? { sessionId, requestId, decision } : null;
}
function readMiniAppAgentObserveFlag(value) {
  if (value === void 0)
    return false;
  return typeof value === "boolean" ? value : null;
}
function readMiniAppAgentAnswerRequest(value) {
  if (!value || typeof value !== "object")
    return null;
  const input = value;
  const answers = readMiniAppAgentAnswers(input.answers);
  const observe = readMiniAppAgentObserveFlag(input.observe);
  const model = readOptionalModel(input.model);
  const { sessionId, questionId, requestId } = input;
  return isNonEmptyString(sessionId) && isNonEmptyString(questionId) && answers !== null && observe !== null && model !== null && isMiniAppAgentRequestId(requestId) ? { sessionId, questionId, answers, requestId, observe, ...model ? { model } : {} } : null;
}
function readMiniAppAgentRunRequest(value) {
  if (!value || typeof value !== "object")
    return null;
  const input = value;
  const { text, sessionId, requestId, agent, whenBusy } = input;
  const observe = readMiniAppAgentObserveFlag(input.observe);
  const model = readOptionalModel(input.model);
  if (typeof text !== "string" || text.length > MINIAPP_AGENT_MAX_TEXT_LENGTH)
    return null;
  if (!isMiniAppAgentRequestId(requestId) || observe === null || model === null)
    return null;
  if (!isOptionalNonEmptyString(sessionId) || !isOptionalNonEmptyString(agent))
    return null;
  if (whenBusy !== void 0 && (!isMiniAppAgentWhenBusy(whenBusy) || sessionId === void 0)) {
    return null;
  }
  return {
    requestId,
    text,
    ...sessionId !== void 0 ? { sessionId } : {},
    ...model ? { model } : {},
    ...agent !== void 0 ? { agent } : {},
    ...whenBusy !== void 0 ? { whenBusy } : {},
    observe
  };
}
function readOptionalModel(value) {
  return value === void 0 ? void 0 : readMiniAppAgentModelSelection(value);
}
function readMiniAppAgentModelSelection(value) {
  if (!isPlainRecord2(value))
    return null;
  const { providerId, modelId, variant } = value;
  if (!isNonEmptyString(providerId) || !isNonEmptyString(modelId))
    return null;
  if (variant !== void 0 && typeof variant !== "string")
    return null;
  const thinking = readSelectionThinking(value.thinking);
  if (thinking === null)
    return null;
  return {
    providerId,
    modelId,
    ...variant === void 0 ? {} : { variant },
    ...thinking ? { thinking } : {}
  };
}
function readSelectionThinking(value) {
  if (value === void 0)
    return void 0;
  return isPlainRecord2(value) && typeof value.effort === "string" ? { effort: value.effort } : null;
}
function readStringList(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? [...value] : null;
}
function readOptionThinking(value) {
  if (value === void 0)
    return void 0;
  if (!isPlainRecord2(value))
    return null;
  const efforts = readStringList(value.efforts);
  const defaultEffort = value.default;
  if (!efforts || defaultEffort !== void 0 && typeof defaultEffort !== "string")
    return null;
  return { efforts, ...defaultEffort !== void 0 ? { default: defaultEffort } : {} };
}
function readModelOption(value) {
  if (!isPlainRecord2(value))
    return null;
  const { providerId, modelId, displayName } = value;
  if (!isNonEmptyString(providerId) || !isNonEmptyString(modelId))
    return null;
  if (typeof displayName !== "string")
    return null;
  const variants = value.variants === void 0 ? void 0 : readStringList(value.variants);
  const thinking = readOptionThinking(value.thinking);
  if (variants === null || thinking === null)
    return null;
  return {
    providerId,
    modelId,
    displayName,
    ...variants ? { variants } : {},
    ...thinking ? { thinking } : {}
  };
}
function readMiniAppAgentModels(value) {
  if (!isPlainRecord2(value) || !Array.isArray(value.models))
    return null;
  const models = [];
  for (const entry of value.models) {
    const option = readModelOption(entry);
    if (!option)
      return null;
    models.push(option);
  }
  const fallback = readMiniAppAgentModelSelection(value.default);
  const host = readOptionalModel(value.host);
  if (!fallback || host === null)
    return null;
  return { models, default: fallback, ...host ? { host } : {} };
}
function readAgentOption(value) {
  if (!isPlainRecord2(value))
    return null;
  const { name, displayName, primary } = value;
  return isNonEmptyString(name) && typeof displayName === "string" && typeof primary === "boolean" ? { name, displayName, primary } : null;
}
function readMiniAppAgentAgents(value) {
  if (!isPlainRecord2(value) || !Array.isArray(value.agents))
    return null;
  const agents = [];
  for (const entry of value.agents) {
    const option = readAgentOption(entry);
    if (!option)
      return null;
    agents.push(option);
  }
  return { agents };
}
function readMiniAppAgentCreateRequest(value) {
  if (!isPlainRecord2(value) || !isOptionalNonEmptyString(value.agent))
    return null;
  return value.agent !== void 0 ? { agent: value.agent } : {};
}
function readMiniAppAgentCreateResponse(value) {
  return isPlainRecord2(value) && isNonEmptyString(value.sessionId) ? { sessionId: value.sessionId } : null;
}
function readMiniAppAgentOpenRequest(value) {
  if (!value || typeof value !== "object")
    return null;
  const { sessionId } = value;
  return isNonEmptyString(sessionId) ? { sessionId } : null;
}
function readMiniAppAgentSessionRequest(value) {
  if (!value || typeof value !== "object")
    return null;
  return value.sessionId === void 0 ? {} : readMiniAppAgentOpenRequest(value);
}
function readMiniAppSessionRunRequest(value) {
  if (!value || typeof value !== "object")
    return null;
  const input = value;
  if (input.model !== void 0 || input.agent !== void 0)
    return null;
  const { text, sessionId, requestId, whenBusy } = input;
  const observe = readMiniAppAgentObserveFlag(input.observe);
  if (typeof text !== "string" || text.length > MINIAPP_AGENT_MAX_TEXT_LENGTH)
    return null;
  if (!isMiniAppAgentRequestId(requestId) || observe === null)
    return null;
  if (!isOptionalNonEmptyString(sessionId))
    return null;
  if (whenBusy !== void 0 && !isMiniAppAgentWhenBusy(whenBusy))
    return null;
  return {
    requestId,
    text,
    ...sessionId !== void 0 ? { sessionId } : {},
    ...whenBusy !== void 0 ? { whenBusy } : {},
    observe
  };
}
var MINIAPP_AGENT_MAX_SESSIONS = 100;
function isMiniAppAgentSessionStatus(value) {
  return value === "idle" || value === "running" || value === "error" || value === "aborted";
}
function readMiniAppAgentSessionSummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const record = value;
  const { sessionId, title, agent, status, workspaceDir, isDefaultWorkspace } = record;
  const { createdAtMs, updatedAtMs } = record;
  if (!isNonEmptyString(sessionId) || title !== void 0 && typeof title !== "string" || !isNonEmptyString(agent) || !isMiniAppAgentSessionStatus(status) || typeof workspaceDir !== "string" || typeof isDefaultWorkspace !== "boolean" || !isFiniteNumber(createdAtMs) || !isFiniteNumber(updatedAtMs)) {
    return null;
  }
  return {
    sessionId,
    ...title !== void 0 ? { title } : {},
    agent,
    status,
    workspaceDir,
    isDefaultWorkspace,
    createdAtMs,
    updatedAtMs
  };
}
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function readMiniAppAgentSessionList(value) {
  if (!Array.isArray(value) || value.length > MINIAPP_AGENT_MAX_SESSIONS)
    return null;
  const sessions = [];
  for (const entry of value) {
    const summary = readMiniAppAgentSessionSummary(entry);
    if (!summary)
      return null;
    sessions.push(summary);
  }
  return sessions;
}
function readMiniAppAgentSessionDetail(value) {
  const summary = readMiniAppAgentSessionSummary(value);
  if (!summary)
    return null;
  const record = value;
  const { lastAssistantText } = record;
  if (lastAssistantText !== void 0 && typeof lastAssistantText !== "string")
    return null;
  const model = readOptionalModel(record.model);
  const error = readSessionError(record.error);
  if (model === null || error === null)
    return null;
  return {
    ...summary,
    ...model ? { model } : {},
    ...error ? { error } : {},
    ...lastAssistantText !== void 0 ? { lastAssistantText } : {}
  };
}
function readSessionError(value) {
  if (value === void 0)
    return void 0;
  return isPlainRecord2(value) && isNonEmptyString(value.message) ? { message: value.message } : null;
}
function readMiniAppAgentObserveTarget(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const { sessionId, all } = value;
  if (sessionId !== void 0) {
    return isNonEmptyString(sessionId) && all === void 0 ? { sessionId } : null;
  }
  return all === true ? { all: true } : null;
}
function readMiniAppAgentObserveRequest(value) {
  const target = readMiniAppAgentObserveTarget(value);
  const { requestId } = value ?? {};
  return target && isMiniAppAgentRequestId(requestId) ? { ...target, requestId } : null;
}
function isMiniAppAgentFailureCode(value) {
  return MINIAPP_AGENT_FAILURE_CODES.some((code) => code === value);
}
function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}
function isOptionalNonEmptyString(value) {
  return value === void 0 || isNonEmptyString(value);
}
function readMiniAppAgentRunResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const input = value;
  const { sessionId, turnId } = input;
  if (!isNonEmptyString(sessionId) || !isOptionalNonEmptyString(turnId))
    return null;
  const outcome = readRunOutcome(input);
  if (!outcome)
    return null;
  const model = readOptionalModel(input.model);
  const pending = input.pendingQuestion;
  const pendingQuestion = pending && typeof pending === "object" ? readPendingQuestion(pending) : null;
  if (pending !== void 0 && !pendingQuestion)
    return null;
  return {
    sessionId,
    ...turnId !== void 0 ? { turnId } : {},
    ...model ? { model } : {},
    ...outcome,
    ...pendingQuestion ? { pendingQuestion } : {}
  };
}
function readPendingQuestion(input) {
  const { requestId, mode, request } = input;
  return isNonEmptyString(requestId) && isMiniAppAgentQuestionMode(mode) && isQuestionnaireRequest(request) ? { requestId, mode, request } : null;
}
function isMiniAppAgentQuestionMode(value) {
  return value === "questionnaire" || value === "feature-enable" || value === "plan";
}
function isQuestionnaireRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const request = value;
  return request.schemaVersion === 2 && isNonEmptyString(request.id) && Array.isArray(request.steps);
}
function readRunOutcome(input) {
  if (input.status !== "finished" && input.status !== "error" && input.status !== "aborted" && input.status !== "steered") {
    return null;
  }
  if (input.text !== void 0 && typeof input.text !== "string")
    return null;
  let error;
  if (input.error !== void 0) {
    if (!input.error || typeof input.error !== "object")
      return null;
    const { code, message } = input.error;
    if (typeof code !== "string" || typeof message !== "string")
      return null;
    error = { code, message };
  }
  return {
    status: input.status,
    ...input.text !== void 0 ? { text: input.text } : {},
    ...error ? { error } : {}
  };
}
function readMiniAppAgentRunEvent(value) {
  return readAgentStreamEvent(value, "run");
}
function readMiniAppSessionRunEvent(value) {
  return readAgentStreamEvent(value, "session-run");
}
function readMiniAppAgentObservedEvent(value) {
  return readAgentStreamEvent(value, "observed");
}
function readAgentStreamEvent(value, kind) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const input = value;
  const observed = kind === "observed";
  if (input.type === "run.queued")
    return observed ? null : readRunQueuedEvent(input);
  const { sessionId } = input;
  if (!isNonEmptyString(sessionId))
    return null;
  if (input.type === "question.requested") {
    return kind === "run" ? readQuestionRequestedEvent(sessionId, input) : null;
  }
  if (input.type === "permission.requested") {
    return kind === "run" ? readPermissionRequestedEvent(sessionId, input) : null;
  }
  const { turnId, title } = input;
  if (!isNonEmptyString(turnId))
    return null;
  if (observed && title !== void 0 && typeof title !== "string")
    return null;
  if (kind === "session-run" && title !== void 0)
    return null;
  const titled = observed && typeof title === "string" ? { title } : {};
  switch (input.type) {
    case "turn.started": {
      const model = readMiniAppAgentModelSelection(input.model);
      if (model)
        return { type: "turn.started", sessionId, turnId, model, ...titled };
      return kind !== "run" && input.model === void 0 ? { type: "turn.started", sessionId, turnId, ...titled } : null;
    }
    case "text.delta":
      return typeof input.text === "string" ? { type: "text.delta", sessionId, turnId, text: input.text } : null;
    case "message.committed":
      return typeof input.text === "string" ? { type: "message.committed", sessionId, turnId, text: input.text, ...titled } : null;
    case "tool.started":
      return typeof input.name === "string" ? { type: "tool.started", sessionId, turnId, name: input.name } : null;
    case "tool.finished":
      return typeof input.name === "string" && typeof input.ok === "boolean" ? { type: "tool.finished", sessionId, turnId, name: input.name, ok: input.ok } : null;
    case "turn.finished": {
      const outcome = readRunOutcome(input);
      return outcome ? { type: "turn.finished", sessionId, turnId, ...outcome, ...titled } : null;
    }
    case "message.pending":
    case "message.steered":
      return { type: input.type, sessionId, turnId };
    default:
      return null;
  }
}
function readRunQueuedEvent(input) {
  const { sessionId, position } = input;
  if (!isOptionalNonEmptyString(sessionId))
    return null;
  if (typeof position !== "number" || !Number.isSafeInteger(position) || position < 1)
    return null;
  return { type: "run.queued", ...sessionId !== void 0 ? { sessionId } : {}, position };
}
function readPermissionRequestedEvent(sessionId, input) {
  const { turnId, requestId, toolName, toolInput, reason } = input;
  if (!isOptionalNonEmptyString(turnId) || !isNonEmptyString(requestId) || typeof toolName !== "string" || typeof reason !== "string" || toolInput !== void 0 && typeof toolInput !== "string") {
    return null;
  }
  return {
    type: "permission.requested",
    sessionId,
    ...turnId !== void 0 ? { turnId } : {},
    requestId,
    toolName,
    ...toolInput !== void 0 ? { toolInput } : {},
    reason
  };
}
function readQuestionRequestedEvent(sessionId, input) {
  const { turnId } = input;
  if (!isOptionalNonEmptyString(turnId))
    return null;
  const question = readPendingQuestion(input);
  if (!question)
    return null;
  return {
    type: "question.requested",
    sessionId,
    ...turnId !== void 0 ? { turnId } : {},
    ...question
  };
}
function parseMiniAppAgentRunResult(value) {
  if (value && typeof value === "object") {
    const response = value;
    if (response.ok === true) {
      const result = readMiniAppAgentRunResult(response.result);
      if (result)
        return { ok: true, result };
    } else if (response.ok === false) {
      return readMiniAppAgentFailure(response);
    }
  }
  return { ok: false, code: "result_unknown" };
}
function parseMiniAppSessionRunResult(value) {
  const response = parseMiniAppAgentRunResult(value);
  if (!response.ok)
    return response;
  if (response.result.pendingQuestion !== void 0)
    return { ok: false, code: "result_unknown" };
  return response;
}
function parseMiniAppAgentReplyResult(value) {
  if (value && typeof value === "object") {
    const response = value;
    if (response.ok === true)
      return { ok: true };
    if (response.ok === false)
      return readMiniAppAgentFailure(response);
  }
  return { ok: false, code: "result_unknown" };
}
function readMiniAppAgentFailure(response) {
  const { code, reason, retryable } = response;
  if (!isMiniAppAgentFailureCode(code))
    return { ok: false, code: "result_unknown" };
  return {
    ok: false,
    code,
    ...code === "busy" && isMiniAppAgentBusyReason(reason) ? { reason } : {},
    ...typeof retryable === "boolean" ? { retryable } : {}
  };
}
function parseMiniAppAgentResultEnvelope(value, read) {
  if (value && typeof value === "object") {
    const response = value;
    if (response.ok === true) {
      const result = read(response.result);
      if (result)
        return { ok: true, result };
    } else if (response.ok === false) {
      return readMiniAppAgentFailure(response);
    }
  }
  return { ok: false, code: "result_unknown" };
}
function parseMiniAppAgentModelsResult(value) {
  return parseMiniAppAgentResultEnvelope(value, readMiniAppAgentModels);
}
function parseMiniAppAgentAgentsResult(value) {
  return parseMiniAppAgentResultEnvelope(value, readMiniAppAgentAgents);
}
function parseMiniAppAgentCreateResult(value) {
  return parseMiniAppAgentResultEnvelope(value, readMiniAppAgentCreateResponse);
}
function parseMiniAppAgentOpenResult(value) {
  return parseMiniAppAgentReplyResult(value);
}
function parseMiniAppAgentObserveResult(value) {
  if (!value || typeof value !== "object")
    return { ok: false, code: "runtime_unavailable" };
  const response = value;
  return response.ok === true ? { ok: true } : readReadFailure(response);
}
function readReadFailure(response) {
  if (response.ok !== false || !isMiniAppAgentFailureCode(response.code)) {
    return { ok: false, code: "runtime_unavailable" };
  }
  const { code, retryable } = response;
  return { ok: false, code, ...typeof retryable === "boolean" ? { retryable } : {} };
}
function parseMiniAppAgentSessionsResult(value) {
  if (!value || typeof value !== "object")
    return { ok: false, code: "runtime_unavailable" };
  const response = value;
  if (response.ok !== true)
    return readReadFailure(response);
  const sessions = readMiniAppAgentSessionList(response.sessions);
  return sessions ? { ok: true, sessions } : { ok: false, code: "runtime_unavailable" };
}
function parseMiniAppAgentSessionResult(value) {
  if (!value || typeof value !== "object")
    return { ok: false, code: "runtime_unavailable" };
  const response = value;
  if (response.ok !== true)
    return readReadFailure(response);
  if (response.session === void 0)
    return { ok: true };
  const session = readMiniAppAgentSessionDetail(response.session);
  return session ? { ok: true, session } : { ok: false, code: "runtime_unavailable" };
}
function isPlainRecord2(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// main/modules/browser/miniapp-files-preload.ts
var SUBSCRIBE = "miniapp:files-subscribe";
var UNSUBSCRIBE = "miniapp:files-unsubscribe";
var EVENT = "miniapp:files-event";
var isRecord2 = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var failure = (code) => miniAppPageFailure(code);
function createMiniAppFilesAPI(environment) {
  const entries = /* @__PURE__ */ new Set();
  let ended = false;
  let registered = false;
  let registration = 0;
  const receive = (_event, value) => {
    if (!isRecord2(value) || !isMiniAppFileOpen(value.open)) return;
    for (const { listener } of [...entries]) {
      try {
        listener(value.open);
      } catch {
        console.error("[miniapp] files listener threw");
      }
    }
  };
  const unregister = () => {
    if (!registered) return;
    registered = false;
    import_electron2.ipcRenderer.removeListener(EVENT, receive);
    try {
      import_electron2.ipcRenderer.send(UNSUBSCRIBE, {});
    } catch {
    }
  };
  const terminateAll = (code) => {
    const current = [...entries];
    entries.clear();
    unregister();
    for (const { onError } of current) {
      try {
        if (onError) onError(failure(code));
        else console.error("[miniapp] files subscription ended:", code);
      } catch {
        console.error("[miniapp] files onError handler threw");
      }
    }
  };
  const register = () => {
    const generation = ++registration;
    registered = true;
    import_electron2.ipcRenderer.on(EVENT, receive);
    void import_electron2.ipcRenderer.invoke(SUBSCRIBE, {}).then(
      (value) => {
        if (!registered || generation !== registration) return;
        if (isRecord2(value) && value.success === true) return;
        terminateAll(
          isRecord2(value) && isMiniAppHostErrorCode(value.code) ? value.code : "result_unknown"
        );
      },
      () => {
        if (generation !== registration) return;
        terminateAll("result_unknown");
      }
    );
  };
  environment.onPageHide(() => {
    ended = true;
    terminateAll("host_unavailable");
  });
  return {
    subscribe(listener, options) {
      const invalid = typeof listener !== "function" || options !== void 0 && (!isRecord2(options) || options.onError !== void 0 && typeof options.onError !== "function");
      const onError = typeof options?.onError === "function" ? options.onError : void 0;
      if (invalid || ended) {
        queueMicrotask(() => {
          try {
            if (onError) onError(failure(invalid ? "invalid_request" : "host_unavailable"));
          } catch {
            console.error("[miniapp] files onError handler threw");
          }
        });
        return { dispose: () => {
        } };
      }
      const entry = { listener, onError };
      entries.add(entry);
      if (!registered) register();
      return {
        dispose: () => {
          if (entries.delete(entry) && entries.size === 0) unregister();
        }
      };
    }
  };
}

// main/modules/browser/miniapp-host-preload.ts
var import_electron3 = require("electron");
var GET_STATE = "miniapp:host-get-state";
var SUBSCRIBE2 = "miniapp:host-subscribe";
var UNSUBSCRIBE2 = "miniapp:host-unsubscribe";
var EVENT2 = "miniapp:host-event";
var OPEN = "miniapp:host-open";
var READ_TIMEOUT_MS = 1e4;
var OPEN_TIMEOUT_MS = 65e3;
var isRecord3 = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function failure2(code) {
  return miniAppPageFailure(code);
}
async function invoke(channel, payload, timeoutMs = READ_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      import_electron3.ipcRenderer.invoke(channel, payload),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(failure2("result_unknown")), timeoutMs);
      })
    ]);
  } catch {
    throw failure2("result_unknown");
  } finally {
    clearTimeout(timer);
  }
}
function createMiniAppHostAPI(environment) {
  let sequence = 0;
  let ended = false;
  const subscriptions = /* @__PURE__ */ new Set();
  function subscribe(module2, parseState, listener, options) {
    const invalid = typeof listener !== "function" || options !== void 0 && (!isRecord3(options) || options.onError !== void 0 && typeof options.onError !== "function");
    const onError = typeof options?.onError === "function" ? options.onError : void 0;
    const subscriptionId = `host-${++sequence}`;
    let disposed = false;
    let registered = false;
    let revision = -1;
    let baselineTimer;
    function dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(baselineTimer);
      subscriptions.delete(dispose);
      if (!registered) return;
      import_electron3.ipcRenderer.removeListener(EVENT2, receive);
      try {
        import_electron3.ipcRenderer.send(UNSUBSCRIBE2, { subscriptionId });
      } catch {
      }
    }
    function terminate(code) {
      if (disposed) return;
      dispose();
      try {
        if (onError) onError(failure2(code));
        else console.error("[miniapp] Host subscription ended:", code);
      } catch {
        console.error("[miniapp] Host onError handler threw");
      }
    }
    function receive(_event, value) {
      if (disposed || !isRecord3(value) || value.subscriptionId !== subscriptionId) return;
      if (isRecord3(value.error)) {
        terminate(isMiniAppHostErrorCode(value.error.code) ? value.error.code : "result_unknown");
        return;
      }
      if (!Number.isSafeInteger(value.revision) || value.revision < 0) {
        terminate("result_unknown");
        return;
      }
      if (value.revision <= revision) return;
      const state = parseState(value.state);
      if (!state) {
        terminate("result_unknown");
        return;
      }
      revision = value.revision;
      clearTimeout(baselineTimer);
      try {
        listener(state);
      } catch {
        console.error("[miniapp] Host state listener threw");
      }
    }
    if (invalid || ended) {
      queueMicrotask(() => terminate(invalid ? "invalid_request" : "host_unavailable"));
      return { dispose };
    }
    import_electron3.ipcRenderer.on(EVENT2, receive);
    registered = true;
    subscriptions.add(dispose);
    baselineTimer = setTimeout(() => terminate("result_unknown"), READ_TIMEOUT_MS);
    void invoke(SUBSCRIBE2, { module: module2, subscriptionId }).then(
      (value) => {
        if (disposed) {
          try {
            import_electron3.ipcRenderer.send(UNSUBSCRIBE2, { subscriptionId });
          } catch {
          }
          return;
        }
        if (isRecord3(value) && value.success === true) {
          if (value.paused === true) clearTimeout(baselineTimer);
          return;
        }
        terminate(
          isRecord3(value) && isMiniAppHostErrorCode(value.code) ? value.code : "result_unknown"
        );
      },
      () => terminate("result_unknown")
    );
    return { dispose };
  }
  environment.onPageHide(() => {
    ended = true;
    for (const dispose of [...subscriptions]) dispose();
  });
  return {
    composer: {
      // Only an individually confirmed draft append. Sent messages are never writable here.
      append: (text) => environment.appendDraft(text)
    },
    ui: {
      async getState() {
        if (ended) throw failure2("host_unavailable");
        const result = parseMiniAppHostUIResponse(await invoke(GET_STATE, { module: "ui" }));
        if (!result) throw failure2("result_unknown");
        if (!result.success) throw failure2(result.code);
        return result.state;
      },
      subscribe: (listener, options) => subscribe("ui", parseMiniAppHostUIState, listener, options)
    },
    navigation: {
      async getState() {
        if (ended) throw failure2("host_unavailable");
        const result = parseMiniAppHostNavigationResponse(
          await invoke(GET_STATE, { module: "navigation" })
        );
        if (!result) throw failure2("result_unknown");
        if (!result.success) throw failure2(result.code);
        return result.state;
      },
      subscribe: (listener, options) => subscribe("navigation", parseMiniAppHostNavigationState, listener, options),
      async open(target) {
        const userActivated = environment.isUserActivated();
        if (!userActivated) throw failure2("not_permitted");
        if (ended) throw failure2("host_unavailable");
        const read = readMiniAppHostOpenTarget(target);
        if (!read.success) throw failure2(read.code);
        const result = parseMiniAppHostOpenResponse(
          await invoke(OPEN, { target: read.target, userActivated }, OPEN_TIMEOUT_MS)
        );
        if (!result) throw failure2("result_unknown");
        if (!result.success) throw failure2(result.code);
        return result.result;
      }
    }
  };
}

// main/modules/browser/miniapp-preload.ts
var MINIAPP_COMPOSER_APPEND = "miniapp:composer-append";
var MINIAPP_AGENT_RUN = "miniapp:agent-run";
var MINIAPP_SESSION_RUN = "miniapp:session-run";
var MINIAPP_AGENT_CANCEL = "miniapp:agent-cancel";
var MINIAPP_DEPRECATED_API = "miniapp:deprecated-api";
var MINIAPP_AGENT_EVENT = "miniapp:agent-event";
var MINIAPP_AGENT_REPLY = "miniapp:agent-reply";
var MINIAPP_AGENT_ANSWER = "miniapp:agent-answer";
var MINIAPP_AGENT_OPEN = "miniapp:agent-open";
var MINIAPP_AGENT_MODELS = "miniapp:agent-models";
var MINIAPP_AGENT_AGENTS = "miniapp:agent-agents";
var MINIAPP_AGENT_CREATE = "miniapp:agent-create";
var MINIAPP_AGENT_OBSERVE = "miniapp:agent-observe";
var MINIAPP_AGENT_SESSIONS = "miniapp:agent-sessions";
var MINIAPP_AGENT_SESSION = "miniapp:agent-session";
var MINIAPP_TOOL_REQUEST = "miniapp:tool-request";
var TOOL_PERMISSIONS = /* @__PURE__ */ new Set(["allow", "ask", "deny"]);
var MINIAPP_SPEECH_TRANSCRIBE = "miniapp:speech-transcribe";
var MINIAPP_SPEECH_PARTIAL = "miniapp:speech-partial";
var speechRequestSequence = 0;
async function transcribeSpeech(input, options) {
  if (!input || typeof input !== "object") throw miniAppPageFailure("invalid_request");
  const { audio, format } = input;
  if (!isMiniAppSpeechAudioFormat(format)) throw miniAppPageFailure("invalid_request");
  const read = readMiniAppSpeechAudio(audio);
  if (!read.ok) throw miniAppPageFailure(read.code);
  const samples = read.audio.byteLength === read.audio.buffer.byteLength ? read.audio : read.audio.slice();
  const requestId = `speech-${++speechRequestSequence}`;
  const onPartial = typeof options?.onPartial === "function" ? options.onPartial : void 0;
  const listener = (_event, message) => {
    const partial = readMiniAppSpeechPartialMessage(message);
    if (!onPartial || partial?.requestId !== requestId) return;
    try {
      onPartial(partial.text);
    } catch (error) {
      console.error("[miniapp] speech onPartial handler threw", error);
    }
  };
  if (onPartial) import_electron4.ipcRenderer.on(MINIAPP_SPEECH_PARTIAL, listener);
  let response;
  try {
    response = await import_electron4.ipcRenderer.invoke(MINIAPP_SPEECH_TRANSCRIBE, {
      requestId,
      audio: samples,
      format: MINIAPP_SPEECH_AUDIO_FORMAT
    });
  } catch {
    throw miniAppPageFailure("result_unknown");
  } finally {
    if (onPartial) import_electron4.ipcRenderer.removeListener(MINIAPP_SPEECH_PARTIAL, listener);
  }
  const result = parseMiniAppSpeechTranscribeResponse(response);
  if (!result) throw miniAppPageFailure("result_unknown");
  if (!result.ok) throw miniAppPageFailure(result.code);
  return result.result;
}
var agentRequestPrefix = Math.random().toString(36).slice(2, 10);
var agentRequestSequence = 0;
var inFlightAgentRequests = /* @__PURE__ */ new Set();
var SETTLEMENT_GUARD_MS = 1e4;
async function followAgentStream(input) {
  const { requestId, onEvent, read } = input;
  let isSettled = false;
  let settle = () => void 0;
  const settled = new Promise((resolve) => {
    settle = (response) => {
      isSettled = true;
      resolve(response);
    };
  });
  const listener = (_event, message) => {
    if (!message || typeof message !== "object") return;
    const envelope = message;
    if (envelope.requestId !== requestId) return;
    if ("settled" in envelope) {
      settle(envelope.settled);
      return;
    }
    const event = read(envelope.event);
    if (!event) return;
    try {
      onEvent(event);
    } catch (error) {
      console.error("[miniapp] agent onEvent handler threw", error);
    }
  };
  import_electron4.ipcRenderer.on(MINIAPP_AGENT_EVENT, listener);
  let guard;
  try {
    let reply;
    try {
      reply = await input.invoke();
    } catch {
      if (isSettled) return await settled;
      throw agentFailureError(input.lost);
    }
    return await Promise.race([
      settled,
      new Promise((resolve) => {
        guard = setTimeout(() => {
          console.error(
            "[miniapp] agent request answered without a settlement on its event channel",
            requestId
          );
          resolve(reply);
        }, SETTLEMENT_GUARD_MS);
      })
    ]);
  } finally {
    if (guard !== void 0) clearTimeout(guard);
    import_electron4.ipcRenderer.removeListener(MINIAPP_AGENT_EVENT, listener);
  }
}
async function observeAgent(input, options) {
  const fields = input && typeof input === "object" ? input : {};
  const request = readMiniAppAgentObserveRequest({
    ...fields,
    requestId: fields.requestId ?? `${agentRequestPrefix}-${++agentRequestSequence}`
  });
  const onEvent = options?.onEvent;
  if (!request || typeof onEvent !== "function") throw agentFailureError("invalid_request");
  const { requestId } = request;
  if (inFlightAgentRequests.has(requestId)) throw agentFailureError("busy");
  inFlightAgentRequests.add(requestId);
  let response;
  try {
    response = await followAgentStream({
      requestId,
      onEvent,
      read: readMiniAppAgentObservedEvent,
      invoke: () => import_electron4.ipcRenderer.invoke(MINIAPP_AGENT_OBSERVE, request),
      // Observing changes nothing, so a lost settlement is simply retryable.
      lost: "runtime_unavailable"
    });
  } finally {
    inFlightAgentRequests.delete(requestId);
  }
  const result = parseMiniAppAgentObserveResult(response);
  if (!result.ok) throw agentFailureError(result);
}
function listAgents() {
  return invokeAgentCall(MINIAPP_AGENT_AGENTS, {}, parseMiniAppAgentAgentsResult);
}
async function listAgentSessions() {
  let response;
  try {
    response = await import_electron4.ipcRenderer.invoke(MINIAPP_AGENT_SESSIONS);
  } catch {
    throw agentFailureError("runtime_unavailable");
  }
  const result = parseMiniAppAgentSessionsResult(response);
  if (!result.ok) throw agentFailureError(result);
  return { sessions: result.sessions };
}
async function getAgentSession(sessionId) {
  const request = readMiniAppAgentSessionRequest(sessionId === void 0 ? {} : { sessionId });
  if (!request) throw agentFailureError("invalid_request");
  let response;
  try {
    response = await import_electron4.ipcRenderer.invoke(MINIAPP_AGENT_SESSION, request);
  } catch {
    throw agentFailureError("runtime_unavailable");
  }
  const result = parseMiniAppAgentSessionResult(response);
  if (!result.ok) throw agentFailureError(result);
  if (!result.session && request.sessionId !== void 0)
    throw agentFailureError("runtime_unavailable");
  return result.session;
}
var deprecatedApiWarned = /* @__PURE__ */ new Set();
function deprecatedAlias(id, replacement) {
  return ((...args) => {
    warnDeprecatedGlobal(id);
    return replacement(...args);
  });
}
function warnDeprecatedGlobal(id) {
  if (deprecatedApiWarned.has(id)) return;
  deprecatedApiWarned.add(id);
  console.warn(miniAppDeprecationWarning(id, "window.miniapp."));
  try {
    import_electron4.ipcRenderer.send(MINIAPP_DEPRECATED_API, { id });
  } catch {
  }
}
async function invokeAgentTurn(turn, requestId, payload, options) {
  if (inFlightAgentRequests.has(requestId)) throw agentFailureError("busy");
  const onEvent = typeof options?.onEvent === "function" ? options.onEvent : void 0;
  inFlightAgentRequests.add(requestId);
  const observe = onEvent !== void 0;
  const invoke2 = () => import_electron4.ipcRenderer.invoke(turn.channel, { requestId, ...payload, observe });
  let response;
  try {
    if (onEvent) {
      response = await followAgentStream({
        requestId,
        onEvent,
        read: turn.read,
        invoke: invoke2,
        // The turn may already have been submitted; never retry implicitly.
        lost: "result_unknown"
      });
    } else {
      try {
        response = await invoke2();
      } catch {
        throw agentFailureError("result_unknown");
      }
    }
  } finally {
    inFlightAgentRequests.delete(requestId);
  }
  const result = turn.parse(response);
  if (!result.ok) throw agentFailureError(result);
  return result.result;
}
var AGENT_TURN = {
  read: readMiniAppAgentRunEvent,
  parse: parseMiniAppAgentRunResult
};
function cancelAgentRequest(requestId) {
  if (!inFlightAgentRequests.has(requestId)) return;
  import_electron4.ipcRenderer.send(MINIAPP_AGENT_CANCEL, { requestId });
}
async function runSession(input, options) {
  const fields = input && typeof input === "object" ? input : {};
  const request = readMiniAppSessionRunRequest({
    text: fields.text,
    sessionId: fields.sessionId,
    whenBusy: fields.whenBusy,
    model: fields.model,
    agent: fields.agent,
    requestId: fields.requestId ?? `${agentRequestPrefix}-${++agentRequestSequence}`
  });
  if (!request) throw agentFailureError("invalid_request");
  const { requestId, text, sessionId, whenBusy } = request;
  return invokeAgentTurn(
    {
      channel: MINIAPP_SESSION_RUN,
      read: readMiniAppSessionRunEvent,
      parse: parseMiniAppSessionRunResult
    },
    requestId,
    {
      text,
      ...sessionId !== void 0 ? { sessionId } : {},
      ...whenBusy !== void 0 ? { whenBusy } : {}
    },
    options
  );
}
function agentFailureError(failure3) {
  const { code, reason, retryable } = typeof failure3 === "string" ? { code: failure3 } : failure3;
  return miniAppPageFailure(code, {
    ...reason ? { reason } : {},
    retryable: isMiniAppAgentFailureRetryable({ code, retryable })
  });
}
async function invokeAgentCall(channel, payload, parse) {
  let response;
  try {
    response = await import_electron4.ipcRenderer.invoke(channel, payload);
  } catch {
    throw agentFailureError("result_unknown");
  }
  const result = parse(response);
  if (!result.ok) throw agentFailureError(result);
  return result.result;
}
var MINIAPP_WINDOW_GET_STATE = "miniapp:window-get-state";
var MINIAPP_WINDOW_UPDATE = "miniapp:window-update";
var MINIAPP_WINDOW_FOCUS = "miniapp:window-focus";
var WINDOW_STATE_POLL_INTERVAL_MS = 1e3;
var WINDOW_UPDATE_FRAME_FALLBACK_MS = 16;
var WINDOW_UPDATE_HIDDEN_FALLBACK_MS = 50;
var windowGlobal = globalThis;
if (process.isMainFrame) {
  const argv = Array.isArray(process.argv) ? process.argv : void 0;
  const argument = (prefix) => argv?.find((value) => value.startsWith(prefix))?.slice(prefix.length);
  const surfaceId = argument(MINIAPP_SURFACE_ID_ARGUMENT_PREFIX) ?? "";
  const appendDraft = async (text) => {
    if (typeof text !== "string") {
      throw miniAppPageFailure("invalid_request");
    }
    if (text.length > MINIAPP_COMPOSER_MAX_TEXT_LENGTH) {
      throw miniAppPageFailure("text_too_large");
    }
    let response;
    try {
      response = await import_electron4.ipcRenderer.invoke(MINIAPP_COMPOSER_APPEND, { text });
    } catch {
      throw miniAppPageFailure("result_unknown");
    }
    const result = parseMiniAppComposerAppendResult(response);
    if (!result) throw miniAppPageFailure("result_unknown");
    if (!result.success) throw miniAppPageFailure(result.code);
  };
  const miniapp = {
    message: {
      // Sent messages are never writable here; only an individually confirmed draft append.
      append: deprecatedAlias("MINIAPP-DEP-005", appendDraft)
    },
    agent: {
      // Identity is resolved by Main from this tab; the payload carries only text and session.
      async run(input, options) {
        const request = readMiniAppAgentRunRequest({
          text: input?.text,
          sessionId: input?.sessionId,
          model: input?.model,
          agent: input?.agent,
          whenBusy: input?.whenBusy,
          requestId: input?.requestId ?? `${agentRequestPrefix}-${++agentRequestSequence}`
        });
        if (!request) throw agentFailureError("invalid_request");
        const { requestId, text, sessionId, model, agent, whenBusy } = request;
        return invokeAgentTurn(
          { channel: MINIAPP_AGENT_RUN, ...AGENT_TURN },
          requestId,
          {
            text,
            ...sessionId !== void 0 ? { sessionId } : {},
            ...model ? { model } : {},
            ...agent !== void 0 ? { agent } : {},
            ...whenBusy !== void 0 ? { whenBusy } : {}
          },
          options
        );
      },
      cancel: cancelAgentRequest,
      async reply(input) {
        const request = readMiniAppAgentReplyRequest(input);
        if (!request) throw agentFailureError("invalid_request");
        let response;
        try {
          response = await import_electron4.ipcRenderer.invoke(MINIAPP_AGENT_REPLY, request);
        } catch {
          throw agentFailureError("result_unknown");
        }
        const result = parseMiniAppAgentReplyResult(response);
        if (!result.ok) throw agentFailureError(result);
      },
      async answer(input, options) {
        const request = readMiniAppAgentAnswerRequest({
          sessionId: input?.sessionId,
          questionId: input?.questionId,
          answers: input?.answers,
          model: input?.model,
          requestId: input?.requestId ?? `${agentRequestPrefix}-${++agentRequestSequence}`
        });
        if (!request) throw agentFailureError("invalid_request");
        const { requestId, sessionId, questionId, answers, model } = request;
        return invokeAgentTurn(
          { channel: MINIAPP_AGENT_ANSWER, ...AGENT_TURN },
          requestId,
          { sessionId, questionId, answers, ...model ? { model } : {} },
          options
        );
      },
      // Shows one of this plugin's own sessions in the host chat's side panel.
      async open(sessionId) {
        const request = readMiniAppAgentOpenRequest({ sessionId });
        if (!request) throw agentFailureError("invalid_request");
        let response;
        try {
          response = await import_electron4.ipcRenderer.invoke(MINIAPP_AGENT_OPEN, request);
        } catch {
          throw agentFailureError("result_unknown");
        }
        const result = parseMiniAppAgentOpenResult(response);
        if (!result.ok) throw agentFailureError(result);
      },
      // The enabled models, the default, and the host chat's current model when there is one.
      models() {
        return invokeAgentCall(MINIAPP_AGENT_MODELS, {}, parseMiniAppAgentModelsResult);
      },
      list: listAgents,
      /** @deprecated `agent.list`. */
      agents: deprecatedAlias("MINIAPP-DEP-001", listAgents),
      // A session without a turn; `run({ sessionId })` continues it.
      async create(input) {
        const request = readMiniAppAgentCreateRequest(input ?? {});
        if (!request) throw agentFailureError("invalid_request");
        return invokeAgentCall(MINIAPP_AGENT_CREATE, request, parseMiniAppAgentCreateResult);
      },
      /** @deprecated `session.observe`. */
      observe: deprecatedAlias("MINIAPP-DEP-004", observeAgent),
      /** @deprecated `session.list`. */
      sessions: deprecatedAlias("MINIAPP-DEP-002", listAgentSessions),
      /** @deprecated `session.get`. */
      session: deprecatedAlias("MINIAPP-DEP-003", getAgentSession)
    },
    // The user's conversations; `session.read` for anything but this Mini App's own sessions.
    session: {
      list: listAgentSessions,
      get: getAgentSession,
      observe: observeAgent,
      run: runSession,
      cancel: cancelAgentRequest
    },
    // Only `request`: listing and calling tools is Node `context.tool`.
    tool: {
      async request(names) {
        if (windowGlobal.navigator?.userActivation?.isActive !== true) {
          throw miniAppPageFailure("invalid_request");
        }
        if (!Array.isArray(names) || names.length === 0 || names.length > MINIAPP_TOOL_REQUEST_MAX_NAMES || !names.every((name) => typeof name === "string")) {
          throw miniAppPageFailure("invalid_request");
        }
        let response;
        try {
          response = await import_electron4.ipcRenderer.invoke(MINIAPP_TOOL_REQUEST, { names: [...names] });
        } catch {
          throw miniAppPageFailure("result_unknown");
        }
        return readToolRequestResponse(response);
      }
    },
    window: createMiniAppWindowHandle(surfaceId),
    host: createMiniAppHostAPI({
      isUserActivated: () => windowGlobal.navigator?.userActivation?.isActive === true,
      onPageHide: (handler) => windowGlobal.addEventListener?.("pagehide", handler),
      appendDraft
    }),
    files: createMiniAppFilesAPI({
      onPageHide: (handler) => windowGlobal.addEventListener?.("pagehide", handler)
    }),
    // Requires `deviceAccess: ["microphone"]` and that switch on; Main decides per call.
    speech: {
      transcribe(input, options) {
        return transcribeSpeech(input, options);
      }
    },
    // Fixed per Host version; answers nothing about this Mini App's manifest or grants.
    capabilities: {
      has(name) {
        return typeof name === "string" && hasMiniAppCapability("page", name);
      }
    }
  };
  exposeMiniApp({
    message: miniapp.message,
    agent: miniapp.agent,
    session: miniapp.session,
    tool: miniapp.tool,
    window: miniapp.window,
    host: miniapp.host,
    files: miniapp.files,
    speech: miniapp.speech,
    capabilities: miniapp.capabilities
  });
}
function exposeMiniApp(api) {
  import_electron4.contextBridge.exposeInMainWorld("miniapp", api);
  const legacy = {
    ...api,
    capabilities: {
      has(name) {
        return typeof name === "string" && hasMiniAppCapabilityOnAnySurface(name);
      }
    }
  };
  import_electron4.contextBridge.exposeInMainWorld("mcode", {
    miniapp: warnOncePerMethod(legacy, "MINIAPP-DEP-006")
  });
}
var LEGACY_FAILURE_NAMESPACES = /* @__PURE__ */ new Set(["host", "files"]);
function warnOncePerMethod(api, id) {
  const convert = (path, error) => {
    if (!isMiniAppPageFailure(error)) return error;
    const message = error.message === "permission_denied" ? "not_permitted" : error.message;
    if (!LEGACY_FAILURE_NAMESPACES.has(path[0] ?? "")) {
      return new Error(message);
    }
    return { code: message, message };
  };
  const convertArguments = (path, args) => {
    const index = args.findIndex((arg) => typeof arg === "object" && arg !== null);
    if (index < 0) return args;
    const options = args[index];
    const onError = options.onError;
    if (typeof onError !== "function") return args;
    const copy = [...args];
    copy[index] = { ...options, onError: (error) => onError(convert(path, error)) };
    return copy;
  };
  const settle = (path, result) => result instanceof Promise ? result.catch((error) => Promise.reject(convert(path, error))) : result;
  const wrap = (value, path) => {
    if (typeof value === "function") {
      const call = value;
      return function warnOnce(...args) {
        warnDeprecatedGlobal(id);
        try {
          return settle(path, Reflect.apply(call, this, convertArguments(path, args)));
        } catch (error) {
          throw convert(path, error);
        }
      };
    }
    if (typeof value !== "object" || value === null) return value;
    const copy = {};
    for (const [name, entry] of Object.entries(value)) {
      copy[name] = wrap(entry, [...path, name]);
    }
    return copy;
  };
  return wrap(api, []);
}
function readToolRequestResponse(response) {
  const value = response ?? {};
  if (value.success === false && typeof value.code === "string")
    throw miniAppPageFailure(value.code);
  const permissions = value.permissions;
  if (value.success !== true || !permissions || typeof permissions !== "object" || !Object.values(permissions).every((verdict) => TOOL_PERMISSIONS.has(verdict))) {
    throw miniAppPageFailure("result_unknown");
  }
  return { ...permissions };
}
function createMiniAppWindowHandle(surfaceId) {
  let pendingFrame = null;
  let cancelScheduledFlush = null;
  const listeners = /* @__PURE__ */ new Set();
  let pollHandle = null;
  let lastDeliveredJson = null;
  function hasActiveGesture() {
    return windowGlobal.navigator?.userActivation?.isActive === true;
  }
  function scheduleFlush() {
    const raf = windowGlobal.requestAnimationFrame;
    if (typeof raf !== "function") {
      const handle = setTimeout(() => flushPendingFrame(), WINDOW_UPDATE_FRAME_FALLBACK_MS);
      cancelScheduledFlush = () => clearTimeout(handle);
      return;
    }
    const timeout = setTimeout(() => flushPendingFrame(), WINDOW_UPDATE_HIDDEN_FALLBACK_MS);
    const rafHandle = raf(() => flushPendingFrame());
    cancelScheduledFlush = () => {
      windowGlobal.cancelAnimationFrame?.(rafHandle);
      clearTimeout(timeout);
    };
  }
  function flushPendingFrame() {
    if (!pendingFrame) return;
    cancelScheduledFlush?.();
    cancelScheduledFlush = null;
    const { patch, waiters, userActivated } = pendingFrame;
    pendingFrame = null;
    dispatchUpdate(patch, userActivated).then(
      (state) => waiters.forEach((waiter) => waiter.resolve(state)),
      (error) => waiters.forEach((waiter) => waiter.reject(error))
    );
  }
  function deliverStateChange(state) {
    lastDeliveredJson = JSON.stringify(state);
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
      }
    }
  }
  async function invokeWindowIpc(channel, ...args) {
    let response;
    try {
      response = await import_electron4.ipcRenderer.invoke(channel, ...args);
    } catch {
      throw miniAppPageFailure("result_unknown");
    }
    const parsed = parseMiniAppWindowResult(response);
    if (!parsed) throw miniAppPageFailure("result_unknown");
    if (!parsed.success) throw miniAppPageFailure(parsed.code);
    return parsed.state;
  }
  async function dispatchUpdate(patch, userActivated) {
    const state = await invokeWindowIpc(MINIAPP_WINDOW_UPDATE, { patch, userActivated });
    deliverStateChange(state);
    return state;
  }
  function stopPolling() {
    if (pollHandle === null) return;
    clearInterval(pollHandle);
    pollHandle = null;
  }
  function ensurePolling() {
    if (pollHandle !== null) return;
    pollHandle = setInterval(() => {
      getState().then(
        (state) => {
          const json = JSON.stringify(state);
          if (lastDeliveredJson === null) {
            lastDeliveredJson = json;
            return;
          }
          if (json !== lastDeliveredJson) deliverStateChange(state);
        },
        () => {
        }
      );
    }, WINDOW_STATE_POLL_INTERVAL_MS);
  }
  async function getState() {
    if (!surfaceId) throw miniAppPageFailure("result_unknown");
    return invokeWindowIpc(MINIAPP_WINDOW_GET_STATE);
  }
  async function update(patch) {
    if (!surfaceId) throw miniAppPageFailure("result_unknown");
    const parsed = parseMiniAppWindowPatch(patch);
    if (!parsed.ok) throw miniAppPageFailure(parsed.code);
    const validated = parsed.patch;
    const activated = hasActiveGesture();
    if (validated.mode !== void 0) {
      if (!activated) throw miniAppPageFailure("not_permitted");
      flushPendingFrame();
      return dispatchUpdate(validated, true);
    }
    return new Promise((resolve, reject) => {
      const frame = pendingFrame ?? { patch: {}, waiters: [], userActivated: false };
      if (!pendingFrame) {
        pendingFrame = frame;
        scheduleFlush();
      }
      Object.assign(frame.patch, validated);
      frame.userActivated = frame.userActivated || activated;
      frame.waiters.push({ resolve, reject });
    });
  }
  async function focus() {
    if (!surfaceId) throw miniAppPageFailure("result_unknown");
    if (!hasActiveGesture()) throw miniAppPageFailure("not_permitted");
    await invokeWindowIpc(MINIAPP_WINDOW_FOCUS, { userActivated: true });
  }
  function onDidChangeState(listener) {
    if (typeof listener !== "function") throw miniAppPageFailure("invalid_request");
    const isFirstSubscriber = listeners.size === 0;
    listeners.add(listener);
    if (isFirstSubscriber) {
      getState().then(
        (state) => {
          lastDeliveredJson = JSON.stringify(state);
        },
        () => {
        }
      );
    }
    ensurePolling();
    return {
      dispose() {
        if (listeners.delete(listener) && listeners.size === 0) {
          stopPolling();
          lastDeliveredJson = null;
        }
      }
    };
  }
  windowGlobal.addEventListener?.("pagehide", () => {
    stopPolling();
    listeners.clear();
  });
  return { id: surfaceId, getState, update, focus, onDidChangeState };
}
