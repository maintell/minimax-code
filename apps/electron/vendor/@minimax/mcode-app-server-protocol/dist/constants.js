import { APP_SERVER_BINARY_PAYLOAD_ENCODINGS } from './binary-frame.js';
import { RUNTIME_TRANSPORT_DEFAULT_STREAM_WINDOW, RUNTIME_TRANSPORT_MAX_STREAM_WINDOW, RUNTIME_TRANSPORT_PROTOCOL_VERSION, } from './runtime-transport.js';
/** Current outer wire version implemented by this package. */
export const APP_SERVER_PROTOCOL_VERSION = 1;
export const DEFAULT_APP_SERVER_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const APP_SERVER_DESKTOP_SERVICE_METHOD = 'desktopService/transport';
export const APP_SERVER_RUNTIME_AUTH_CONTEXT_METHOD = 'runtime/authContext';
export const APP_SERVER_ACCOUNT_READ_METHOD = 'account/read';
export const APP_SERVER_ACCOUNT_LOGIN_START_METHOD = 'account/login/start';
export const APP_SERVER_ACCOUNT_LOGIN_CANCEL_METHOD = 'account/login/cancel';
export const APP_SERVER_ACCOUNT_LOGOUT_METHOD = 'account/logout';
export const APP_SERVER_ACCOUNT_LOGIN_COMPLETED_METHOD = 'account/login/completed';
export const APP_SERVER_ACCOUNT_UPDATED_METHOD = 'account/updated';
export const APP_SERVER_PREPARE_RESTART_METHOD = 'server/prepareRestart';
export const APP_SERVER_CONTROL_METHODS = [
    APP_SERVER_ACCOUNT_READ_METHOD,
    APP_SERVER_ACCOUNT_LOGIN_START_METHOD,
    APP_SERVER_ACCOUNT_LOGIN_CANCEL_METHOD,
    APP_SERVER_ACCOUNT_LOGOUT_METHOD,
    APP_SERVER_PREPARE_RESTART_METHOD,
];
export const APP_SERVER_METHODS = [
    'initialize',
    ...APP_SERVER_CONTROL_METHODS,
    APP_SERVER_DESKTOP_SERVICE_METHOD,
];
export const APP_SERVER_CLIENT_NOTIFICATION_METHODS = [
    'initialized',
    APP_SERVER_DESKTOP_SERVICE_METHOD,
];
export const APP_SERVER_SERVER_NOTIFICATION_METHODS = [
    APP_SERVER_ACCOUNT_LOGIN_COMPLETED_METHOD,
    APP_SERVER_ACCOUNT_UPDATED_METHOD,
    APP_SERVER_DESKTOP_SERVICE_METHOD,
];
export const APP_SERVER_ERROR_CODES = {
    parseError: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internalError: -32603,
    overloaded: -32001,
    notInitialized: -32002,
    alreadyInitialized: -32003,
    unsupportedTransport: -32004,
    unsupportedProtocol: -32005,
    authOperationFailed: -32010,
};
export const APP_SERVER_DESKTOP_SERVICE_CAPABILITIES = {
    contract: 'DesktopService',
    transportMethod: APP_SERVER_DESKTOP_SERVICE_METHOD,
    transportProtocolVersion: RUNTIME_TRANSPORT_PROTOCOL_VERSION,
    requestFrame: 'RuntimeTransportWireRequestFrame',
    responseFrames: ['response-start', 'stream-chunk', 'stream-done', 'stream-error'],
    /**
     * Baseline payload encoding. Always base64 so a peer that predates the
     * binary framing keeps reading this field and stays on the JSON wire.
     * The negotiated encoding for one connection is reported separately as
     * `binaryPayloadEncoding` inside that connection's `initialize` result.
     */
    binaryPayloadEncoding: 'base64',
    /** Encodings this build can handle, best first. Purely additive. */
    binaryPayloadEncodings: APP_SERVER_BINARY_PAYLOAD_ENCODINGS,
    flowControl: ['streamWindow', 'stream-credit', 'abort'],
    defaultStreamWindow: RUNTIME_TRANSPORT_DEFAULT_STREAM_WINDOW,
    maxStreamWindow: RUNTIME_TRANSPORT_MAX_STREAM_WINDOW,
};
/**
 * Remote project icon updates through DesktopService `updateProject`.
 * Desktop reads the same value as `RUNTIME_FEATURE_PROJECT_ICON_UPDATE`.
 */
export const APP_SERVER_FEATURE_PROJECT_ICON_UPDATE = 'project.icon.update';
/**
 * Chunked workspace file saves through DesktopService `BeginWorkspaceFileUpload` and friends,
 * for files that do not fit one request. Desktop reads the same value as
 * `RUNTIME_FEATURE_WORKSPACE_FILE_CHUNKED_UPLOAD`; without it Desktop keeps `SaveWorkspaceFile`.
 */
export const APP_SERVER_FEATURE_WORKSPACE_FILE_CHUNKED_UPLOAD = 'workspace.file.chunked-upload';
/**
 * Per-Session advisor model selection through DesktopService `SelectAdvisorModel`,
 * `ListModelsResp.advisor` and `SessionInfoView.advisor`. Declared only when the
 * app-server's package ships the advisor (`beta.advisor`), so it is not
 * part of the static `APP_SERVER_FEATURES`. Desktop reads the same value as
 * `RUNTIME_FEATURE_SESSION_ADVISOR`.
 */
