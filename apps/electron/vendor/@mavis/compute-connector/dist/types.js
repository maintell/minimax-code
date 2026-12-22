export const SC_ERROR_CODES = {
    OK: 0,
    FILE_NOT_FOUND: 100101,
    PRECONDITION_FAILED: 100102,
    PATH_REJECTED: 100103,
    SANDBOX_NOT_RUNNING: 100104,
    CALLER_FORBIDDEN: 100105,
    NOT_FILE_OR_DIR: 100106,
    ALREADY_EXISTS: 100107,
    CONNECTOR_OFFLINE: 100108,
    UNSUPPORTED_SANDBOX_CAPABILITY: 100110,
    INTERNAL_ERROR: 1,
};
export class ConnectorRpcError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'ConnectorRpcError';
    }
}
export const DEFAULT_CONNECTOR_CAPABILITIES = {
    core_fs: true,
    core_shell: true,
    core_transfer: true,
    browser_vnc: false,
    browser_cdp: false,
    gui_computer_use: false,
    streaming_exec: false,
};
export const SHELL_JOB_STATUS = {
    Running: 1,
    Succeeded: 2,
    Failed: 3,
    Canceled: 4,
    Lost: 5,
};
//# sourceMappingURL=types.js.map