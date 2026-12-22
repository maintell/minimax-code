import os from 'node:os';
import path from 'node:path';
import { canonicalPath, isInside } from './canonical-paths.js';
/** What the Agent reads when a write to the app's own state is denied. */
const RUNTIME_STATE_DENIAL = "This path is the running MiniMax Code app's own state: its databases, sign-in credentials, " +
    'session history or background-task records. No Session may write, move or delete it, in any ' +
    'permission mode, and no rule can allow it. A command or script that names it next to a ' +
    'file-writing call counts as writing it, even when it only copies data out. Reading it is ' +
    'fine: to work on a copy, copy it out with one plain cp, Copy-Item or robocopy command and ' +
    'point the script at the copy. Do not try another way to change it; if the user needs it ' +
    'changed, ask them to quit MiniMax Code and do it themselves.';
/** What the Agent reads when a write to the prompt override files is denied. */
const PROMPT_OVERRIDE_DENIAL = 'This path holds the prompt overrides MiniMax Code reads before every Turn, including the ' +
    'development System Prompt override. No Session may write, move or delete it, in any ' +
    'permission mode, and no rule can allow it. Reading it is fine. If the user wants it changed, ' +
    'they edit the file themselves outside MiniMax Code; on a development Desktop build, system.md ' +
    'can also be edited in Developer Tools > System Prompt.';
/** What the Agent reads when a write to the permission policy files is denied. */
const PERMISSION_POLICY_DENIAL = 'This path holds the permission rules MiniMax Code enforces on every tool call. No Session ' +
    'may write, move or delete it, in any permission mode, and no rule can allow it. Permission ' +
    'rules are changed only by the user through approval cards, /permission or Settings.';
/** Top-level directories only the runtime writes (lower case), sign-in credentials included. */
const STATE_DIRECTORIES = new Set([
    'v2',
    'auth',
    'background-tasks',
    'run',
    'cli-auth',
    'mcp-oauth',
    'credentials',
]);
/** Top-level files only the runtime writes (lower case), besides databases. */
const STATE_FILES = new Set(['local-runtime.auth.json', 'codex-auth.json']);
/** A SQLite database and its WAL, shared-memory and rollback journal files. */
const DATABASE_FILE = /\.(?:sqlite|db)(?:-wal|-shm|-journal)?$/i;
/**
 * Parts of v2/ the running app does not depend on: logs and pre-migration
 * database backups (safe to delete), the extension dev directories the Agent
 * authors in, and the data directories plugins and hooks own.
 */
const WRITABLE_V2 = [
    ['observability'],
    ['sqlite', 'backups'],
    ['plugin-dev'],
    ['plugin-data'],
    ['hook-data'],
];
/** Names a top-level glob is tested against: one of each kind of protected entry. */
const STATE_NAMES = [
    ...STATE_DIRECTORIES,
    ...STATE_FILES,
    'runtime-state.sqlite',
    'runtime-state.sqlite-wal',
    'sqlite.db',
    'sqlite.db-shm',
];
/** Names a permission-file glob is tested against: the policy file, its lock and temp writes. */
const PERMISSION_POLICY_NAMES = [
    'permission.json',
    'permission.json.lock',
    'permission.json.tmp',
];
/**
 * The parts of the data directory only the running app writes: everything
 * under v2/ (except the parts in WRITABLE_V2), auth/, background-tasks/, run/,
 * the stored sign-in credentials (cli-auth/, mcp-oauth/, credentials/,
 * codex-auth.json, local-runtime.auth.json) and the SQLite databases at the
 * top level. Configuration, skills, plugins, agents and
 * memory stay with the ordinary policy: users change them through the Agent.
 * APFS and NTFS ignore case by default, so names are compared that way.
 * @internal Exported only for focused tests.
 */
export const protectsRuntimeState = (root, target) => {
    const segments = segmentsBelow(root, target);
    return segments !== undefined && protectsStatePath(segments);
};
/**
 * The target's path segments below the root, or undefined when it is outside
 * the root. A drive-letter root is a Windows path wherever it is checked.
 */
