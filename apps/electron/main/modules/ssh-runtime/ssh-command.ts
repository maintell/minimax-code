import { userInfo } from "node:os";
import { isSafeAbsoluteRemotePath, isValidSshConnectionEndpoint } from "./config";
import { usesSshTestInstaller, readSshTestInstaller } from "./test-cli-installer";
export let MCODE_PUBLIC_INSTALLER_URL = 'https://filecdn.minimax.chat/public/install.sh';
export let SSH_DEDICATED_SERVER_LAUNCHER_RELATIVE_PATH = '.minimax/packages/app-server-daemon/bin/mcode';
export function isDedicatedAppServerLauncherPath(value) {
    return Boolean(value &&
        isSafeAbsoluteRemotePath(value) &&
        value.endsWith('/packages/app-server-daemon/bin/mcode'));
}
export function isDefaultUserCliLauncherPath(value) {
    return Boolean(value && isSafeAbsoluteRemotePath(value) && value.endsWith('/.minimax-code/bin/mcode'));
}
function buildRemoteServerPathsPrologue() {
    return [
        `mcode_data_dir="\${MINIMAX_DATA_DIR:-\${MAVIS_DATA_DIR:-}}"`,
        'if [ -z "$mcode_data_dir" ]; then if [ -d "$HOME/.minimax" ] || [ ! -d "$HOME/.mavis" ]; then mcode_data_dir="$HOME/.minimax"; else mcode_data_dir="$HOME/.mavis"; fi; fi',
        'mcode_server_dir="$mcode_data_dir/packages/app-server-daemon"',
        'mcode_server_bin="$mcode_server_dir/bin/mcode"',
    ].join('; ');
}
/** Quote one argument for the remote POSIX shell used by OpenSSH. */
export function quoteRemoteShellArg(value) {
    return `'${value.replace(/'/gu, `'"'"'`)}'`;
}
const SSH_NONINTERACTIVE_OPTIONS = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    // Never join or create a user-owned multiplexed connection. Cleanup owns this tree only.
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ControlPersist=no',
    // The application supplies its own command/input, including the shell-request mode.
    '-o',
    'RemoteCommand=none',
    '-o',
    'StdinNull=no',
    '-o',
    'ForkAfterAuthentication=no',
];
// Link liveness belongs to OpenSSH: a black-holed link exits 255 after about
// interval * (count + 1) = 30 s (measured 29.7 s against codex-dev; 15 x 3 took 59.6 s).
// Remote busyness never trips it, so application heartbeats must not tear down the link.
const SSH_KEEPALIVE_OPTIONS = [
    '-o',
    'ServerAliveInterval=10',
    '-o',
    'ServerAliveCountMax=2',
];
/** Build fixed OpenSSH options plus one validated Main-owned endpoint. */
export function buildSshConnectionArgs(endpoint) {
    if (!isValidSshConnectionEndpoint(endpoint)) {
        throw new Error('invalid_ssh_connection_endpoint');
    }
    if (endpoint.kind === 'ssh_config') {
        return [
            ...(endpoint.hostname ? ['-o', `HostName=${endpoint.hostname}`] : []),
            ...(endpoint.port !== undefined ? ['-p', String(endpoint.port)] : []),
            ...(endpoint.identityFile ? ['-i', endpoint.identityFile, '-o', 'IdentitiesOnly=yes'] : []),
            endpoint.hostAlias,
        ];
    }
    const args = [];
    if (endpoint.credentialId) {
        // Password grants and OpenSSH must refer to the exact same destination,
        // even when the user's SSH config has a matching Host/User/HostName entry.
        args.push('-l', sshPasswordUser(endpoint), '-o', `HostName=${endpoint.hostname}`, '-o', 'CanonicalizeHostname=no');
    }
    if (endpoint.port !== undefined)
        args.push('-p', String(endpoint.port));
    if (endpoint.identityFile) {
        args.push('-i', endpoint.identityFile, '-o', 'IdentitiesOnly=yes');
    }
    args.push(endpoint.user ? `${endpoint.user}@${endpoint.hostname}` : endpoint.hostname);
    return args;
}
export function sshPasswordUser(endpoint) {
    return endpoint.user ?? userInfo().username;
}
export function buildSshExecArgs(endpoint, mode, remoteCommand, keepalive = false, confirmHostKey = false) {
    return [
        mode,
        ...(endpoint.kind === 'manual' && endpoint.credentialId
            ? [
                '-o',
                'BatchMode=no',
                '-o',
                'PreferredAuthentications=password',
                '-o',
                'PubkeyAuthentication=no',
                '-o',
                'KbdInteractiveAuthentication=no',
                '-o',
                'NumberOfPasswordPrompts=1',
                '-o',
                confirmHostKey ? 'StrictHostKeyChecking=ask' : 'StrictHostKeyChecking=yes',
                '-o',
                'FingerprintHash=sha256',
                ...SSH_NONINTERACTIVE_OPTIONS.slice(2),
            ]
            : SSH_NONINTERACTIVE_OPTIONS),
        ...(keepalive ? SSH_KEEPALIVE_OPTIONS : []),
        ...buildSshConnectionArgs(endpoint),
        remoteCommand,
    ];
}
/** Build an OpenSSH invocation without a local shell or user-controlled options. */
export function buildSshAppServerSpawnSpec(target, environment, confirmHostKey = false) {
    const discovery = target.mcodePath
        ? ''
        : [
            buildRemoteProbeCommand(),
            `printf '${SSH_BOOTSTRAP_PROBE_END}\\n'`,
            '[ -n "$mcode_path" ] || exit 127',
        ].join('; ') + '; ';
    const launcher = target.mcodePath ? quoteRemoteShellArg(target.mcodePath) : '"$mcode_path"';
    const bootstrap = [
        ...(environment
            ? [
                `MAVIS_BUILD_ENV=${quoteRemoteShellArg(environment.buildEnv)}`,
                `MAVIS_REGION=${quoteRemoteShellArg(environment.region)}`,
            ]
            : []),
        launcher,
        'app-server daemon bootstrap --auth-mode remote-oauth </dev/null',
    ].join(' ');
    const remoteCommand = [
        'umask 077',
        `startup_dir="$(mktemp -d "\${TMPDIR:-/tmp}/mcode-bootstrap.XXXXXX")" || exit 1`,
        'startup_log="$startup_dir/stderr"',
        `trap 'rm -f "$startup_log" "$startup_log.stdout"; rmdir "$startup_dir"' EXIT HUP INT TERM`,
        // Capture stderr before emitting the failure record: separate SSH streams may
        // otherwise deliver the record before the actual error. Never consume proxy stdin.
        `${bootstrap} >"$startup_log.stdout" 2>"$startup_log"`,
        'startup_exit=$?',
        'if [ "$startup_exit" -ne 0 ]; then',
        `startup_error="$(cat "$startup_log" "$startup_log.stdout" | head -c 8192 | base64 | tr -d '\r\n')"`,
        `printf '\n{"action":"bootstrap","state":{"status":"failed","exitCode":%s,"stderrBase64":"%s"}}\n' "$startup_exit" "$startup_error"`,
        'exit "$startup_exit"',
        'fi',
        'cat "$startup_log.stdout"',
        'cat "$startup_log" >&2',
        'rm -f "$startup_log" "$startup_log.stdout"',
        'rmdir "$startup_dir"',
        'trap - EXIT HUP INT TERM',
        target.mcodePath
            ? `exec ${launcher} app-server proxy`
            : `if [ -x "$mcode_server_bin" ]; then exec "$mcode_server_bin" app-server proxy; else exec ${launcher} app-server proxy; fi`,
    ]
        .join('; ')
        .replace('then;', 'then');
    return {
        command: 'ssh',
        args: buildSshExecArgs(target.endpoint, '-T', discovery + remoteCommand, true, confirmHostKey),
    };
}
/** Keep the remote managed-service lane aligned with the Desktop credential issuer. */
export function resolveSshRuntimeEnvironment(env = process.env) {
    // Match local-runtime initialization even when saved SSH hosts restore first.
    const desktopLane = {
        dev: 'test',
        development: 'test',
        test: 'test',
        staging: 'staging',
        prod: 'prod',
        production: 'prod',
    };
    const rawBuildEnv = env.MAVIS_BUILD_ENV ?? desktopLane[env.NEXT_PUBLIC_BUILD_ENV ?? 'test'];
    const buildEnv = rawBuildEnv === 'test' ||
        rawBuildEnv === 'staging' ||
        rawBuildEnv === 'prod' ||
        rawBuildEnv === 'dev'
        ? rawBuildEnv
        : 'dev';
    const rawRegion = env.MAVIS_REGION;
    const region = rawRegion === 'cn' || rawRegion === 'en'
        ? rawRegion
        : env.NEXT_PUBLIC_LOCALE === 'zh'
            ? 'cn'
            : 'en';
    return { buildEnv, region };
}
/** Build the interactive PTY used by the Desktop terminal for one SSH project. */
export function buildSshTerminalSpawnSpec(target) {
    const workspace = quoteRemoteShellArg(target.workspaceDir);
    const remoteCommand = [
        // Do not open a usable shell in HOME when a saved project was moved or removed.
        `CDPATH= cd ${workspace} || exit $?`,
        'if [ -n "$SHELL" ] && [ -x "$SHELL" ]',
        'then exec "$SHELL" -l',
        'elif command -v bash >/dev/null 2>&1',
        'then exec bash -l',
        'else exec sh -l',
        'fi',
    ].join('; ');
    return {
        command: 'ssh',
        args: buildSshExecArgs(target.endpoint, '-tt', remoteCommand, true),
    };
}
/**
 * Build the explicit user-triggered remote CLI install/repair command.
 *
 * The renderer supplies only an approved host alias. The installer source and
 * every shell token stay owned by Main, and the temporary script is removed
 * after execution.
 */
