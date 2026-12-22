import { ConnectorFileSystemHandler } from './fs-handler.js';
import { ConnectorProcessHandler } from './process-handler.js';
import { ConnectorTransferHandler } from './transfer-handler.js';
import { ConnectorRpcError, DEFAULT_CONNECTOR_CAPABILITIES, SC_ERROR_CODES, } from './types.js';
export class ConnectorCommandDispatcher {
    fs;
    process;
    transfer;
    capabilities;
    constructor(options) {
        this.fs = new ConnectorFileSystemHandler(options.getWorkspaceRoot, {
            ...(options.trashDir ? { trashDir: options.trashDir } : {}),
            ...(options.computeDataDir ? { computeDataDir: options.computeDataDir } : {}),
            ...(options.resolveHostShell ? { resolveHostShell: options.resolveHostShell } : {}),
        });
        this.process = new ConnectorProcessHandler(options.getWorkspaceRoot, {
            ...(options.killEscalationMs !== undefined
                ? { killEscalationMs: options.killEscalationMs }
                : {}),
            ...(options.extraPathDirs ? { extraPathDirs: options.extraPathDirs } : {}),
            ...(options.macosSandboxProfile ? { macosSandboxProfile: options.macosSandboxProfile } : {}),
            ...(options.computeDataDir ? { computeDataDir: options.computeDataDir } : {}),
            ...(options.loginShellEnv !== undefined ? { loginShellEnv: options.loginShellEnv } : {}),
            ...(options.onJobSettled ? { onJobSettled: options.onJobSettled } : {}),
        });
        this.transfer = new ConnectorTransferHandler(options.getWorkspaceRoot, options.fetchImpl, {
            ...(options.computeDataDir ? { computeDataDir: options.computeDataDir } : {}),
        });
        this.capabilities = { ...DEFAULT_CONNECTOR_CAPABILITIES, ...(options.capabilities ?? {}) };
    }
    async dispatch(item, signal) {
        if (signal?.aborted) {
            return {
                request_id: item.request_id,
                ok: false,
                error_code: SC_ERROR_CODES.INTERNAL_ERROR,
                error_message: 'connector execution cancelled',
            };
        }
        if (item.deadline_ms > 0 && Date.now() > item.deadline_ms) {
            return {
                request_id: item.request_id,
                ok: false,
                error_code: SC_ERROR_CODES.INTERNAL_ERROR,
                error_message: 'command expired before execution',
            };
        }
        let payload = {};
        try {
            payload = item.payload_json ? JSON.parse(item.payload_json) : {};
        }
        catch (err) {
            return {
                request_id: item.request_id,
                ok: false,
                error_code: SC_ERROR_CODES.PRECONDITION_FAILED,
                error_message: `invalid command payload JSON: ${err.message}`,
            };
        }
        try {
            const result = await this.invokeMethod(item.method, payload, signal);
            return {
                request_id: item.request_id,
                ok: true,
                payload_json: JSON.stringify(result),
            };
        }
        catch (err) {
            if (err instanceof ConnectorRpcError) {
                return {
                    request_id: item.request_id,
                    ok: false,
                    error_code: err.code,
                    error_message: err.message,
                };
            }
            return {
                request_id: item.request_id,
                ok: false,
                error_code: SC_ERROR_CODES.INTERNAL_ERROR,
                error_message: err?.message || 'unexpected connector execution error',
            };
        }
    }
    getActiveJobCount() {
        return this.process.getActiveJobCount();
    }
    stopAllJobs(reason) {
        this.process.stopAllRunningJobs(reason);
    }
    async invokeMethod(method, payload, signal) {
        switch (method) {
            case 'StatFile':
                return this.fs.statFile(payload);
            case 'ReadFile':
                return this.fs.readFile(payload);
            case 'WriteFile':
                return this.fs.writeFile(payload);
            case 'ListDir':
                return this.fs.listDir(payload);
            case 'MakeDir':
                return this.fs.makeDir(payload);
            case 'RenamePath':
                return this.fs.renamePath(payload);
            case 'RemovePath':
                return this.fs.removePath(payload);
            case 'RealPath':
                return this.fs.realPath(payload);
            case 'DigestFiles':
                return this.fs.digestFiles(payload);
            case 'ExecShell':
                return this.process.execShell(payload, signal);
            case 'StartShellJob':
                return this.process.startShellJob(payload, signal);
            case 'GetShellJob':
                return this.process.getShellJob(payload);
            case 'StopShellJob':
                return this.process.stopShellJob(payload);
            case 'ReadShellJobOutput':
                return this.process.readShellJobOutput(payload);
            case 'DownloadFiles':
                return this.transfer.downloadFiles(payload, signal);
            case 'UploadFiles':
                return this.transfer.uploadFiles(payload, signal);
            case 'GetSandboxCapabilities':
                return { capabilities: this.capabilities };
            case 'OpenSandboxBrowserSession':
                throw new ConnectorRpcError(SC_ERROR_CODES.UNSUPPORTED_SANDBOX_CAPABILITY, 'browser_vnc capability is not supported on local compute connector');
            default:
                throw new ConnectorRpcError(SC_ERROR_CODES.PRECONDITION_FAILED, `unsupported connector method: ${method}`);
        }
    }
}
//# sourceMappingURL=dispatcher.js.map