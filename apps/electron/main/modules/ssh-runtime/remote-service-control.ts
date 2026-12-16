import { buildRemoteProbeCommand, quoteRemoteShellArg, isDefaultUserCliLauncherPath, resolveSshRuntimeEnvironment } from "./ssh-command.js";
import { sshExecution } from "./ssh-execution.js";
import { sshOperationStatus, SshRuntimeError, classifySshFailure } from "./errors.js";
export let SERVICE_STOP_RESULT_MARKER = '__MCODE_SERVICE_STOP_V1__=';
export let SERVICE_STOP_STATE_MARKER = '__MCODE_SERVICE_STOP_STATE_V1__=';
/**
 * `daemon stop` waits up to 60 s for SIGTERM before SIGKILL (packages/tui daemon.ts), so the
 * SSH budget must outlast it; otherwise a daemon that ignores SIGTERM reads as a timeout.
 */
export let SERVICE_STOP_TIMEOUT_MS = 75000;
export function buildRemoteServiceStopScript(mcodePath, environment) {
    return [
        buildRemoteProbeCommand(mcodePath),
        `if [ -z "$mcode_path" ]; then printf '${SERVICE_STOP_RESULT_MARKER}missing\\n'; exit 0; fi`,
        `mcode_stop_out=$(MAVIS_BUILD_ENV=${quoteRemoteShellArg(environment.buildEnv)} MAVIS_REGION=${quoteRemoteShellArg(environment.region)} "$mcode_path" app-server daemon stop </dev/null 2>/dev/null)`,
        `mcode_stop_code=$?`,
        // The command prints one JSON line; its state.status, not the exit code, says what happened.
        `printf '${SERVICE_STOP_STATE_MARKER}%s\\n' "$(printf '%s\\n' "$mcode_stop_out" | tail -n 1)"`,
        `printf '${SERVICE_STOP_RESULT_MARKER}%s\\n' "$mcode_stop_code"`,
    ].join('; ');
}
export async function stopRemoteService(connection, options = {}, run = (target, script, execution) => sshExecution.run(target.endpoint, script, execution)) {
    try {
        const output = await run(connection, buildRemoteServiceStopScript(isDefaultUserCliLauncherPath(connection.mcodePath) ? undefined : connection.mcodePath, resolveSshRuntimeEnvironment()), { timeoutMs: SERVICE_STOP_TIMEOUT_MS, ...options });
        const value = new RegExp(`${SERVICE_STOP_RESULT_MARKER}(\\S+)`, 'u').exec(output.stdout)?.[1];
        if (value === 'missing')
            return { success: false, error: 'cli_missing' };
        if (value === undefined)
            return { success: false, error: 'stop_failed' };
        const status = stopStateStatus(output.stdout);
        // `stopped` means no service is left. `failed` (SIGKILL did not work, ownership unknown)
        // means one may still run, whatever the exit code.
        if (status === 'stopped')
            return { success: true, stopped: true };
        if (status !== undefined)
            return { success: false, error: 'stop_failed' };
        // Without a readable state, only a clean exit is trusted.
        return value === '0'
            ? { success: true, stopped: true }
            : { success: false, error: 'stop_failed' };
    }
    catch (error) {
        const status = sshOperationStatus(error);
        if (status)
            return { success: false, error: status };
        const evidence = error && typeof error === 'object' ? error : {};
        const code = error instanceof SshRuntimeError
            ? error.code
            : classifySshFailure(typeof evidence.stderr === 'string' ? evidence.stderr : '', false, evidence.commandStarted === true).code;
        if (code === 'ssh_auth_failed')
            return { success: false, error: 'auth_failed' };
        if (code === 'ssh_host_unreachable')
            return { success: false, error: 'host_unreachable' };
        return { success: false, error: 'stop_failed' };
    }
}
function stopStateStatus(stdout) {
    const line = new RegExp(`${SERVICE_STOP_STATE_MARKER}(.*)`, 'u').exec(stdout)?.[1]?.trim();
    if (!line)
        return undefined;
    try {
        const parsed = JSON.parse(line);
        const state = parsed?.state;
        return typeof state?.status === 'string' ? state.status : undefined;
    }
    catch {
        return undefined;
    }
}
