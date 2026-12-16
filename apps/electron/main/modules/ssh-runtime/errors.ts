import { sanitizeSshDiagnosticText } from "./diagnostics.js";
/**
 * Compile-time check inside the typecheck:ci program (test files are excluded from it): a code
 * added above without a row in SSH_FAILURE_CATALOG fails here with the missing code in the error.
 */
const everyRuntimeCodeIsCatalogued = true;
void everyRuntimeCodeIsCatalogued;
export class SshRuntimeError extends Error {
    constructor(code, message, details) {
        super(message);
        this.code = code;
        this.details = details;
        this.name = 'SshRuntimeError';
    }
}

/**
 * One request is over the app-server message limit. The remote side would close the whole
 * connection on it, so it is refused before sending and the connection stays up.
 */
export class SshRequestTooLargeError extends Error {
    constructor(sizeBytes, maxBytes) {
        super(`The SSH request is ${String(sizeBytes)} bytes; the limit is ${String(maxBytes)} bytes.`);
        this.sizeBytes = sizeBytes;
        this.maxBytes = maxBytes;
        this.name = 'SshRequestTooLargeError';
    }
}

const retainedDaemonTimeouts = new WeakSet();
/**
 * The remote service is alive but missed the remote CLI's own readiness window (10s on current
 * releases), which is shorter than Desktop's start stall budget. Another bootstrap may still
 * find it ready, so the caller can retry within its budget instead of counting a failure.
 */
