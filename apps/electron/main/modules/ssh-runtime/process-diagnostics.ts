import { execFile } from "node:child_process";
const MAX_CAPTURE_BYTES = 64 * 1024;
let versionQuery;
/** Local, bounded, best-effort metadata only; never delays or retries an SSH connection. */
function recordClientVersion(diagnostics) {
    versionQuery ?? (versionQuery = new Promise((resolve) => {
        execFile('ssh', ['-V'], { timeout: 1500, maxBuffer: 2048, windowsHide: true }, (_error, stdout, stderr) => {
            resolve(`${stderr}\n${stdout}`.match(/\bOpenSSH_[^\r\n]{1,160}/u)?.[0]);
        });
    }));
    void versionQuery.then((version) => diagnostics.record('ssh-client', {
        sshVersion: version,
        versionStatus: version ? 'available' : 'unavailable',
        // This is a separate PATH lookup, not proof of the failed process's absolute executable.
        versionSource: 'path-lookup',
    }));
}
/** Own the old process's output until close, even after its client has failed or reconnected. */
export function observeSshProcess(child, diagnostics, options) {
    if (!diagnostics?.id)
        return;
    diagnostics.record('ssh-process.spawned', { pid: child.pid, command: child.spawnfile ?? 'ssh' });
    if (child.pid && child.spawnfile === 'ssh')
        recordClientVersion(diagnostics);
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrAtExitBytes;
    let output;
    let capturedBytes = 0;
    let omitted = false;
    child.stdout.on('data', (chunk) => {
        stdoutBytes += Buffer.byteLength(chunk);
    });
    child.stderr.on('data', (chunk) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        stderrBytes += bytes.byteLength;
        if (!options.captureOutput() || capturedBytes + bytes.byteLength > MAX_CAPTURE_BYTES) {
            // Dropping the entire capture preserves redaction boundaries (e.g. a split private key).
            output = undefined;
            omitted = true;
        }
        if (!omitted) {
            output ?? (output = Buffer.alloc(MAX_CAPTURE_BYTES));
            bytes.copy(output, capturedBytes);
            capturedBytes += bytes.byteLength;
        }
    });
    child.once('exit', (exitCode, signal) => {
        stderrAtExitBytes = stderrBytes;
        diagnostics.record('ssh-process.exited', {
            commandStarted: options.commandStarted(),
            stdoutBytes,
            stderrBytes,
            exitCode,
            signal,
            streamsClosed: false,
        });
    });
    child.once('close', (exitCode, signal) => {
        const capture = options.captureOutput();
        diagnostics.record('ssh-process.closed', {
            commandStarted: options.commandStarted(),
            stdoutBytes,
            stderrBytes,
            exitCode,
            signal,
            stderrAtExitBytes,
            stderrAfterExitBytes: stderrAtExitBytes === undefined ? undefined : stderrBytes - stderrAtExitBytes,
            streamsClosed: true,
            stderrComplete: capture && !omitted,
            stderrOmitted: omitted || !capture,
            stderr: capture && !omitted
                ? (output?.subarray(0, capturedBytes).toString('utf8') ?? '')
                : undefined,
        });
        output = undefined;
    });
}