export const APP_SERVER_FEATURE_SESSION_ADVISOR = 'session.advisor';
/**
 * AskUser v2: `ask_user` creates sync/async questionnaires (countdown, Goal auto-select) instead
 * of ending the Turn. Desktop reads the same value as `RUNTIME_FEATURE_QUESTIONNAIRE_RESPONSE_MODE`.
 */
export const APP_SERVER_FEATURE_QUESTIONNAIRE_RESPONSE_MODE = 'questionnaire.response-mode';
/**
 * LLM Context Inspector through DesktopService `GetLlmContextCapture` and friends; captured
 * context stays on the SSH host. Desktop reads the same value as
 * `RUNTIME_FEATURE_LLM_CONTEXT_INSPECTOR`.
 */
export const APP_SERVER_FEATURE_LLM_CONTEXT_INSPECTOR = 'llm-context.inspector';
/**
 * In-conversation plugin recommendation (`search_plugins` / `request_plugin`) whose cards install
 * and connect on the SSH host. Desktop reads the same value as
 * `RUNTIME_FEATURE_PLUGIN_RECOMMENDATION`.
 */
export const APP_SERVER_FEATURE_PLUGIN_RECOMMENDATION = 'plugin.recommendation';
/**
 * Agent-written model access extensions (authoring tool and Skill, consent requests, relist) on
 * the SSH host. Desktop reads the same value as `RUNTIME_FEATURE_MODEL_ACCESS_AUTHORING`.
 */
export const APP_SERVER_FEATURE_MODEL_ACCESS_AUTHORING = 'model-access.authoring';
/**
 * Memory V2 on the SSH host: the store lives under that host's dataDir, recall, capture and the
 * memory tools run there, and the per-Session memory policy (`/memory`) controls them. Desktop
 * reads the same value as `RUNTIME_FEATURE_MEMORY_V2`; an older host without it never assembles
 * Memory V2, so Desktop does not offer `/memory` for it as if it worked.
 */
export const APP_SERVER_FEATURE_MEMORY_V2 = 'memory.v2';
/**
 * Sub-Agent Follow model tier (`agent.md` `modelMode: follow`) on the SSH host. An older host
 * neither stores nor projects the field, so Desktop reads the same value as
 * `RUNTIME_FEATURE_AGENT_MODEL_FOLLOW` and does not offer Follow for a host without it.
 */
export const APP_SERVER_FEATURE_AGENT_MODEL_FOLLOW = 'agent.model.follow';
/** Lists live heads and checks out remote refs as local tracking branches. */
export const APP_SERVER_FEATURE_GIT_REMOTE_BRANCHES = 'workspace.git.remote-branches';
/**
 * External Bunny assignment execution on the SSH host: the coordinator on the local Desktop
 * dispatches tasks over the peer channel, and the SSH host executes them in isolated external
 * task tables with an outbox. Desktop reads the same value as `RUNTIME_FEATURE_ASSIGNMENT_EXECUTOR`.
 */
export const APP_SERVER_FEATURE_ASSIGNMENT_EXECUTOR = 'assignment.executor.v1';
/** GetAssignmentExecution counts unanswered questions in the whole task subtree. */
export const APP_SERVER_FEATURE_ASSIGNMENT_TASK_QUESTIONS = 'assignment.executor.task-questions';
/** ExecuteAssignment understands the versioned coordinator permission snapshot. */
export const APP_SERVER_FEATURE_ASSIGNMENT_PERMISSION_SNAPSHOT = 'assignment.executor.permission-snapshot';
/**
 * Additive business features declared in `initialize.capabilities.features`.
 * New features extend this list without changing the protocol version.
 */
export const APP_SERVER_FEATURES = [
    APP_SERVER_FEATURE_PROJECT_ICON_UPDATE,
    APP_SERVER_FEATURE_WORKSPACE_FILE_CHUNKED_UPLOAD,
    APP_SERVER_FEATURE_QUESTIONNAIRE_RESPONSE_MODE,
    APP_SERVER_FEATURE_LLM_CONTEXT_INSPECTOR,
    APP_SERVER_FEATURE_PLUGIN_RECOMMENDATION,
    APP_SERVER_FEATURE_MODEL_ACCESS_AUTHORING,
    APP_SERVER_FEATURE_MEMORY_V2,
    APP_SERVER_FEATURE_AGENT_MODEL_FOLLOW,
    APP_SERVER_FEATURE_GIT_REMOTE_BRANCHES,
    APP_SERVER_FEATURE_ASSIGNMENT_EXECUTOR,
    APP_SERVER_FEATURE_ASSIGNMENT_TASK_QUESTIONS,
    APP_SERVER_FEATURE_ASSIGNMENT_PERMISSION_SNAPSHOT,
];
/**
 * Remote Computer Use on the SSH host. Declared only when the app-server
 * process owns a Computer Use client (macOS / Windows), so it is not part of
 * the static `APP_SERVER_FEATURES`. Desktop reads the same value as
 * `RUNTIME_FEATURE_COMPUTER_USE`.
 */
export const APP_SERVER_FEATURE_COMPUTER_USE = 'computer.use';
export const APP_SERVER_DAEMON_STATE_VERSION = 1;
//# sourceMappingURL=constants.js.map