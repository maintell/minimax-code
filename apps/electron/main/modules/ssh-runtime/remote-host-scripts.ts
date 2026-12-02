/**
 * POSIX `sh` scripts that the SSH data channel runs on a development host, plus the parsers for
 * their output.
 *
 * Hosts differ in which tools exist and how they behave (GNU coreutils, BSD/macOS, BusyBox), so
 * every operation has an ordered list of implementations and the host profile selects one. Each
 * script is a single line (the resident channel frames one request per line), uses only POSIX
 * `sh` syntax and never reads stdin. Only `buildRealPathScript` and `buildRealFileDigestScript`
 * print a path back: the resolved real path, which Main needs to decide whether a file may be
 * written to this Desktop.
 */
import { isSafeAbsoluteRemotePath } from "./config";
import { quoteRemoteShellArg } from "./ssh-command";
const PROBED_TOOLS = [
    'stat',
    'sha256sum',
    'shasum',
    'openssl',
    'realpath',
    'readlink',
    'head',
    'tail',
    'dd',
    'find',
    'od',
    'base64',
    'inotifywait',
    'zstd',
    'gzip',
];
/** One round trip that reports the host's tools and the dialect of each one that differs. */
export function buildProbeScript() {
    return [
        `printf 'os=%s\\n' "$(uname -s 2>/dev/null)"`,
        `printf 'arch=%s\\n' "$(uname -m 2>/dev/null)"`,
        `for t in ${PROBED_TOOLS.join(' ')}; do if command -v "$t" >/dev/null 2>&1; then printf 'has=%s\\n' "$t"; fi; done`,
        `if stat -c %s / >/dev/null 2>&1; then echo stat=gnu; elif stat -f %z / >/dev/null 2>&1; then echo stat=bsd; else echo stat=ls; fi`,
        `if command -v realpath >/dev/null 2>&1 && realpath / >/dev/null 2>&1; then echo resolve=realpath; elif readlink -f / >/dev/null 2>&1; then echo resolve=readlink-f; else echo resolve=cd-p; fi`,
        `if [ "$(printf abc | tail -c +2 2>/dev/null | head -c 1 2>/dev/null)" = b ]; then echo range=tail-head; else echo range=dd; fi`,
        `if find / -maxdepth 0 -printf '' >/dev/null 2>&1; then echo findprintf=1; fi`,
    ].join('; ');
}
export function parseProbeOutput(text) {
    const tools = new Set();
    const values = new Map();
    for (const line of text.split('\n')) {
        const eq = line.indexOf('=');
        if (eq <= 0)
            continue;
        const key = line.slice(0, eq);
        const value = line.slice(eq + 1).trim();
        if (key === 'has')
            tools.add(value);
        else
            values.set(key, value);
    }
    const pick = (key, allowed, fallback) => {
        const value = values.get(key);
        return allowed.includes(value) ? value : fallback;
    };
    const hash = tools.has('sha256sum')
        ? 'sha256sum'
        : tools.has('shasum')
            ? 'shasum'
            : tools.has('openssl')
                ? 'openssl'
                : 'none';
    return {
        os: values.get('os') || 'unknown',
        arch: values.get('arch') || 'unknown',
        tools,
        stat: pick('stat', ['gnu', 'bsd', 'ls'], 'ls'),
        resolve: pick('resolve', ['realpath', 'readlink-f', 'cd-p'], 'cd-p'),
        range: pick('range', ['tail-head', 'dd'], 'dd'),
        hash,
        findPrintf: values.get('findprintf') === '1',
    };
}
/** Human-readable choice per operation, for diagnostics and transfer logs. */
export function describeProfileTiers(profile) {
    return {
        stat: profile.stat,
        resolve: profile.resolve,
        range: profile.range,
        hash: profile.hash,
        batchStat: profile.findPrintf ? 'find-printf-available' : 'shell-loop',
    };
}
export let REMOTE_EXIT_NOT_FOUND = 3;
export let REMOTE_EXIT_DENIED = 4;
export let REMOTE_EXIT_NOT_FILE = 5;
export let REMOTE_EXIT_WORKSPACE_MISSING = 6;
/** The file behind a path changed while the script looked at it. */
export let REMOTE_EXIT_CHANGED = 7;
/** The path is a symbolic link that leads nowhere: a loop, or a target that does not exist. */
export let REMOTE_EXIT_BROKEN_LINK = 8;
/**
 * Defines `mcode_resolve VAR PATH`: the symlink-resolved path, or exit status 1 when it does not
 * exist, or 2 when it cannot be resolved safely on this host.
 */