export function buildSshCliSetupSpawnSpec(endpoint, target = null, runtimeEnvironment = resolveSshRuntimeEnvironment(), diagnosticId, inputReady = ':') {
    const testInstaller = usesSshTestInstaller(runtimeEnvironment.buildEnv)
        ? readSshTestInstaller(runtimeEnvironment.buildEnv)
        : null;
    const url = target?.installer.url ?? MCODE_PUBLIC_INSTALLER_URL;
    const environment = testInstaller && diagnosticId
        ? `MCODE_SSH_DIAGNOSTIC_ID=${quoteRemoteShellArg(diagnosticId)}`
        : !testInstaller && target
            ? buildInstallerEnvironment(target)
            : '';
    const input = testInstaller ? Buffer.from(testInstaller.script, 'utf8') : undefined;
    const preparation = input
        ? [
            inputReady,
            `dd bs=1 count=${input.byteLength} of="$installer" 2>/dev/null`,
            `test "$(wc -c < "$installer" | tr -d '[:space:]')" = '${input.byteLength}'`,
        ]
        : [
            `if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 --connect-timeout 15 --max-time 120 ${quoteRemoteShellArg(url)} -o "$installer"`,
            `elif command -v wget >/dev/null 2>&1; then wget -q --timeout=120 --tries=2 -O "$installer" ${quoteRemoteShellArg(url)}`,
            'else exit 127',
            'fi',
        ];
    const customRelativePrefix = target && target.launcherRelativePath !== SSH_DEDICATED_SERVER_LAUNCHER_RELATIVE_PATH
        ? resolveRelativeInstallPrefix(target.launcherRelativePath)
        : undefined;
    const remoteCommand = [
        'set -eu',
        'umask 077',
        ...(customRelativePrefix
            ? [
                `MCODE_INSTALL_DIR="$HOME"/${quoteRemoteShellArg(customRelativePrefix)}`,
                'if [ -L "$MCODE_INSTALL_DIR" ]; then exit 82; fi',
                'mkdir -p "$MCODE_INSTALL_DIR"',
                'chmod 700 "$MCODE_INSTALL_DIR"',
                'export MCODE_INSTALL_DIR',
                'export MCODE_NO_MODIFY_PATH=1',
                'export MCODE_FORCE_MANAGED_NODE=1',
            ]
            : [
                buildRemoteServerPathsPrologue(),
                'case "$mcode_data_dir" in /*) ;; *) exit 82 ;; esac',
                'case "/$mcode_data_dir/" in */../*) exit 82 ;; esac',
                'if [ -L "$mcode_data_dir/packages" ] || [ -L "$mcode_server_dir" ]; then exit 82; fi',
                'mkdir -p "$mcode_server_dir"',
                'chmod 700 "$mcode_data_dir/packages" "$mcode_server_dir"',
                'MCODE_INSTALL_DIR="$mcode_server_dir"',
                'export MCODE_INSTALL_DIR',
                'export MCODE_NO_MODIFY_PATH=1',
                'export MCODE_FORCE_MANAGED_NODE=1',
            ]),
        ...(runtimeEnvironment.region === 'cn'
            ? [`export MCODE_DOWNLOAD_MIRROR="\${MCODE_DOWNLOAD_MIRROR:-cn}"`]
            : []),
        `installer="$(mktemp "\${TMPDIR:-/tmp}/mcode-install.XXXXXX")"`,
        `cleanup() { rm -f "$installer"; }`,
        'trap cleanup EXIT HUP INT TERM',
        ...preparation,
        ...(!testInstaller && target
            ? [
                'if command -v sha256sum >/dev/null 2>&1; then digest="$(sha256sum "$installer")"; else digest="$(shasum -a 256 "$installer")"; fi',
                `test "\${digest%% *}" = ${quoteRemoteShellArg(target.installer.sha256)}`,
            ]
            : []),
        `${environment ? `${environment} ` : ''}bash "$installer"${testInstaller ? ` --version ${quoteRemoteShellArg(testInstaller.packageTag)}` : ''} </dev/null`,
    ].join('; ');
    return {
        command: 'ssh',
        args: buildSshExecArgs(endpoint, '-T', remoteCommand, true),
        ...(input ? { input } : {}),
    };
}
function resolveRelativeInstallPrefix(launcherRelativePath) {
    if (!launcherRelativePath.endsWith('/bin/mcode')) {
        throw new Error('invalid_mcode_install_path');
    }
    const prefix = launcherRelativePath.slice(0, -'/bin/mcode'.length);
    if (!prefix ||
        !/^[.A-Za-z0-9_-]+(?:\/[.A-Za-z0-9_-]+)*$/u.test(prefix) ||
        prefix.split('/').some((part) => part === '.' || part === '..')) {
        throw new Error('invalid_mcode_install_path');
    }
    return prefix;
}
function buildInstallerEnvironment(target) {
    const values = {
        packageName: target.packageName,
        version: target.version,
        registry: target.registry,
        integrity: target.integrity,
        repair: target.installer.repairValue,
    };
    return Object.keys(values)
        .map((key) => `${target.installer.environment[key]}=${quoteRemoteShellArg(values[key])}`)
        .join(' ');
}
const SSH_ATTACHMENT_UPLOAD_MARKER = '__MCODE_SSH_UPLOAD_V1__=';
/** Build the bounded stdin upload used for one user-selected attachment. */
export function buildSshAttachmentUploadSpawnSpec(target, uploadId, fileName, sizeBytes, readyCommand) {
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
        throw new Error('invalid_upload_size');
    const relativePath = `.minimax/ssh-uploads/${uploadId}/${fileName}`;
    const quotedRelativePath = quoteRemoteShellArg(relativePath);
    const remoteCommand = [
        'set -eu',
        'umask 077',
        `upload_path="$HOME"/${quotedRelativePath}`,
        'mkdir -p "$(dirname "$upload_path")"',
        `temporary_path="$(mktemp "\${upload_path}.partial.XXXXXX")"`,
        'trap \'rm -f "$temporary_path"\' EXIT HUP INT TERM',
        'if command -v sha256sum >/dev/null 2>&1; then checksum=sha256sum; elif command -v shasum >/dev/null 2>&1; then checksum=shasum; else exit 127; fi',
        'head -c 1 </dev/null >/dev/null',
        readyCommand,
        sizeBytes === 0 ? ': > "$temporary_path"' : `head -c ${sizeBytes} > "$temporary_path"`,
        'received="$(wc -c < "$temporary_path" | tr -d \'[:space:]\')"',
        `test "$received" = '${sizeBytes}'`,
        'if [ "$checksum" = sha256sum ]; then digest="$(sha256sum "$temporary_path")"; else digest="$(shasum -a 256 "$temporary_path")"; fi',
        `digest="\${digest%% *}"`,
        'mv "$temporary_path" "$upload_path"',
        `printf '\\n${SSH_ATTACHMENT_UPLOAD_MARKER}%s\\n' "$upload_path"`,
        'printf \'size=%s\\nsha256=%s\\n\' "$received" "$digest"',
    ].join('; ');
    return {
        command: 'ssh',
        args: buildSshExecArgs(target.endpoint, '-T', remoteCommand, true),
    };
}
export function parseSshAttachmentUploadPath(output) {
    const markerIndex = output.lastIndexOf(SSH_ATTACHMENT_UPLOAD_MARKER);
    if (markerIndex < 0)
        return null;
    const value = output.slice(markerIndex + SSH_ATTACHMENT_UPLOAD_MARKER.length).split(/\r?\n/u)[0];
    return value?.trim() || null;
}
/** Exit status of the folder upload when its destination already exists on the host. */
export let SSH_FOLDER_UPLOAD_TARGET_EXISTS = 73;
/**
 * Receive one local folder as a tar stream of exactly `archiveBytes` bytes (see
 * `local-folder-archive.ts`). In one pass the bytes are extracted by the host's `tar` into a
 * private staging directory next to the destination, counted and hashed. Only when `tar`
 * succeeded, every byte arrived and `folderName` exists in the staging directory is it moved to
 * `~/.minimax/ssh-uploads/<uploadId>/<folderName>`; the move never replaces anything there
 * (`SSH_FOLDER_UPLOAD_TARGET_EXISTS`). On any failure, a cancel (SSH closes and the byte count
 * falls short) or a signal, the staging directory and its readers are removed. Output and
 * receipt are the same as for one file; `size` and `sha256` describe the archive.
 */
