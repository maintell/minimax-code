/** Stable identity for the process-owned local Desktop Runtime. */
export const LOCAL_DESKTOP_RUNTIME_ID = 'local';
/** Namespace for runtimes owned by persisted SSH projects. */
export const SSH_PROJECT_RUNTIME_ID_PREFIX = 'ssh-project:';
const SESSION_WINDOW_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;
/**
 * Session id an independent Desktop Session window may be opened for. Main
 * validates the IPC request and the window's renderer re-reads it from its URL
 * with this same check, so both sides always agree on which ids are valid.
 */
export function isSessionWindowSessionId(value) {
    return typeof value === 'string' && SESSION_WINDOW_SESSION_ID_PATTERN.test(value);
}
const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
/**
 * Remote Runtime business feature declared in the SSH app-server initialize
 * result. A transport handshake alone never implies this feature.
 */
export const RUNTIME_FEATURE_PROJECT_ICON_UPDATE = 'project.icon.update';
/**
 * Remote Runtime serves the per-Session advisor selection (DesktopService
 * `SelectAdvisorModel`, `ListModelsResp.advisor`, `SessionInfoView.advisor`).
 * Runtimes without it hide the advisor entry.
 */
export const RUNTIME_FEATURE_SESSION_ADVISOR = 'session.advisor';
/**
 * Remote Computer Use on the SSH host. Declared only when the remote app-server
 * owns a Computer Use client; permissions are granted on that host only.
 */
export const RUNTIME_FEATURE_COMPUTER_USE = 'computer.use';
/**
 * Chunked workspace file saves (DesktopService `BeginWorkspaceFileUpload` and friends). Without
 * it an SSH Runtime only accepts whole-file `SaveWorkspaceFile`, bounded by one request.
 */
export const RUNTIME_FEATURE_WORKSPACE_FILE_CHUNKED_UPLOAD = 'workspace.file.chunked-upload';
/**
 * AskUser v2 sync/async questionnaires on the SSH host. Older hosts end the Turn on `ask_user`;
 * Desktop renders whichever protocol the request carries.
 */
export const RUNTIME_FEATURE_QUESTIONNAIRE_RESPONSE_MODE = 'questionnaire.response-mode';
/** LLM Context Inspector served by the SSH host; captured context stays there. */
export const RUNTIME_FEATURE_LLM_CONTEXT_INSPECTOR = 'llm-context.inspector';
/** In-conversation plugin recommendation cards whose actions run on the SSH host. */
export const RUNTIME_FEATURE_PLUGIN_RECOMMENDATION = 'plugin.recommendation';
/** Agent-written model access extensions and their consent cards on the SSH host. */
export const RUNTIME_FEATURE_MODEL_ACCESS_AUTHORING = 'model-access.authoring';
/**
 * Memory V2 served by the SSH host (store under its dataDir, recall, capture, memory tools); the
 * per-Session `/memory` policy controls it. Older hosts do not assemble Memory V2.
 */
export const RUNTIME_FEATURE_MEMORY_V2 = 'memory.v2';
/**
 * Sub-Agent Follow model tier (`agent.md` `modelMode: follow`) on the SSH host. An older host
 * stores the tier nowhere: the save succeeds and the Agent still runs Auto. Desktop reads the
 * same value as `APP_SERVER_FEATURE_AGENT_MODEL_FOLLOW` and does not offer Follow without it.
 */
export const RUNTIME_FEATURE_AGENT_MODEL_FOLLOW = 'agent.model.follow';
/** Lists live heads and checks out remote refs as local tracking branches. */
export const RUNTIME_FEATURE_GIT_REMOTE_BRANCHES = 'workspace.git.remote-branches';
/**
 * Remote Bunny assignment executor served by the SSH host (external tasks + outbox).
 * Desktop checks this feature before dispatching Bunny assignments over the peer channel.
 */
export const RUNTIME_FEATURE_ASSIGNMENT_EXECUTOR = 'assignment.executor.v1';
/** Earlier executors count only the task session, even though their events include child asks. */
export const RUNTIME_FEATURE_ASSIGNMENT_TASK_QUESTIONS = 'assignment.executor.task-questions';
/** This executor understands a Bunny mode resolved on the dispatching Desktop. */
export const RUNTIME_FEATURE_ASSIGNMENT_PERMISSION_SNAPSHOT = 'assignment.executor.permission-snapshot';
export function isDesktopSshRemoteBuildEnv(value) {
    return value === 'dev' || value === 'test' || value === 'staging' || value === 'prod';
}
export function sshProjectRuntimeId(projectId) {
    if (!PROJECT_ID_PATTERN.test(projectId)) {
        throw new Error('invalid_ssh_project_id');
    }
    return `${SSH_PROJECT_RUNTIME_ID_PREFIX}${projectId}`;
}
export function sshProjectIdFromRuntimeId(runtimeId) {
    if (!runtimeId.startsWith(SSH_PROJECT_RUNTIME_ID_PREFIX))
        return null;
    const projectId = runtimeId.slice(SSH_PROJECT_RUNTIME_ID_PREFIX.length);
    return PROJECT_ID_PATTERN.test(projectId) ? projectId : null;
}
export function isDesktopRuntimeId(value) {
    return (value === LOCAL_DESKTOP_RUNTIME_ID ||
        (typeof value === 'string' && sshProjectIdFromRuntimeId(value) !== null));
}
//# sourceMappingURL=desktop-runtime.js.map