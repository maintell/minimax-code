/**
 * Windows PTY executable path resolution for `node-pty` ConPTY.
 *
 * `node-pty@1.1.0`'s native Windows ConPTY backend resolves relative commands via
 * `path_util::get_shell_path`, which checks exact filenames against `Path`
 * without appending `.exe` / `PATHEXT`, drops the last `Path` entry when it has
 * no trailing semicolon, fails on quoted `Path` entries, and ignores `opts.env`.
 *
 * Resolving commands to an unquoted absolute path before calling `node-pty`
 * bypasses `get_shell_path` (`PathIsRelativeW` becomes false), while
 * `windowsPtyAgent.js`'s `argsToCommandLine` handles quoting paths with spaces.
 */
import { statSync } from "node:fs";
import * as path from "node:path";
const DEFAULT_WINDOWS_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'];
const DEFAULT_SYSTEM_ROOT = 'C:\\Windows';
/**
 * Resolve a command to an unquoted absolute Windows executable path suitable
 * for `node-pty` ConPTY. On non-Windows platforms, returns `command` as-is.
 */
export function resolveWindowsPtyCommand(command, env = process.env, deps = {}) {
    const platform = deps.platform ?? process.platform;
    if (platform !== 'win32') {
        return { resolvedPath: command, checkedSystemFallback: false };
    }
    const normalizedCommand = stripOuterQuotes(command);
    if (!normalizedCommand) {
        return { resolvedPath: null, checkedSystemFallback: false };
    }
    const statFn = deps.statSync ?? statSync;
    const extensions = parsePathExtensions(env);
    if (hasWindowsPathSeparator(normalizedCommand)) {
        const basePath = resolveExplicitWindowsPath(normalizedCommand, deps.cwd);
        return {
            resolvedPath: resolveCandidateWithExtensions(basePath, extensions, statFn),
            checkedSystemFallback: false,
        };
    }
    const pathValue = getEnvCaseInsensitive(env, 'PATH') ?? '';
    const seenDirectories = new Set();
    for (const rawEntry of pathValue.split(';')) {
        const cleaned = stripOuterQuotes(rawEntry);
        if (!cleaned)
            continue;
        let directory;
        if (path.win32.isAbsolute(cleaned)) {
            directory = path.win32.normalize(cleaned);
        }
        else if (deps.cwd && path.win32.isAbsolute(deps.cwd)) {
            directory = path.win32.resolve(deps.cwd, cleaned);
        }
        else {
            continue;
        }
        const dedupeKey = directory.toLowerCase();
        if (seenDirectories.has(dedupeKey))
            continue;
        seenDirectories.add(dedupeKey);
        const matched = resolveCandidateWithExtensions(path.win32.join(directory, normalizedCommand), extensions, statFn);
        if (matched) {
            return { resolvedPath: matched, checkedSystemFallback: false };
        }
    }
    if (isOpenSshCommand(normalizedCommand)) {
        const systemRoot = resolveSystemRoot(env);
        const fallbacks = [
            path.win32.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe'),
            path.win32.join(systemRoot, 'Sysnative', 'OpenSSH', 'ssh.exe'),
        ];
        for (const candidate of fallbacks) {
            if (isRegularFile(candidate, statFn)) {
                return { resolvedPath: candidate, checkedSystemFallback: true };
            }
        }
        return { resolvedPath: null, checkedSystemFallback: true };
    }
    return { resolvedPath: null, checkedSystemFallback: false };
}
/** Build an actionable error message when a Windows PTY command cannot be resolved. */
export function formatWindowsMissingPtyCommandError(command, checkedSystemFallback) {
    if (checkedSystemFallback) {
        return `OpenSSH client executable (${command}) was not found in PATH or Windows System32\\OpenSSH. Install the Windows OpenSSH Client or add ssh.exe to PATH.`;
    }
    return `Terminal executable not found: ${command}`;
}
function stripOuterQuotes(value) {
    const trimmed = value.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}
/** Windows environment variable names are case-insensitive (e.g. `Path` vs `PATH`). */
function getEnvCaseInsensitive(env, name) {
    const target = name.toUpperCase();
    let matched;
    for (const [key, value] of Object.entries(env)) {
        if (key.toUpperCase() === target && typeof value === 'string' && value.length > 0) {
            matched = value;
        }
    }
    return matched;
}
function parsePathExtensions(env) {
    const raw = getEnvCaseInsensitive(env, 'PATHEXT');
    const parsed = raw
        ? raw
            .split(';')
            .map((entry) => entry.trim())
            .filter((entry) => entry.startsWith('.') && entry.length > 1)
        : [];
    return parsed.length > 0 ? parsed : [...DEFAULT_WINDOWS_PATHEXT];
}
function hasWindowsPathSeparator(command) {
    return (command.includes('\\') ||
        command.includes('/') ||
        path.win32.isAbsolute(command) ||
        /^[A-Za-z]:/u.test(command));
}
function resolveExplicitWindowsPath(command, cwd) {
    if (path.win32.isAbsolute(command)) {
        return path.win32.normalize(command);
    }
    if (cwd && path.win32.isAbsolute(cwd)) {
        return path.win32.resolve(cwd, command);
    }
    return path.win32.resolve(command);
}
function resolveCandidateWithExtensions(basePath, extensions, statFn) {
    const existingExt = path.win32.extname(basePath);
    if (existingExt.length > 0) {
        if (isRegularFile(basePath, statFn)) {
            return basePath;
        }
        const existingExtLower = existingExt.toLowerCase();
        if (extensions.some((ext) => ext.toLowerCase() === existingExtLower)) {
            return null;
        }
    }
    for (const rawExt of extensions) {
        const lowerExt = rawExt.toLowerCase();
        const candidateLower = basePath + lowerExt;
        if (isRegularFile(candidateLower, statFn)) {
            return candidateLower;
        }
        if (rawExt !== lowerExt) {
            const candidateRaw = basePath + rawExt;
            if (isRegularFile(candidateRaw, statFn)) {
                return candidateRaw;
            }
        }
    }
    return null;
}
function isOpenSshCommand(command) {
    const lower = command.toLowerCase();
    return lower === 'ssh' || lower === 'ssh.exe';
}
function resolveSystemRoot(env) {
    const raw = getEnvCaseInsensitive(env, 'SystemRoot') ?? getEnvCaseInsensitive(env, 'WINDIR');
    const cleaned = raw ? stripOuterQuotes(raw) : '';
    return cleaned && path.win32.isAbsolute(cleaned)
        ? path.win32.normalize(cleaned)
        : DEFAULT_SYSTEM_ROOT;
}
function isRegularFile(candidate, statFn) {
    try {
        return statFn(candidate).isFile();
    }
    catch {
        return false;
    }
}
