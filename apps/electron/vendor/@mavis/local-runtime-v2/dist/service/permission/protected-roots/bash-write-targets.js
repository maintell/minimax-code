import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractBashPathIntents, gitBashCommandName, readBashCommand, resolvePermissionPath, splitCommand, stripDataHeredocBodies, unwrapBashCommandWrappers, } from '@mavis/permission';
import { canonicalPath, isInside } from './canonical-paths.js';
/**
 * Write and delete targets the shared bash path model recognizes: redirects,
 * `tee`, `cp`/`mv` destinations, `mv` and `rm` operands, and `sed -i` files,
 * including commands wrapped in `bash -c`. Reads are never targets here.
 * Relative targets resolve from the session directories and from every literal
 * `cd` in the command, so an earlier `cd` cannot hide the directory.
 */
export function bashWritesInside(root, sessionBases, toolInput, protects) {
    const command = [toolInput.command, toolInput.cmd].find((value) => typeof value === 'string');
    if (!command?.trim())
        return false;
    const windowsPosix = process.platform === 'win32';
    const home = os.homedir();
    for (const script of unwrapBashCommandWrappers(command)) {
        const bases = [...sessionBases, ...literalCdTargets(script, sessionBases, home)];
        const scope = { root, bases, home, protects };
        const targets = extractBashPathIntents(script, windowsPosix, {
            retainDynamicTargets: true,
        }).filter((intent) => intent.action === 'write' || intent.action === 'delete');
        for (const target of targets) {
            if (bashTargetReaches(scope, target))
                return true;
        }
        if (bashCopyOrMoveWritesInside(script, scope))
            return true;
    }
    return false;
}
/**
 * Whether `canonical` is a container directory inside `root` that directly holds
 * a protected `permission.json` (`<dataDir>`, `<dataDir>/agents`, `<dataDir>/agents/<name>`,
 * or `<dataDir>/sessions/<id>`).
 */
export function directoryHoldsProtectedPolicy(root, canonical, protects) {
    const paths = /^[A-Za-z]:[\\/]/.test(root) ? path.win32 : path;
    const relative = paths.relative(root, canonical);
    if (relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) {
        return false;
    }
    return (protects(root, paths.join(canonical, 'permission.json')) ||
        protects(root, paths.join(canonical, 'agent', 'permission.json')));
}
/**
 * Normalized leaf segment a copy/move places inside a destination directory.
 * Dynamic expansions, trailing-slash content copies (`rsync a/ b/`) and `..`
 * conservatively evaluate as `*` so they fail closed on directories holding
 * protected files without walking out of `destCanonical`.
 */