export function buildSshFolderUploadSpawnSpec(target, uploadId, folderName, archiveBytes, readyCommand) {
    if (!Number.isSafeInteger(archiveBytes) || archiveBytes <= 0) {
        throw new Error('invalid_upload_size');
    }
    const quotedName = quoteRemoteShellArg(folderName);
    const remoteCommand = [
        'set -eu',
        'umask 077',
        `upload_dir="$HOME"/${quoteRemoteShellArg(`.minimax/ssh-uploads/${uploadId}`)}`,
        `upload_path="$upload_dir"/${quotedName}`,
        'mkdir -p "$upload_dir"',
        `if [ -e "$upload_path" ] || [ -L "$upload_path" ]; then exit ${SSH_FOLDER_UPLOAD_TARGET_EXISTS}; fi`,
        'staging="$(mktemp -d "$upload_dir/.partial.XXXXXX")"',
        'readers=""',
        'cleanup() { for pid in $readers; do kill "$pid" 2>/dev/null || :; done; rm -rf "$staging"; }',
        'trap cleanup EXIT',
        "trap 'exit 129' HUP INT TERM PIPE",
        'if command -v sha256sum >/dev/null 2>&1; then checksum=sha256sum; elif command -v shasum >/dev/null 2>&1; then checksum=shasum; else exit 127; fi',
        'command -v tar >/dev/null 2>&1 || exit 127',
        'head -c 1 </dev/null >/dev/null',
        'mkdir "$staging/root"',
        'mkfifo "$staging/archive" "$staging/count"',
        // `-o`: owners from this Desktop are never applied, also when the host account is root.
        'tar -x -o -f - -C "$staging/root" < "$staging/archive" & tar_pid=$!',
        'wc -c < "$staging/count" > "$staging/received" & count_pid=$!',
        'readers="$tar_pid $count_pid"',
        readyCommand,
        `head -c ${archiveBytes} | tee "$staging/archive" "$staging/count" | if [ "$checksum" = sha256sum ]; then sha256sum; else shasum -a 256; fi > "$staging/digest"`,
        'tar_status=0',
        'wait "$tar_pid" || tar_status=$?',
        'wait "$count_pid" || :',
        'readers=""',
        'test "$tar_status" = 0',
        'received="$(tr -d \'[:space:]\' < "$staging/received")"',
        `test "$received" = '${archiveBytes}'`,
        'digest="$(cat "$staging/digest")"',
        `digest="\${digest%% *}"`,
        `test -d "$staging/root"/${quotedName}`,
        `if [ -e "$upload_path" ] || [ -L "$upload_path" ]; then exit ${SSH_FOLDER_UPLOAD_TARGET_EXISTS}; fi`,
        `mv "$staging/root"/${quotedName} "$upload_path"`,
        `printf '\\n${SSH_ATTACHMENT_UPLOAD_MARKER}%s\\n' "$upload_path"`,
        'printf \'size=%s\\nsha256=%s\\n\' "$received" "$digest"',
    ].join('; ');
    return {
        command: 'ssh',
        args: buildSshExecArgs(target.endpoint, '-T', remoteCommand, true),
    };
}
/** Header printed by the download script before any file byte; ends with one newline. */
export let SSH_FILE_DOWNLOAD_HEADER = '__MCODE_SSH_DOWNLOAD_V1__ ';
/** Line a host-scope script prints before the size header: the path it is about to read. */
export let SSH_FILE_DOWNLOAD_REAL_PATH_HEADER = '__MCODE_SSH_DOWNLOAD_REAL_PATH_V1__ ';
/** Exit status the download script uses for a missing or non-regular file. */
export let SSH_FILE_DOWNLOAD_NOT_FOUND = 66;
/** Exit status the download script uses for an unreadable file. */
export let SSH_FILE_DOWNLOAD_DENIED = 77;
/** Exit status the download script uses when the path no longer leads to the file it opened. */
export let SSH_FILE_DOWNLOAD_CHANGED = 75;
/**
 * Stream one regular file from the SSH host. Output is `<header><size>\n`, `size` raw bytes,
 * then `sha256=<hex>\n`. The bytes are streamed straight from the file (no copy in the host's
 * temp directory, which a large file could fill, and no silent phase that would trip the idle
 * timeout); the host hashes the same `size` bytes in a parallel read. If the file changes during
 * the transfer, the count or the digest no longer matches what this Desktop received and the
 * download fails instead of publishing a mix of two versions.
 *
 * Neither scope has a containment check: a link inside the workspace that leads out of it is
 * followed to the real file, as a host-scope path would be. The file must still be a readable
 * regular file; the request is bound to the host and account by the project it names.
 *
 * `host` scope is for a file the user was shown outside every project workspace (a tool's output
 * log, an uploaded attachment, an absolute deliverable). It prints the resolved path before any
 * byte so this Desktop can judge what the path really is. With `probeOnly` it stops after that
 * line and the size, sending no file bytes.
 *
 * The checks above judge a path, so the file is opened once, on two descriptors (one sent, one
 * hashed, each with its own offset), and the type, the size and every byte then come from those
 * descriptors, never from the path again. Both must be the file the checked path leads to: the
 * path is resolved again and must lead to the same inode (`ls -id` without `-L`, so a link
 * swapped in at the leaf does not match), and where Linux lists descriptors their kernel path
 * must equal the checked one. A path switched to a link to another file after the checks
 * therefore changes nothing that is read. Without `/proc/self/fd` or `/dev/fd` the opened file
 * cannot be tied to its path and the download is refused. As in `buildRealFileDigestScript`,
 * only the inode is compared (BSD `/dev/fd` reports the device of devfs), and without
 * `/proc/self/fd` a parent directory switched back and forth between the open and the check can
 * still pass.
 */