export function isRetainedDaemonStartTimeout(error) {
    return error instanceof SshRuntimeError && retainedDaemonTimeouts.has(error);
}
export function classifySshFailure(stderr, ready, commandStarted = false) {
    // A ready runtime's accumulated stderr can contain unrelated business failures.
    // Reconnecting will classify any current SSH authentication or policy failure.
    if (ready) {
        return new SshRuntimeError('runtime_connection_lost', 'The SSH Runtime connection was lost.');
    }
    if (!commandStarted &&
        /permission denied|authentication failed|too many authentication failures|no supported authentication methods|no more authentication methods/i.test(stderr)) {
        return new SshRuntimeError('ssh_auth_failed', 'SSH authentication failed.');
    }
    if (/host key verification failed|remote host identification has changed/i.test(stderr)) {
        return new SshRuntimeError('ssh_host_key_untrusted', 'SSH host-key verification failed.');
    }
    // Explicit terminal diagnostics take precedence over a following connection close.
    if (/no matching (?:key exchange method|host key type|cipher|mac|signature algorithm)|no mutual signature (?:algorithm|supported)|unsupported (?:key exchange|host key|public key|signature) algorithm|bad (?:ssh2? )?(?:kexalgorithms|hostkeyalgorithms|pubkeyacceptedalgorithms|ciphers?|macs?)/i.test(stderr)) {
        return new SshRuntimeError('ssh_algorithm_unsupported', 'SSH algorithm negotiation failed.');
    }
    if (commandStarted &&
        /(?:unknown|unrecognized|invalid) (?:command|subcommand|option|argument).*?(?:app-server|daemon|bootstrap|proxy|auth-mode)|(?:app-server|daemon|bootstrap|proxy).*?(?:not supported|unknown command)/i.test(stderr)) {
        return new SshRuntimeError('remote_mcode_incompatible', 'The installed MCode lacks the required service commands.');
    }
    if (commandStarted &&
        /App-server daemon (?:is already running for|state is missing its)|App-server is running from another installation/i.test(stderr)) {
        return new SshRuntimeError('remote_mcode_profile_mismatch', 'The existing remote service belongs to a different environment or installation.');
    }
    // Versioned-prefix launchers print this fixed line and exit 127 before Node starts, so it
    // is present even when no command output was read. An addon built for another Node ABI is
    // the same failure one step later: the recorded runtime cannot run this package.
    if (/^MCode: Node runtime is missing: /mu.test(stderr) ||
        /NODE_MODULE_VERSION \d+|was compiled against a different Node\.js version/u.test(stderr)) {
        return new SshRuntimeError('remote_mcode_runtime_unusable', 'The remote MCode Node runtime is missing or incompatible.');
    }
    // The daemon is alive but never answered: a stuck service, not a broken install. It counts
    // toward the start timeouts that stop retrying, and its fix is a restart, not an update.
    // Only a daemon that is still alive counts; one that crashed during start reports the same
    // readiness line followed by its own stderr, and keeps its dependency or permission cause.
    if (commandStarted &&
        /App-server did not become ready|App-server readiness could not be verified/i.test(stderr) &&
        /Retained pid \d+|still alive after cleanup/i.test(stderr) &&
        !/MODULE_NOT_FOUND|cannot find module|GLIBC_|permission denied|EACCES|read-only file system/i.test(stderr)) {
        const error = new SshRuntimeError('app_server_initialize_timeout', 'The remote MCode app-server did not become ready.');
        retainedDaemonTimeouts.add(error);
        return error;
    }
    // Another SSH client or updater currently holds the daemon/package lifecycle lock, or a
    // drained daemon has not finished exiting yet. Treat as a bounded start timeout so recovery
    // retries automatically instead of jumping straight to a permanent failure.
    if (commandStarted &&
        /Another app-server (?:daemon lifecycle operation|package installation) is in progress|The idle remote MCode service has not exited yet/i.test(stderr)) {
        return new SshRuntimeError('app_server_initialize_timeout', 'The remote MCode service is busy with another lifecycle operation.');
    }
    if (/administratively prohibited|not allowed (?:to connect|because)|access denied|connection denied|banned|policy (?:violation|denied|rejected)/i.test(stderr)) {
        return new SshRuntimeError('ssh_connection_rejected', 'The SSH server rejected the connection.');
    }
    if (/could not resolve hostname|connection timed out|operation timed out|no route to host|network is unreachable|connection refused|too many connections|exceeded maxstartups|connection (?:closed|reset|aborted)|broken pipe|kex_exchange_identification: (?:read|write):|ssh_exchange_identification: (?:read|write):/i.test(stderr)) {
        return new SshRuntimeError('ssh_host_unreachable', 'The SSH host is unreachable.');
    }
    if (/mcode(?:\S*)?: (?:command )?not found|(?:bash|sh): .*mcode.*no such file or directory/i.test(stderr)) {
        return new SshRuntimeError('remote_mcode_not_found', 'MCode is not installed at the configured remote path.');
    }
    return new SshRuntimeError('remote_mcode_start_failed', 'The remote MCode app-server failed to start.');
}
export function sshFailureDetails(code, evidence) {
    const text = evidence.stderr ?? '';
    const reason = code === 'remote_mcode_incompatible' ||
        code === 'app_server_protocol_mismatch' ||
        code === 'remote_protocol_newer'
        ? 'incompatible'
        : code === 'remote_mcode_profile_mismatch'
            ? 'profile_mismatch'
            : code === 'remote_mcode_runtime_unusable'
                ? 'dependency'
                : /timeout/.test(code)
                    ? 'timeout'
                    : evidence.sshVerified && /permission denied|EACCES|read-only file system/i.test(text)
                        ? 'permission'
                        : evidence.sshVerified &&
                            /MODULE_NOT_FOUND|cannot find module|GLIBC_|node.*(?:not found|missing)|better-sqlite3|shared librar/i.test(text)
                            ? 'dependency'
                            : 'unknown';
    return {
        sshVerified: evidence.sshVerified,
        stage: evidence.stage,
        reason,
        occurredAtMs: Date.now(),
        mcodePath: evidence.mcodePath,
        version: evidence.version,
        exitCode: evidence.exitCode,
        summary: text ? sanitizeSshDiagnosticText(text).slice(-4096) : undefined,
    };
}
/** Shared product statuses for bounded operations, distinct from network reachability. */
export function sshOperationStatus(error) {
    if (error instanceof Error && error.name === 'AbortError')
        return 'cancelled';
    if (error instanceof Error &&
        'code' in error &&
        (error.code === 'credential_unavailable' || error.code === 'credential_storage_unavailable'))
        return error.code;
    if (!(error instanceof SshRuntimeError))
        return undefined;
    if (error.code === 'ssh_command_timeout')
        return 'command_timeout';
    if (error.code === 'ssh_channel_invalid')
        return 'channel_invalid';
    if (error.code === 'ssh_cancelled')
        return 'cancelled';
    return undefined;
}