export function deriveCopySourceLeaf(source, contentsWhenTrailingSlash = false) {
    if (source === '*' || (contentsWhenTrailingSlash && hasTrailingDirectorySlash(source))) {
        return '*';
    }
    const trimmed = source.replace(/[\\/]+$/, '');
    if (!trimmed)
        return '*';
    return normalizeCopyLeafSegment(trimmed, contentsWhenTrailingSlash);
}
function hasTrailingDirectorySlash(source) {
    return source.length > 1 && /[\\/]$/.test(source);
}
function normalizeCopyLeafSegment(trimmed, stripRemoteHost) {
    const rawLast = trimmed.split(/[\\/]/).at(-1) ?? '';
    const last = stripRemoteHost && !/^[A-Za-z]:$/.test(trimmed) && rawLast.includes(':')
        ? rawLast.slice(rawLast.lastIndexOf(':') + 1)
        : rawLast;
    return !last || last === '..' || /[$%`{}]/.test(last) ? '*' : last;
}
export function isExistingRegularFile(target) {
    if (/^[\\/]{2}/.test(target))
        return false;
    try {
        return statSync(target).isFile();
    }
    catch {
        return false;
    }
}
export function isExistingDirectory(target) {
    if (/^[\\/]{2}/.test(target))
        return false;
    try {
        return statSync(target).isDirectory();
    }
    catch {
        return false;
    }
}
function bashTargetReaches(scope, target) {
    const glob = firstGlobIndex(target.path);
    const raw = glob === undefined ? target.path : staticGlobDirectory(target.path, glob);
    const pathSyntax = glob === undefined || !target.pathSyntax
        ? target.pathSyntax
        : { ...target.pathSyntax, glob: false };
    const resolved = resolveBashPath(raw, scope.bases, scope.home, pathSyntax);
    // Variables and other expansions cannot be resolved here; a target that
    // still names the protected directory by its last segments is treated as it.
    if (resolved === undefined)
        return namesDirectory(scope.root, target.path, scope.protects);
    return resolved.some((candidate) => resolvedBashTargetReaches(scope, {
        candidate,
        targetPath: target.path,
        action: target.action,
        glob,
    }));
}
function resolvedBashTargetReaches({ root, protects }, input) {
    const canonical = canonicalPath(input.candidate);
    if (protects(root, canonical))
        return true;
    // A glob may match a protected entry of the directory it expands in.
    if (input.glob !== undefined &&
        protects(root, path.join(canonical, globSegment(input.targetPath, input.glob)))) {
        return true;
    }
    // Deleting or moving away a literal parent or a policy-holding directory removes its policy file too.
    if (input.action !== 'delete' || input.glob !== undefined)
        return false;
    return isInside(canonical, root) || directoryHoldsProtectedPolicy(root, canonical, protects);
}
const REDIRECT_OPERATOR = /^(?:\d*>>?|\d*<<?<?|&>>?|\d*>&\d*|\d*<&\d*)$/;
const ATTACHED_REDIRECT = /^(?:\d*>>?|\d*<<?<?|&>>?).+/;
const RSYNC_VALUE_OPTION = /^-(?:e|f|-rsh|-exclude|-include|-exclude-from|-include-from|-files-from|-filter|-chmod|-chown|-port|-temp-dir|-backup-dir|-suffix|-max-size|-min-size|-bwlimit|-timeout|-contimeout|-protocol|-iconv)$/i;
export function isXcopyDirectoryContentSource(rawSource, resolvedSources) {
    if (resolvedSources.some(isExistingDirectory))
        return true;
    if (resolvedSources.length > 0 && resolvedSources.every(isExistingRegularFile))
        return false;
    return /[\\/]$/.test(rawSource) || !/\.[A-Za-z0-9_-]+$/.test(deriveCopySourceLeaf(rawSource));
}
function bashCopyOrMoveWritesInside(script, scope) {
    return splitCommand(stripDataHeredocBodies(script)).some((segment) => {
        const parsed = parseBashCopySegment(segment.trim(), scope);
        return parsed !== undefined && copyDestinationReaches(scope, parsed);
    });
}
function parseBashCopySegment(segment, scope) {
    const command = readBashCommand(segment, true);
    if (!command?.argTokens)
        return undefined;
    const head = gitBashCommandName(command.executable);
    const tokens = stripRedirectTokens(command.argTokens);
    if (head === 'robocopy' || head === 'xcopy') {
        return parseRobocopyOrXcopy(head, tokens, scope);
    }
    if (head === 'rsync')
        return parseRsyncCopy(tokens, scope.home);
    if (['cp', 'mv', 'ln', 'install'].includes(head)) {
        return parseCoreutilsCopy(head, tokens, scope.home);
    }
    return undefined;
}
function stripRedirectTokens(tokens) {
    const kept = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (!token)
            continue;
        if (REDIRECT_OPERATOR.test(token.value)) {
            if (!/[>&]\d+$/.test(token.value))
                i += 1;
            continue;
        }
        if (ATTACHED_REDIRECT.test(token.value))
            continue;
        kept.push(token);
    }
    return kept;
}
function parseRobocopyOrXcopy(head, tokens, scope) {
    const switches = tokens.map((t) => t.value).filter((v) => /^\/[a-z]+(?::.*)?$/i.test(v));
    const operands = tokens.filter((t) => !/^\/[a-z]+(?::.*)?$/i.test(t.value));
    const firstOperand = operands[0];
    const destination = operands[1];
    if (!firstOperand || !destination)
        return undefined;
    return {
        leaves: robocopyOrXcopyLeaves({ head, firstOperand, operands, switches }, scope),
        destination,
        explicitTargetDir: true,
        noTargetDir: false,
        recursiveOrMove: true,
        checkDirectDestination: false,
    };
}
function robocopyOrXcopyLeaves(input, scope) {
    const { head, firstOperand, operands, switches } = input;
    if (head === 'robocopy') {
        return operands.length > 2
            ? operands.slice(2).map((t) => deriveCopySourceLeaf(t.value))
            : ['*'];
    }
    const resolvedSources = resolveBashPath(firstOperand.value, scope.bases, scope.home, firstOperand.pathSyntax) ?? [];
    return switches.some((s) => /^\/(?:e|s|t)$/i.test(s)) ||
        isXcopyDirectoryContentSource(firstOperand.value, resolvedSources)
        ? ['*']
        : [deriveCopySourceLeaf(firstOperand.value)];
}
function parseRsyncCopy(tokens, homeDir) {
    const positional = [];
    let pastFlags = false;
    let relative = false;
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (!token)
            continue;
        if (!pastFlags && token.value === '--') {
            pastFlags = true;
            continue;
        }
        if (!pastFlags && token.value.startsWith('-') && token.value !== '-') {
            const scanned = scanRsyncOption(token.value, relative);
            relative = scanned.relative;
            if (scanned.consumesNext)
                i += 1;
            continue;
        }
        positional.push(token);
    }
    return buildPositionalCopy(positional, {
        recursiveOrMove: true,
        checkDirectDestination: true,
        contentsWhenTrailingSlash: true,
        preserveParents: relative,
        rsyncRelative: relative,
        homeDir,
    });
}
function scanRsyncOption(value, currentRelative) {
    if (value === '--relative')
        return { relative: true, consumesNext: false };
    if (value === '--no-relative' || value === '--no-R') {
        return { relative: false, consumesNext: false };
    }
    if (RSYNC_VALUE_OPTION.test(value))
        return { relative: currentRelative, consumesNext: true };
    if (value.startsWith('--'))
        return { relative: currentRelative, consumesNext: false };
    return scanRsyncShortCluster(value, currentRelative);
}
function scanRsyncShortCluster(flag, currentRelative) {
    let relative = currentRelative;
    for (let cursor = 1; cursor < flag.length; cursor += 1) {
        const ch = flag[cursor];
        if (ch === 'e' || ch === 'f') {
            return { relative, consumesNext: cursor === flag.length - 1 };
        }
        if (ch === 'R')
            relative = true;
    }
    return { relative, consumesNext: false };
}
function parseCoreutilsCopy(head, tokens, homeDir) {
    const state = {
        positional: [],
        targetDir: undefined,
        noTargetDir: false,
        recursive: false,
        preserveParents: false,
        directoryMode: false,
        pastFlags: false,
    };
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (!token)
            continue;
        i += scanCoreutilsToken(head, state, token, tokens[i + 1]);
    }
    if (state.directoryMode)
        return undefined;
    const recursiveOrMove = head === 'mv' || state.recursive;
    const checkDirectDestination = head === 'ln' || head === 'install';
    if (state.targetDir) {
        if (state.positional.length === 0)
            return undefined;
        return {
            leaves: state.positional.flatMap((t) => deriveCopySourceSubpaths(t.value, { preserveParents: state.preserveParents, homeDir })),
            destination: state.targetDir,
            explicitTargetDir: true,
            noTargetDir: state.noTargetDir,
            recursiveOrMove,
            checkDirectDestination,
        };
    }
    return buildPositionalCopy(state.positional, {
        recursiveOrMove,
        checkDirectDestination,
        noTargetDir: state.noTargetDir,
        preserveParents: state.preserveParents,
        homeDir,
    });
}
function scanCoreutilsToken(head, state, token, next) {
    const value = token.value;
    if (!state.pastFlags && value === '--') {
        state.pastFlags = true;
        return 0;
    }
    if (state.pastFlags || !value.startsWith('-') || value === '-') {
        state.positional.push(token);
        return 0;
    }
    return applyCoreutilsOption(head, state, token, next);
}
function applyCoreutilsOption(head, state, token, next) {
    const value = token.value;
    if (value.startsWith('--')) {
        return applyCoreutilsLongOption(head, state, token, next);
    }
    return scanCoreutilsShortCluster(head, state, token, next);
}
function applyCoreutilsLongOption(head, state, token, next) {
    const value = token.value;
    if (value === '--target-directory') {
        state.targetDir = next;
        return next ? 1 : 0;
    }
    if (value.startsWith('--target-directory=')) {
        state.targetDir = { ...token, value: value.slice('--target-directory='.length) };
        return 0;
    }
    updateCoreutilsLongFlags(head, state, value);
    return consumesCoreutilsLongValue(head, value) ? 1 : 0;
}
function updateCoreutilsLongFlags(head, state, value) {
    if (value === '--no-target-directory')
        state.noTargetDir = true;
    if (head === 'install' && value === '--directory')
        state.directoryMode = true;
    if (head !== 'cp')
        return;
    if (value === '--parents' || value.startsWith('--parents=')) {
        state.preserveParents = value !== '--parents=no';
    }
    if (value === '--recursive' || value === '--archive')
        state.recursive = true;
}
function consumesCoreutilsLongValue(head, value) {
    if (value === '--suffix')
        return true;
    return head === 'install' && /^--(?:mode|owner|group)$/.test(value);
}
function scanCoreutilsShortCluster(head, state, token, next) {
    const value = token.value;
    for (let cursor = 1; cursor < value.length; cursor += 1) {
        const ch = value[cursor] ?? '';
        if (ch === 't') {
            return applyShortTargetDirOption(state, token, next, cursor);
        }
        if (consumesCoreutilsShortValue(head, ch)) {
            return cursor === value.length - 1 ? 1 : 0;
        }
        applyCoreutilsShortFlag(head, state, ch);
    }
    return 0;
}
function applyShortTargetDirOption(state, token, next, cursor) {
    if (cursor === token.value.length - 1) {
        state.targetDir = next;
        return next ? 1 : 0;
    }
    state.targetDir = { ...token, value: token.value.slice(cursor + 1) };
    return 0;
}
function consumesCoreutilsShortValue(head, ch) {
    if (ch === 'S')
        return true;
    return head === 'install' && (ch === 'm' || ch === 'o' || ch === 'g' || ch === 'B');
}
function applyCoreutilsShortFlag(head, state, ch) {
    if (ch === 'T')
        state.noTargetDir = true;
    if (head === 'install' && ch === 'd')
        state.directoryMode = true;
    if (head === 'cp' && (ch === 'r' || ch === 'R' || ch === 'a'))
        state.recursive = true;
}
function deriveCopySourceSubpaths(source, options = {}) {
    if (!options.preserveParents) {
        return [deriveCopySourceLeaf(source, options.contentsWhenTrailingSlash)];
    }
    const localSource = stripRsyncHostIfNeeded(source, Boolean(options.rsyncRelative));
    const expanded = expandCopyTilde(localSource, options.homeDir);
    const trailingWildcard = Boolean(options.contentsWhenTrailingSlash) && hasTrailingDirectorySlash(expanded);
    const candidates = collectRelativeSourceCandidates(expanded, Boolean(options.rsyncRelative));
    return [...new Set(candidates.map((item) => sanitizeRelativeSubpath(item, trailingWildcard)))];
}
function stripRsyncHostIfNeeded(source, stripHost) {
    if (!stripHost || /^[A-Za-z]:(?:[\\/]|$)/.test(source))
        return source;
    const slash = source.search(/[\\/]/);
    const colon = source.indexOf(':');
    if (colon <= 0 || (slash >= 0 && colon > slash))
        return source;
    return source.slice(source[colon + 1] === ':' ? colon + 2 : colon + 1);
}
function expandCopyTilde(source, homeDir) {
    if (!homeDir)
        return source;
    if (source === '~')
        return homeDir;
    return /^~[\\/]/.test(source) ? path.join(homeDir, source.slice(2)) : source;
}
function collectRelativeSourceCandidates(expanded, rsyncRelative) {
    const normalized = expanded.replaceAll('\\', '/').replace(/\/+$/, '');
    if (rsyncRelative && normalized.includes('/./')) {
        const firstAnchor = normalized.slice(normalized.indexOf('/./') + 3);
        const lastAnchor = normalized.slice(normalized.lastIndexOf('/./') + 3);
        return firstAnchor === lastAnchor ? [firstAnchor] : [firstAnchor, lastAnchor];
    }
    return [normalized.replace(/^(?:[A-Za-z]:)?\/+/, '')];
}
function sanitizeRelativeSubpath(rawSubpath, trailingWildcard) {
    const segments = rawSubpath
        .split('/')
        .filter((segment) => segment.length > 0 && segment !== '.')
        .map((segment) => (/[$%`{}]/.test(segment) ? '*' : segment));
    if (segments.length === 0)
        return '*';
    return trailingWildcard ? `${segments.join('/')}/*` : segments.join('/');
}
function buildPositionalCopy(positional, options) {
    const destination = positional.at(-1);
    if (positional.length < 2 || !destination)
        return undefined;
    return {
        leaves: options.noTargetDir && options.recursiveOrMove
            ? ['*']
            : positional.slice(0, -1).flatMap((t) => deriveCopySourceSubpaths(t.value, options)),
        destination,
        explicitTargetDir: false,
        noTargetDir: options.noTargetDir ?? false,
        recursiveOrMove: options.recursiveOrMove,
        checkDirectDestination: options.checkDirectDestination,
    };
}
function copyDestinationReaches(scope, parsed) {
    const destPath = parsed.destination.value;
    if (parsed.checkDirectDestination &&
        bashTargetReaches(scope, {
            path: destPath,
            action: 'write',
            pathSyntax: parsed.destination.pathSyntax,
        })) {
        return true;
    }
    const glob = firstGlobIndex(destPath);
    const raw = glob === undefined ? destPath : staticGlobDirectory(destPath, glob);
    const pathSyntax = glob === undefined || !parsed.destination.pathSyntax
        ? parsed.destination.pathSyntax
        : { ...parsed.destination.pathSyntax, glob: false };
    const resolved = resolveBashPath(raw, scope.bases, scope.home, pathSyntax);
    if (resolved === undefined)
        return dynamicCopyDestinationReaches(scope, destPath, parsed.leaves);
    if (process.platform === 'win32' &&
        /^\/+$/.test(destPath) &&
        dynamicCopyDestinationReaches(scope, '', parsed.leaves)) {
        return true;
    }
    return resolved.some((candidate) => resolvedCopyDestinationReaches(scope, candidate, glob, parsed));
}
function dynamicCopyDestinationReaches(scope, destPath, leaves) {
    const base = destPath.replace(/[\\/]+$/, '');
    return leaves.some((leaf) => namesDirectory(scope.root, `${base}/${leaf}`, scope.protects));
}
function resolvedCopyDestinationReaches(scope, candidate, glob, parsed) {
    const destCanonical = canonicalPath(candidate);
    if (glob !== undefined) {
        const globDir = path.join(destCanonical, globSegment(parsed.destination.value, glob));
        return parsed.leaves.some((leaf) => scope.protects(scope.root, canonicalPath(path.resolve(globDir, leaf))));
    }
    if (parsed.noTargetDir) {
        return noTargetDirCopyReaches(scope, destCanonical, parsed.recursiveOrMove);
    }
    if (!isExistingRegularFile(destCanonical) &&
        parsed.leaves.some((leaf) => copyChildReaches(scope, destCanonical, leaf, parsed))) {
        return true;
    }
    return (parsed.recursiveOrMove &&
        !parsed.explicitTargetDir &&
        !/[\\/]$/.test(parsed.destination.value) &&
        !isExistingDirectory(destCanonical) &&
        directoryHoldsProtectedPolicy(scope.root, destCanonical, scope.protects));
}
function noTargetDirCopyReaches(scope, destCanonical, recursiveOrMove) {
    if (scope.protects(scope.root, destCanonical))
        return true;
    if (!recursiveOrMove)
        return false;
    return (scope.protects(scope.root, path.join(destCanonical, '*')) ||
        directoryHoldsProtectedPolicy(scope.root, destCanonical, scope.protects));
}
function copyChildReaches(scope, destCanonical, leaf, parsed) {
    const child = canonicalPath(path.resolve(destCanonical, leaf));
    if (scope.protects(scope.root, child))
        return true;
    return parsed.recursiveOrMove && directoryHoldsProtectedPolicy(scope.root, child, scope.protects);
}
function resolveBashPath(raw, bases, home, pathSyntax) {
    const context = {
        homeDir: home,
        platform: process.platform,
        ...(pathSyntax ? { pathSyntax } : {}),
    };
    const first = resolvePermissionPath(raw, context, 'posix');
    if (first.dynamic)
        return undefined;
    if (first.resolution !== 'relative')
        return first.resolved ? [first.resolved] : undefined;
    return bases.flatMap((workingDirectory) => {
        const value = resolvePermissionPath(raw, { ...context, workingDirectory }, 'posix');
        return value.resolved ? [value.resolved] : [];
    });
}
/** Every `cd`/`pushd` to a literal directory, resolved from the session directories. */
export function literalCdTargets(script, bases, home) {
    return splitCommand(script).flatMap((segment) => {
        const parsed = readBashCommand(segment.trim());
        if (!parsed || !['cd', 'pushd'].includes(parsed.executable))
            return [];
        const operand = parsed.args.find((arg) => !arg.startsWith('-'));
        if (!operand)
            return [];
        return resolveBashPath(operand, bases, home, undefined) ?? [];
    });
}
function firstGlobIndex(raw) {
    const index = raw.search(/[*?[]/);
    return index < 0 ? undefined : index;
}
/** The literal directory a glob expands inside, e.g. `memory` for `memory/*.md`. */
function staticGlobDirectory(raw, globIndex) {
    const slash = raw.lastIndexOf('/', globIndex);
    if (slash < 0)
        return '.';
    return slash === 0 ? '/' : raw.slice(0, slash);
}
/** The path segment that holds the first glob character, e.g. `*.md` for `memory/*.md`. */
function globSegment(raw, globIndex) {
    const start = Math.max(raw.lastIndexOf('/', globIndex), raw.lastIndexOf('\\', globIndex)) + 1;
    const end = raw.slice(globIndex).search(/[\\/]/);
    return end < 0 ? raw.slice(start) : raw.slice(start, globIndex + end);
}
/**
 * A target only the shell can expand that names the protected directory by its
 * last two segments. The literal segments after the directory decide, as far
 * as they go; with none, the whole directory is named.
 */
function namesDirectory(root, raw, protects) {
    const tail = `${path.basename(path.dirname(root))}/${path.basename(root)}`;
    const normalized = `/${raw.replaceAll('\\', '/')}/`;
    const index = normalized.indexOf(`/${tail}/`);
    if (index < 0)
        return false;
    const literal = [];
    for (const segment of normalized.slice(index + tail.length + 2).split('/')) {
        if (!segment)
            continue;
        if (/[$%`{]/.test(segment))
            break;
        literal.push(segment);
        if (/[*?[]/.test(segment))
            break;
    }
    return literal.length === 0 || protects(root, path.join(root, ...literal));
}
//# sourceMappingURL=bash-write-targets.js.map