function resolveFunction(dialect) {
    switch (dialect) {
        case 'realpath':
            // GNU realpath accepts a missing leaf and BusyBox returns a dangling link unresolved, so
            // existence (which follows links) is checked explicitly for every dialect.
            return `mcode_resolve() { mcode_r="$(realpath "$1" 2>/dev/null)" || return 1; [ -e "$mcode_r" ] || return 1; }`;
        case 'readlink-f':
            return `mcode_resolve() { mcode_r="$(readlink -f "$1" 2>/dev/null)" || return 1; [ -e "$mcode_r" ] || return 1; }`;
        case 'cd-p':
            // Without a resolver a symlinked leaf cannot be followed portably, so it is refused.
            return `mcode_resolve() { [ -L "$1" ] && return 2; mcode_p="$(cd -P "$(dirname "$1")" 2>/dev/null && pwd -P)" || return 1; mcode_r="$mcode_p/$(basename "$1")"; [ -e "$mcode_r" ] || return 1; }`;
    }
}
/**
 * Prefix for an `ls -l` / `ls -n` whose length column is read. GNU `ls` scales that column by an
 * exported LS_BLOCK_SIZE or BLOCK_SIZE (`1K` gives 4 for 4096 bytes, `human-readable` gives
 * `4.0K`) and groups digits by locale; these assignments keep it in plain bytes. BSD and BusyBox
 * `ls` ignore them.
 */
const LS_BYTES = 'LC_ALL=C LS_BLOCK_SIZE=1 BLOCK_SIZE=1';
/** Defines `mcode_stat PATH`, printing `size mtime kind` where kind is f, d or o. */
function statFunction(dialect) {
    const kind = `if [ -d "$1" ]; then mcode_k=d; elif [ -f "$1" ]; then mcode_k=f; else mcode_k=o; fi`;
    switch (dialect) {
        case 'gnu':
            return `mcode_stat() { ${kind}; mcode_s="$(stat -c '%s %Y' "$1" 2>/dev/null)" || return 1; printf '%s %s\\n' "$mcode_s" "$mcode_k"; }`;
        case 'bsd':
            return `mcode_stat() { ${kind}; mcode_s="$(stat -f '%z %m' "$1" 2>/dev/null)" || return 1; printf '%s %s\\n' "$mcode_s" "$mcode_k"; }`;
        case 'ls':
            // `ls -ln` field 5 is the size; its date column is not portable, so mtime is unknown (-).
            return `mcode_stat() { ${kind}; mcode_l="$(${LS_BYTES} ls -lnd "$1" 2>/dev/null)" || return 1; set -- $mcode_l; [ -n "$5" ] || return 1; printf '%s - %s\\n' "$5" "$mcode_k"; }`;
    }
}
/**
 * Resolve the workspace once; every path must stay inside it after symlink resolution.
 * `mcode_rp` is the prefix of every path below the workspace: `/` for the root workspace (not
 * `//`), `<workspace>/` otherwise.
 */
function workspacePrologue(workspaceDir) {
    return [
        `mcode_ws=${quoteRemoteShellArg(workspaceDir)}`,
        `mcode_rw="$(cd -P "$mcode_ws" 2>/dev/null && pwd -P)" || exit ${REMOTE_EXIT_WORKSPACE_MISSING}`,
        `case "$mcode_rw" in /) mcode_rp=/;; *) mcode_rp="$mcode_rw/";; esac`,
    ].join('; ');
}
const insideWorkspace = `case "$mcode_r" in "$mcode_rw"|"$mcode_rp"*) ;; *) mcode_d=1;; esac`;
function assertPaths(workspaceDir, paths) {
    if (!isSafeAbsoluteRemotePath(workspaceDir))
        throw new Error('invalid_remote_path');
    for (const path of paths) {
        if (!isSafeAbsoluteRemotePath(path))
            throw new Error('invalid_remote_path');
    }
}
export let MAX_STAT_PATHS = 500;
/**
 * One round trip for many paths. Each output line is `index status [size mtime kind]`, where
 * status is ok, missing, denied or error; the paths themselves are never echoed back.
 */