function segmentsBelow(root, target) {
    const paths = /^[A-Za-z]:[\\/]/.test(root) ? path.win32 : path;
    const relative = paths.relative(root, target);
    if (relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
        return undefined;
    }
    return relative.split(/[\\/]+/).filter(Boolean);
}
/** Whether the path below the data directory, as segments, is runtime state. */
function protectsStatePath(segments) {
    const [first] = segments;
    if (!first)
        return false;
    if (/[*?[]/.test(first)) {
        const pattern = globPattern(first);
        return STATE_NAMES.some((name) => pattern.test(name));
    }
    const name = first.toLowerCase();
    if (name === 'v2') {
        return !WRITABLE_V2.some((prefix) => prefix.every((part, index) => segments[index + 1]?.toLowerCase() === part));
    }
    if (STATE_DIRECTORIES.has(name))
        return true;
    return segments.length === 1 && (STATE_FILES.has(name) || DATABASE_FILE.test(name));
}
/**
 * The running app's own state, for every Session: the data directory and the
 * default ~/.minimax, which another profile's app may hold open. Shell write
 * targets are parsed; code handed to an interpreter is read for names. The
 * prompt overrides under `internal/prompts` and the permission policy files
 * are protected with their own reasons so an Agent cannot rewrite its own
 * system prompt or approval rules.
 */
export function runtimeStateProtectedRoots(dataDir, homeDir = os.homedir()) {
    return uniqueDataDirectories(dataDir, homeDir).flatMap((directory) => [
        {
            directory,
            protects: protectsRuntimeState,
            scripts: true,
            reason: RUNTIME_STATE_DENIAL,
        },
        {
            directory,
            protects: protectsPromptOverrides,
            scripts: true,
            reason: PROMPT_OVERRIDE_DENIAL,
        },
        {
            directory,
            protects: protectsPermissionPolicy,
            scripts: true,
            reason: PERMISSION_POLICY_DENIAL,
        },
    ]);
}
/**
 * Permission-policy-only protected roots enforced directly by `LocalPermissionFacade`,
 * while hosted Turn composition and HTTP `/permission/check` enforce the full
 * {@link runtimeStateProtectedRoots} set.
 */
export function permissionPolicyProtectedRoots(dataDir, homeDir = os.homedir()) {
    return uniqueDataDirectories(dataDir, homeDir).map((directory) => ({
        directory,
        protects: protectsPermissionPolicy,
        scripts: true,
        reason: PERMISSION_POLICY_DENIAL,
    }));
}
/**
 * Checks a concrete resolved write destination (such as a post-resolution
 * `space_download` file or folder target) against {@link runtimeStateProtectedRoots}.
 */
export function findProtectedDestinationDenial(dataDir, destinationPath, homeDir = os.homedir()) {
    const canonicalDestination = canonicalPath(path.resolve(destinationPath));
    for (const entry of runtimeStateProtectedRoots(dataDir, homeDir)) {
        const canonicalRoot = canonicalPath(path.resolve(entry.directory));
        const protects = entry.protects ?? isInside;
        if (protects(canonicalRoot, canonicalDestination)) {
            return entry.reason;
        }
    }
    return undefined;
}
function uniqueDataDirectories(dataDir, homeDir) {
    const directories = [path.resolve(dataDir), path.resolve(homeDir, '.minimax')];
    return directories.filter((directory, index) => directories.findIndex((other) => path.relative(other, directory) === '') === index);
}
/**
 * `internal/prompts/` below the data directory: the System Prompt override
 * and the other prompt override files the runtime reads.
 * @internal Exported only for focused tests.
 */
export const protectsPromptOverrides = (root, target) => {
    const [first, second] = segmentsBelow(root, target) ?? [];
    if (!first || !matchesSegment(first, 'internal'))
        return false;
    // `internal` itself holds the prompts directory: moving or deleting it removes them.
    return second === undefined || matchesSegment(second, 'prompts');
};
/**
 * Global, Agent-scoped and Session-scoped permission policy files (`permission.json`,
 * lockfiles and atomic-write temp files), plus the top-level `sessions/` directories
 * that hold Session permission restrictions. Literal `agents/` and `agents/<name>`
 * directory nodes and `sessions/<id>/workspace/**` stay with the ordinary policy.
 * @internal Exported only for focused tests.
 */
export const protectsPermissionPolicy = (root, target) => {
    const segments = segmentsBelow(root, target);
    return segments !== undefined && protectsPermissionPolicySegments(segments);
};
function protectsPermissionPolicySegments(segments) {
    const [first, second, third] = segments;
    if (!first)
        return false;
    if (segments.length === 1) {
        return matchesPermissionPolicyFile(first) || matchesSegment(first, 'sessions');
    }
    if (matchesSegment(first, 'sessions')) {
        return protectsSessionPermissionSegments(segments.length, third);
    }
    if (matchesSegment(first, 'agents')) {
        return protectsAgentPermissionSegments(segments.length, second, third);
    }
    return false;
}
function protectsSessionPermissionSegments(length, third) {
    if (length === 2)
        return true;
    return length === 3 && third !== undefined && matchesPermissionPolicyFile(third);
}
function protectsAgentPermissionSegments(length, second, third) {
    if (length === 2)
        return second !== undefined && /[*?[]/.test(second);
    return length === 3 && third !== undefined && matchesPermissionPolicyFile(third);
}
function matchesPermissionPolicyFile(segment) {
    if (/[*?[]/.test(segment)) {
        const pattern = globPattern(segment);
        return PERMISSION_POLICY_NAMES.some((name) => pattern.test(name));
    }
    const lower = segment.toLowerCase();
    return lower === 'permission.json' || lower.startsWith('permission.json.');
}
function matchesSegment(segment, name) {
    return /[*?[]/.test(segment) ? globPattern(segment).test(name) : segment.toLowerCase() === name;
}
function globPattern(segment) {
    const body = segment
        .split('')
        .map((char) => {
        if (char === '*')
            return '.*';
        if (char === '?')
            return '.';
        if (char === '[' || char === ']')
            return char;
        return char.replace(/[.+^$(){}|\\]/g, '\\$&');
    })
        .join('');
    try {
        return new RegExp(`^${body}$`, 'i');
    }
    catch {
        // An unbalanced class cannot be read; treat it as matching anything.
        return /^/;
    }
}
//# sourceMappingURL=runtime-state.js.map