export function buildSshFileDownloadScript(workspaceDir, absolutePath, options = {}) {
    if (!isSafeAbsoluteRemotePath(workspaceDir) || !isSafeAbsoluteRemotePath(absolutePath)) {
        throw new Error('invalid_download_path');
    }
    const hostScope = options.scope === 'host';
    const announceRealPath = hostScope
        ? [`printf '${SSH_FILE_DOWNLOAD_REAL_PATH_HEADER}%s\\n' "$real_source"`]
        : [];
    const changed = `exit ${SSH_FILE_DOWNLOAD_CHANGED}`;
    return [
        'set -eu',
        'umask 077',
        `source_path=${quoteRemoteShellArg(absolutePath)}`,
        // Without realpath a symlinked file cannot be resolved portably, so it is refused.
        `resolve_source() { if command -v realpath >/dev/null 2>&1; then resolved="$(realpath "$source_path" 2>/dev/null)" || return ${SSH_FILE_DOWNLOAD_NOT_FOUND}; elif [ -L "$source_path" ]; then return ${SSH_FILE_DOWNLOAD_DENIED}; else resolved="$(cd -P "$(dirname "$source_path")" 2>/dev/null && pwd -P)" || return ${SSH_FILE_DOWNLOAD_NOT_FOUND}; resolved="$resolved/$(basename "$source_path")"; fi; }`,
        `resolved=''; resolve_source || exit $?; real_source="$resolved"`,
        ...(hostScope
            ? [
                // The real path travels as one line; a name with a line break cannot be announced.
                `nl="$(printf '\\nx')"; nl="\${nl%x}"`,
                `case "$real_source" in *"$nl"*) exit ${SSH_FILE_DOWNLOAD_DENIED};; esac`,
            ]
            : []),
        // Checked on the path too: opening a FIFO would block.
        `if [ ! -f "$real_source" ]; then exit ${SSH_FILE_DOWNLOAD_NOT_FOUND}; fi`,
        `if [ ! -r "$real_source" ]; then exit ${SSH_FILE_DOWNLOAD_DENIED}; fi`,
        'if command -v sha256sum >/dev/null 2>&1; then checksum=sha256sum; elif command -v shasum >/dev/null 2>&1; then checksum=shasum; else exit 127; fi',
        // From here on the file is reached only through descriptors 3 (sent) and 4 (hashed).
        `exec 3<"$real_source" || exit ${SSH_FILE_DOWNLOAD_DENIED}`,
        `exec 4<"$real_source" || exit ${SSH_FILE_DOWNLOAD_DENIED}`,
        `if [ -d /proc/self/fd ]; then fd_dir=/proc/self/fd; elif [ -e /dev/fd/3 ]; then fd_dir=/dev/fd; else exit ${SSH_FILE_DOWNLOAD_DENIED}; fi`,
        `if [ ! -f "$fd_dir/3" ]; then exit ${SSH_FILE_DOWNLOAD_NOT_FOUND}; fi`,
        'set -f',
        `resolve_source || ${changed}; if [ "$resolved" != "$real_source" ]; then ${changed}; fi`,
        // The inode of each opened file, and of what the path leads to now without following a leaf link.
        `fd_inode() { mcode_i="$(LC_ALL=C ls -Lid "$fd_dir/$1" 2>/dev/null)" || return 1; set -- $mcode_i; case "\${1:-}" in ''|*[!0-9]*) return 1;; esac; printf '%s' "$1"; }`,
        `inode3="$(fd_inode 3)" || ${changed}; inode4="$(fd_inode 4)" || ${changed}`,
        `path_inode="$(LC_ALL=C ls -id "$real_source" 2>/dev/null)" || ${changed}; set -- $path_inode`,
        `if [ "$inode3" != "\${1:-}" ] || [ "$inode4" != "$inode3" ]; then ${changed}; fi`,
        `if [ "$fd_dir" = /proc/self/fd ]; then for fd in 3 4; do fd_path="$(readlink "/proc/self/fd/$fd" 2>/dev/null)" || ${changed}; if [ "$fd_path" != "$real_source" ]; then ${changed}; fi; done; fi`,
        'set +f',
        // GNU, BSD, then BusyBox built without `stat -c`. `wc -c` is the last resort: BusyBox reads
        // the whole file to count it, which on a large file trips the idle timeout before any output.
        // Each names the descriptor, not the path. On Linux that opens a fresh description of the same
        // file; BSD and macOS share the offset, but always answer `stat -f` before `wc` would read.
        `valid_size() { case "$1" in ''|*[!0-9]*) return 1;; esac; }`,
        `size="$(stat -L -c %s "$fd_dir/3" 2>/dev/null || :)"`,
        `valid_size "$size" || size="$(stat -L -f %z "$fd_dir/3" 2>/dev/null || :)"`,
        `valid_size "$size" || size="$(LC_ALL=C LS_BLOCK_SIZE=1 BLOCK_SIZE=1 ls -Lnd "$fd_dir/3" 2>/dev/null | awk '{print $5}' || :)"`,
        `valid_size "$size" || size="$(wc -c < "$fd_dir/3" | tr -d '[:space:]')"`,
        ...(options.probeOnly
            ? [...announceRealPath, `printf '${SSH_FILE_DOWNLOAD_HEADER}%s\\n' "$size"`, 'exit 0']
            : []),
        // `head -c` (GNU, BSD, BusyBox) sends exactly the announced size even if the file grows;
        // without it a grown file shows up as extra output and fails the digest check. BSD refuses
        // `head -c 0`, both as a probe and to read an empty file.
        `if [ "$size" = 0 ]; then read_source() { :; }; hash_input() { :; }; elif [ "$(printf x | head -c 1 2>/dev/null)" = x ]; then read_source() { head -c "$size" <&3; }; hash_input() { head -c "$size" <&4; }; else read_source() { cat <&3; }; hash_input() { cat <&4; }; fi`,
        `hash_source() { if [ "$checksum" = sha256sum ]; then hash_input | sha256sum; else hash_input | shasum -a 256; fi; }`,
        // Only the 64-byte digest touches the temp directory.
        `digest_file="$(mktemp "\${TMPDIR:-/tmp}/mcode-download.XXXXXX")"`,
        `hash_pid=''`,
        `trap 'if [ -n "$hash_pid" ]; then kill "$hash_pid" 2>/dev/null || :; fi; rm -f "$digest_file"' EXIT HUP INT TERM`,
        'hash_source > "$digest_file" & hash_pid=$!',
        ...announceRealPath,
        `printf '${SSH_FILE_DOWNLOAD_HEADER}%s\\n' "$size"`,
        'read_source',
        'wait "$hash_pid"',
        `hash_pid=''`,
        'digest="$(cat "$digest_file")"',
        `printf 'sha256=%s\\n' "\${digest%% *}"`,
    ].join('; ');
}
export let SSH_BOOTSTRAP_PROBE_END = '__MCODE_SSH_BOOTSTRAP_V1__';
export function buildRemoteProbeCommand(configuredMcodePath, requiredRelativePath, requiredPath, inspectVersion = false, requireDedicatedServer = false) {
    if (requiredPath && !isSafeAbsoluteRemotePath(requiredPath))
        throw new Error('invalid_mcode_install_path');
    const trustedConfiguredPath = configuredMcodePath && isSafeAbsoluteRemotePath(configuredMcodePath) ? configuredMcodePath : '';
    const quotedConfiguredPath = trustedConfiguredPath
        ? quoteRemoteShellArg(trustedConfiguredPath)
        : '';
    if (requiredRelativePath &&
        (!/^[.A-Za-z0-9_-]+(?:\/[.A-Za-z0-9_-]+)+$/u.test(requiredRelativePath) ||
            requiredRelativePath.split('/').some((part) => part === '.' || part === '..'))) {
        throw new Error('invalid_mcode_install_path');
    }
    const defaultCandidates = '"$mcode_server_bin" "$HOME/.minimax-code/bin/mcode" "$(command -v mcode 2>/dev/null || true)" "$HOME/.local/bin/mcode" "$HOME/.mcode/bin/mcode" "$HOME/.minimax/bin/mcode" /usr/local/bin/mcode';
    const candidates = requiredPath
        ? quoteRemoteShellArg(requiredPath)
        : requiredRelativePath
            ? `"$HOME"/${quoteRemoteShellArg(requiredRelativePath)}`
            : requireDedicatedServer
                ? '"$mcode_server_bin"'
                : `${quotedConfiguredPath || "''"} ${defaultCandidates}`;
    return [
        buildRemoteServerPathsPrologue(),
        `printf '__MCODE_SSH_PROBE_V1__\\n'`,
        `printf 'hostname=%s\\n' "$(hostname 2>/dev/null || true)"`,
        `printf 'remote_user=%s\\n' "$(id -un 2>/dev/null || true)"`,
        `printf 'home_dir=%s\\n' "$HOME"`,
        `mcode_path=''`,
        `for candidate in ${candidates}; do if [ -n "$candidate" ] && [ -x "$candidate" ]; then mcode_path="$candidate"; break; fi; done`,
        `printf 'mcode_path=%s\\n' "$mcode_path"`,
        `mcode_server_channel=''; if [ -f "$mcode_server_dir/install.json" ]; then if grep -Eq '"distTag"[[:space:]]*:[[:space:]]*"preview"' "$mcode_server_dir/install.json" 2>/dev/null; then mcode_server_channel='preview'; elif grep -Eq '"distTag"[[:space:]]*:[[:space:]]*"test"' "$mcode_server_dir/install.json" 2>/dev/null; then mcode_server_channel='test'; elif grep -Eq '"distTag"[[:space:]]*:[[:space:]]*"latest"' "$mcode_server_dir/install.json" 2>/dev/null || grep -Eq '"packageName"[[:space:]]*:[[:space:]]*"@minimax-ai/code"' "$mcode_server_dir/install.json" 2>/dev/null; then mcode_server_channel='official'; fi; fi; printf 'mcode_server_channel=%s\\n' "$mcode_server_channel"`,
        ...(inspectVersion
            ? [
                `if [ -n "$mcode_path" ]; then mcode_version="$("$mcode_path" --version </dev/null)"; printf 'mcode_version=%s\\n' "$mcode_version"; fi`,
            ]
            : []),
    ].join('; ');
}