export function buildStatManyScript(profile, workspaceDir, paths) {
    if (paths.length === 0 || paths.length > MAX_STAT_PATHS)
        throw new Error('invalid_stat_batch');
    assertPaths(workspaceDir, paths);
    return [
        workspacePrologue(workspaceDir),
        resolveFunction(profile.resolve),
        statFunction(profile.stat),
        `set -- ${paths.map(quoteRemoteShellArg).join(' ')}`,
        `mcode_i=0`,
        `for mcode_a in "$@"; do mcode_d=0; if mcode_resolve "$mcode_a"; then ${insideWorkspace}; if [ "$mcode_d" = 1 ]; then echo "$mcode_i denied"; elif mcode_o="$(mcode_stat "$mcode_r")"; then echo "$mcode_i ok $mcode_o"; else echo "$mcode_i error"; fi; elif [ $? = 2 ]; then echo "$mcode_i denied"; else echo "$mcode_i missing"; fi; mcode_i=$((mcode_i+1)); done`,
    ].join('; ');
}
export function parseStatManyOutput(text, count) {
    const entries = Array.from({ length: count }, () => ({ status: 'error' }));
    for (const line of text.split('\n')) {
        const parts = line.trim().split(/\s+/u);
        const index = Number(parts[0]);
        if (!Number.isInteger(index) || index < 0 || index >= count)
            continue;
        const status = parts[1];
        if (status === 'ok' && parts.length >= 5) {
            const size = Number(parts[2]);
            const mtime = parts[3] === '-' ? null : Number(parts[3]);
            if (!Number.isSafeInteger(size) || size < 0)
                continue;
            if (mtime !== null && !Number.isFinite(mtime))
                continue;
            entries[index] = {
                status: 'ok',
                size,
                mtimeMs: mtime === null ? null : mtime * 1000,
                kind: parts[4] === 'f' ? 'file' : parts[4] === 'd' ? 'directory' : 'other',
            };
        }
        else if (status === 'missing' || status === 'denied' || status === 'error') {
            entries[index] = { status };
        }
    }
    return entries;
}
export let RANGE_HEADER_PREFIX = 'mcode-range size=';
const DD_BLOCK = 4096;
/**
 * Output is `mcode-range size=<file size> skip=<bytes to drop>\n` followed by the bytes. `skip`
 * is non-zero only for the `dd` dialect, which reads whole blocks.
 */
export function buildReadRangeScript(profile, workspaceDir, path, offset, length) {
    assertPaths(workspaceDir, [path]);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0)
        throw new Error('invalid_range');
    const read = profile.range === 'tail-head'
        ? `printf '${RANGE_HEADER_PREFIX}%s skip=0\\n' "$mcode_size"; tail -c +${offset + 1} "$mcode_r" | head -c ${length}`
        : `printf '${RANGE_HEADER_PREFIX}%s skip=${offset % DD_BLOCK}\\n' "$mcode_size"; dd if="$mcode_r" bs=${DD_BLOCK} skip=${Math.floor(offset / DD_BLOCK)} count=${Math.ceil(((offset % DD_BLOCK) + length) / DD_BLOCK)} 2>/dev/null`;
    return [
        workspacePrologue(workspaceDir),
        resolveFunction(profile.resolve),
        statFunction(profile.stat),
        `mcode_d=0`,
        `mcode_resolve ${quoteRemoteShellArg(path)}; mcode_e=$?; if [ $mcode_e = 2 ]; then exit ${REMOTE_EXIT_DENIED}; elif [ $mcode_e != 0 ]; then exit ${REMOTE_EXIT_NOT_FOUND}; fi`,
        insideWorkspace,
        `if [ "$mcode_d" = 1 ]; then exit ${REMOTE_EXIT_DENIED}; fi`,
        `if [ ! -f "$mcode_r" ]; then exit ${REMOTE_EXIT_NOT_FILE}; fi`,
        `if [ ! -r "$mcode_r" ]; then exit ${REMOTE_EXIT_DENIED}; fi`,
        `mcode_o="$(mcode_stat "$mcode_r")" || exit ${REMOTE_EXIT_NOT_FOUND}; mcode_size="\${mcode_o%% *}"`,
        read,
    ].join('; ');
}
/** More leaf links than any kernel follows (Linux 40, BSD and macOS 32) can only be a loop. */
const MAX_LINK_HOPS = 40;
/**
 * Defines `mcode_broken PATH`: status 0 only when the link at PATH is known to lead nowhere, i.e.
 * it is a loop of leaf links, or the first missing component of its target sits in a directory
 * this account can search, so its absence is a fact and not a permission error. A target behind
 * a directory the account cannot search, or anything else it cannot tell apart, is status 1 and
 * stays a transient failure. Needs `readlink` (without `-f`); without it nothing is called broken.
 */
function brokenLinkFunction(profile) {
    if (profile.resolve === 'cd-p' || !profile.tools.has('readlink'))
        return `mcode_broken() { return 1; }`;
    return [
        `mcode_broken() { mcode_c="$1"; mcode_n=0`,
        `while :; do while [ -L "$mcode_c" ]; do mcode_n=$((mcode_n+1)); if [ $mcode_n -gt ${MAX_LINK_HOPS} ]; then return 0; fi; mcode_t="$(readlink "$mcode_c" 2>/dev/null)" || return 1; case "$mcode_t" in /*) mcode_c="$mcode_t" ;; *) mcode_c="$(dirname "$mcode_c")/$mcode_t" ;; esac; done`,
        `mcode_a="$mcode_c"; while :; do mcode_k="$mcode_a"; mcode_a="$(dirname "$mcode_a")"; if (cd -P "$mcode_a" 2>/dev/null); then break; fi; if [ "$mcode_a" = "$mcode_k" ]; then return 1; fi; done`,
        // A link in a parent directory is followed with the same hop budget, so a loop there ends.
        `if [ -e "$mcode_k" ]; then return 1; fi; if [ -L "$mcode_k" ]; then mcode_c="$mcode_k"; continue; fi; return 0; done; }`,
    ].join('; ');
}
export let REAL_PATH_HEADER_PREFIX = 'mcode-real ';
/**
 * The symlink-resolved path of one regular file inside the workspace. Output is
 * `mcode-real link=<0|1> resolved=<0|1>\n` followed by the raw real path (no trailing newline,
 * so any byte a link target can contain survives). `resolved=0` means the leaf is a symbolic
 * link that this host's tools cannot follow (the `cd-p` tier); the path is then not printed.
 */
export function buildRealPathScript(profile, workspaceDir, path) {
    assertPaths(workspaceDir, [path]);
    const quoted = quoteRemoteShellArg(path);
    return [
        workspacePrologue(workspaceDir),
        resolveFunction(profile.resolve),
        `mcode_d=0; mcode_l=0; if [ -L ${quoted} ]; then mcode_l=1; fi`,
        brokenLinkFunction(profile),
        `mcode_resolve ${quoted}; mcode_e=$?; if [ $mcode_e = 2 ]; then printf '${REAL_PATH_HEADER_PREFIX}link=1 resolved=0\\n'; exit 0; elif [ $mcode_e != 0 ]; then if [ "$mcode_l" = 1 ] && mcode_broken ${quoted}; then exit ${REMOTE_EXIT_BROKEN_LINK}; fi; exit ${REMOTE_EXIT_NOT_FOUND}; fi`,
        insideWorkspace,
        `if [ "$mcode_d" = 1 ]; then exit ${REMOTE_EXIT_DENIED}; fi`,
        `if [ ! -f "$mcode_r" ]; then exit ${REMOTE_EXIT_NOT_FILE}; fi`,
        `printf '${REAL_PATH_HEADER_PREFIX}link=%s resolved=1\\n%s' "$mcode_l" "$mcode_r"`,
    ].join('; ');
}
export let REAL_FILE_DIGEST_HEADER_PREFIX = 'mcode-digest ';
/** Where Linux lists the descriptors of the reading process; absent on BSD and macOS. */
const PROC_FD_DIR = '/proc/self/fd';
/**
 * SHA-256 of the file actually opened, bound to its real path. Output is
 * `mcode-digest sha256=<hex> size=<bytes>\n` followed by the raw real path (no trailing newline);
 * `size` is the length of the opened file before it was hashed.
 *
 * A check of the path before and after a read cannot see a link switched to another file and
 * back; a digest can, since it must match the bytes that were received. So the file is opened
 * first, the path is resolved again, and only if it still leads to the opened inode (`ls -i`
 * without `-L` does not follow a link swapped in at the leaf) is the descriptor hashed. Only the
 * inode is compared: on BSD `/dev/fd` reports the device of devfs, not of the file. `ls` works
 * on every host, `/dev/fd` on every host this targets; without it the check fails closed.
 *
 * `ls -id` still follows a link swapped in at a parent directory, so a parent switched back and
 * forth between the checks can pass them. Where Linux lists descriptors (`/proc/self/fd`; the
 * child that reads it inherits descriptor 3 like `ls` does with `/dev/fd/3`), the kernel's own
 * path of the opened file must also equal the real path: that path has no links to switch.
 * Hosts without it keep the window; the threat is another process of the same account, so this
 * narrows a race rather than drawing a hard boundary.
 */
export function buildRealFileDigestScript(profile, workspaceDir, path, options = {}) {
    assertPaths(workspaceDir, [path]);
    if (profile.hash === 'none')
        throw new Error('host_tool_missing');
    const { prefixBytes } = options;
    if (prefixBytes !== undefined && (!Number.isSafeInteger(prefixBytes) || prefixBytes < 0))
        throw new Error('invalid_range');
    const quoted = quoteRemoteShellArg(path);
    const procFdDir = quoteRemoteShellArg(options.procFdDir ?? PROC_FD_DIR);
    const hashCommand = {
        sha256sum: 'sha256sum',
        shasum: 'shasum -a 256',
        openssl: 'openssl dgst -sha256',
    }[profile.hash];
    let hashed;
    if (prefixBytes === undefined)
        hashed = `${hashCommand} <&3`;
    // `head -c 0` is not portable; nothing is read for no bytes.
    else if (prefixBytes === 0)
        hashed = `${hashCommand} </dev/null`;
    else if (profile.range === 'tail-head')
        hashed = `head -c ${prefixBytes} <&3 | ${hashCommand}`;
    else {
        // A regular file fills each `dd` block; the two reads share the descriptor's offset.
        const blocks = Math.floor(prefixBytes / DD_BLOCK);
        const rest = prefixBytes % DD_BLOCK;
        const reads = [
            ...(blocks > 0 ? [`dd bs=${DD_BLOCK} count=${blocks} 2>/dev/null`] : []),
            ...(rest > 0 ? [`dd bs=1 count=${rest} 2>/dev/null`] : []),
        ];
        hashed = `{ ${reads.join('; ')}; } <&3 | ${hashCommand}`;
    }
    const digest = profile.hash === 'openssl'
        ? // `SHA2-256(stdin)= <hex>`, or `(stdin)= <hex>` on older versions.
            `mcode_h="$(${hashed})" || exit 127; mcode_h="\${mcode_h##* }"`
        : `mcode_h="$(${hashed})" || exit 127; mcode_h="\${mcode_h%% *}"`;
    return [
        workspacePrologue(workspaceDir),
        resolveFunction(profile.resolve),
        `mcode_d=0`,
        `mcode_resolve ${quoted}; mcode_e=$?; if [ $mcode_e = 2 ]; then exit ${REMOTE_EXIT_DENIED}; elif [ $mcode_e != 0 ]; then exit ${REMOTE_EXIT_NOT_FOUND}; fi`,
        insideWorkspace,
        `if [ "$mcode_d" = 1 ]; then exit ${REMOTE_EXIT_DENIED}; fi`,
        `if [ ! -f "$mcode_r" ]; then exit ${REMOTE_EXIT_NOT_FILE}; fi`,
        `if [ ! -r "$mcode_r" ]; then exit ${REMOTE_EXIT_DENIED}; fi`,
        `mcode_o="$mcode_r"`,
        `exec 3<"$mcode_o" || exit ${REMOTE_EXIT_DENIED}`,
        `set -f`,
        `mcode_resolve ${quoted} || exit ${REMOTE_EXIT_CHANGED}`,
        `if [ "$mcode_r" != "$mcode_o" ]; then exit ${REMOTE_EXIT_CHANGED}; fi`,
        // `inode mode links uid gid size ...` of the opened file.
        `mcode_i="$(${LS_BYTES} ls -Lind /dev/fd/3 2>/dev/null)" || exit ${REMOTE_EXIT_CHANGED}; set -- $mcode_i; mcode_i="$1"; mcode_n="$6"`,
        `case "$mcode_n" in ''|*[!0-9]*) exit ${REMOTE_EXIT_CHANGED};; esac`,
        `mcode_l="$(ls -id "$mcode_o" 2>/dev/null)" || exit ${REMOTE_EXIT_CHANGED}; set -- $mcode_l`,
        `if [ -z "$mcode_i" ] || [ "$mcode_i" != "$1" ]; then exit ${REMOTE_EXIT_CHANGED}; fi`,
        `if [ -d ${procFdDir} ]; then mcode_f="$(readlink ${procFdDir}/3 2>/dev/null)" || exit ${REMOTE_EXIT_CHANGED}; if [ "$mcode_f" != "$mcode_o" ]; then exit ${REMOTE_EXIT_CHANGED}; fi; fi`,
        digest,
        `printf '${REAL_FILE_DIGEST_HEADER_PREFIX}sha256=%s size=%s\\n%s' "$mcode_h" "$mcode_n" "$mcode_o"`,
    ].join('; ');
}
export function parseRealFileDigestOutput(output) {
    const newline = output.indexOf(10);
    const match = newline > 0 && newline <= 128
        ? /^mcode-digest sha256=([0-9a-f]{64}) size=(\d{1,16})$/u.exec(output.subarray(0, newline).toString('ascii'))
        : null;
    if (!match || !Number.isSafeInteger(Number(match[2])))
        throw new Error('invalid_real_file_digest');
    const realPath = output.subarray(newline + 1).toString('utf8');
    if (!realPath.startsWith('/') || realPath.includes('\u0000') || realPath.includes('\ufffd'))
        throw new Error('invalid_real_file_digest');
    return { realPath, sha256: match[1], sizeBytes: Number(match[2]) };
}
export function parseRealPathOutput(output) {
    const newline = output.indexOf(10);
    if (newline < 0 || newline > 128)
        throw new Error('invalid_real_path_output');
    const match = /^mcode-real link=([01]) resolved=([01])$/u.exec(output.subarray(0, newline).toString('ascii'));
    if (!match)
        throw new Error('invalid_real_path_output');
    const body = output.subarray(newline + 1);
    if (match[2] === '0') {
        if (body.byteLength !== 0)
            throw new Error('invalid_real_path_output');
        return { resolved: false, link: true };
    }
    const realPath = body.toString('utf8');
    if (!realPath.startsWith('/') || realPath.includes('\u0000') || realPath.includes('\ufffd'))
        throw new Error('invalid_real_path_output');
    return { resolved: true, realPath, link: match[1] === '1' };
}
export function parseReadRangeOutput(output, length) {
    const newline = output.indexOf(10);
    if (newline < 0 || newline > 128)
        throw new Error('invalid_range_output');
    const header = output.subarray(0, newline).toString('ascii');
    const match = /^mcode-range size=(\d+) skip=(\d+)$/u.exec(header);
    if (!match)
        throw new Error('invalid_range_output');
    const skip = Number(match[2]);
    const body = output.subarray(newline + 1);
    return { fileSize: Number(match[1]), bytes: body.subarray(skip, skip + length) };
}
/** An empty command: one round trip on an already-established channel. */
export function buildPingScript() {
    return ':';
}
/** Bytes generated on the host itself, so bandwidth is measured without reading user files. */
export function buildBandwidthScript(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes % 65536 !== 0)
        throw new Error('invalid_bandwidth_probe');
    return `dd if=/dev/zero bs=65536 count=${bytes / 65536} 2>/dev/null`;
}
