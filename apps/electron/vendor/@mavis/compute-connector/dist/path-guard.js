import { lstat, realpath } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConnectorRpcError, SC_ERROR_CODES } from './types.js';
export const VIRTUAL_COMPUTE_DATA_TILDE = '~/.minimax/compute';
export function detectPathStyle(platform = process.platform) {
    return platform === 'win32' ? 'win32' : 'posix';
}
export function stripWin32ExtendedPathPrefix(rawPath) {
    if (!rawPath.startsWith('\\\\?\\'))
        return rawPath;
    const uncMatch = /^\\\\\?\\UNC\\(.+)$/iu.exec(rawPath);
    if (uncMatch?.[1]) {
        return `\\\\${uncMatch[1]}`;
    }
    const driveMatch = /^\\\\\?\\([A-Za-z]:(?:[\\/].*)?)$/u.exec(rawPath);
    if (driveMatch?.[1]) {
        return driveMatch[1];
    }
    return rawPath;
}
function cleanTargetForPlatform(target, platform) {
    return platform === 'win32' ? stripWin32ExtendedPathPrefix(target) : target;
}
function pathModuleFor(platform = process.platform) {
    return platform === 'win32' ? path.win32 : path.posix;
}
export function normalizeForComparison(target, platform = process.platform) {
    const p = pathModuleFor(platform);
    const resolved = p.resolve(cleanTargetForPlatform(target, platform));
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
}
export function resolveDefaultConnectorComputeDataDir(options) {
    const platform = options?.platform ?? process.platform;
    const p = pathModuleFor(platform);
    const env = options?.env ?? process.env;
    const explicitComputeDir = env.MINIMAX_COMPUTE_DATA_DIR?.trim();
    if (explicitComputeDir)
        return p.resolve(explicitComputeDir);
    const explicitDataDir = env.MINIMAX_DATA_DIR?.trim();
    if (explicitDataDir)
        return p.join(p.resolve(explicitDataDir), 'compute');
    const home = options?.homedir ?? os.homedir();
    return p.join(home || p.resolve('.'), '.minimax', 'compute');
}
export function expandConnectorInputPath(rawInput, options) {
    const platform = options?.platform ?? process.platform;
    const p = pathModuleFor(platform);
    const trimmed = rawInput.trim();
    const slashNorm = trimmed.replace(/\\/gu, '/');
    const lowerSlash = slashNorm.toLowerCase();
    if (lowerSlash === VIRTUAL_COMPUTE_DATA_TILDE ||
        lowerSlash.startsWith(`${VIRTUAL_COMPUTE_DATA_TILDE}/`)) {
        const computeRoot = options?.computeDataDir?.trim() ||
            resolveDefaultConnectorComputeDataDir({
                homedir: options?.homedir,
                platform,
            });
        const suffix = slashNorm.slice(VIRTUAL_COMPUTE_DATA_TILDE.length).replace(/^\/+/, '');
        if (!suffix) {
            return { expandedPath: p.resolve(computeRoot), targetsComputeDataRoot: true };
        }
        return {
            expandedPath: p.join(p.resolve(computeRoot), ...suffix.split('/').filter(Boolean)),
            targetsComputeDataRoot: false,
        };
    }
    if (trimmed === '~' || slashNorm.startsWith('~/')) {
        const home = options?.homedir ?? os.homedir();
        if (!home)
            return { expandedPath: rawInput, targetsComputeDataRoot: false };
        const suffix = slashNorm.slice(2);
        return {
            expandedPath: suffix ? p.join(home, ...suffix.split('/').filter(Boolean)) : p.resolve(home),
            targetsComputeDataRoot: false,
        };
    }
    return { expandedPath: rawInput, targetsComputeDataRoot: false };
}
function normalizeCaseFolded(target, platform = process.platform) {
    const p = pathModuleFor(platform);
    const resolved = p.resolve(cleanTargetForPlatform(target, platform));
    return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
}
export function isWithinRoot(candidate, root, platform = process.platform) {
    const p = pathModuleFor(platform);
    const normRoot = normalizeForComparison(root, platform);
    const normCandidate = normalizeForComparison(candidate, platform);
    if (normCandidate === normRoot)
        return true;
    const rel = p.relative(normRoot, normCandidate);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}
function isWithinRootCaseFolded(candidate, root, platform = process.platform) {
    const p = pathModuleFor(platform);
    const normRoot = normalizeCaseFolded(root, platform);
    const normCandidate = normalizeCaseFolded(candidate, platform);
    if (normCandidate === normRoot)
        return true;
    const rel = p.relative(normRoot, normCandidate);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}
const HOME_SENSITIVE_REL_PATHS = [
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.netrc',
    '.npmrc',
    '.pypirc',
    '.git-credentials',
    '.docker/config.json',
    '.config/gcloud',
    '.config/gh',
    '.azure',
    '.minimax/auth',
    '.minimax/compute-connector',
    'Library/Keychains',
    'AppData/Roaming/Microsoft/Credentials',
    'AppData/Local/Microsoft/Credentials',
    'AppData/Roaming/Microsoft/Protect',
    'AppData/Local/Microsoft/Vault',
];
const POSIX_SYSTEM_SENSITIVE_PATHS = [
    '/etc/shadow',
    '/etc/gshadow',
    '/etc/sudoers',
    '/etc/sudoers.d',
    '/etc/master.passwd',
    '/private/etc/sudoers',
    '/private/etc/sudoers.d',
    '/private/etc/master.passwd',
    '/System/Library/Keychains',
];
const WIN32_SYSTEM_SENSITIVE_SUFFIXES = [
    '\\windows\\system32\\config\\sam',
    '\\windows\\system32\\config\\security',
    '\\windows\\system32\\config\\system',
];
export function isSensitiveBlockedPath(targetPath, options) {
    const platform = options?.platform ?? process.platform;
    const p = pathModuleFor(platform);
    const homes = [options?.homedir ?? os.homedir(), ...(options?.extraHomedirs ?? [])].filter((h) => Boolean(h?.trim()));
    for (const home of homes) {
        for (const rel of HOME_SENSITIVE_REL_PATHS) {
            const sensitiveTarget = p.join(home, ...rel.split('/'));
            if (isWithinRootCaseFolded(targetPath, sensitiveTarget, platform)) {
                return true;
            }
        }
    }
    const dataRoots = new Set();
    const customDataDir = (options?.env ?? process.env).MINIMAX_DATA_DIR?.trim();
    if (customDataDir)
        dataRoots.add(p.resolve(customDataDir));
    for (const rawCompute of [options?.computeDataDir, ...(options?.extraComputeDataDirs ?? [])]) {
        if (!rawCompute?.trim())
            continue;
        const absCompute = p.resolve(cleanTargetForPlatform(rawCompute.trim(), platform));
        if (p.basename(absCompute).toLowerCase() === 'compute') {
            dataRoots.add(p.dirname(absCompute));
        }
    }
    for (const absData of dataRoots) {
        if (isWithinRootCaseFolded(targetPath, p.join(absData, 'auth'), platform) ||
            isWithinRootCaseFolded(targetPath, p.join(absData, 'compute-connector'), platform)) {
            return true;
        }
    }
    if (platform === 'win32') {
        const norm = normalizeCaseFolded(targetPath, 'win32');
        return WIN32_SYSTEM_SENSITIVE_SUFFIXES.some((suffix) => norm.endsWith(suffix) || norm.includes(`${suffix}\\`));
    }
    for (const sysPath of POSIX_SYSTEM_SENSITIVE_PATHS) {
        if (isWithinRootCaseFolded(targetPath, sysPath, platform)) {
            return true;
        }
    }
    return false;
}
function isProtectedMutationRoot(targetPath, options) {
    const platform = options?.platform ?? process.platform;
    const p = pathModuleFor(platform);
    const norm = normalizeCaseFolded(targetPath, platform);
    const parsed = p.parse(norm);
    if (norm === normalizeCaseFolded(parsed.root, platform))
        return true;
    const home = options?.homedir ?? os.homedir();
    if (home && norm === normalizeCaseFolded(home, platform))
        return true;
    if (platform === 'win32') {
        const winRoots = ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\Users'];
        return winRoots.some((r) => norm === normalizeCaseFolded(r, 'win32'));
    }
    const posixRoots = [
        '/System',
        '/etc',
        '/private/etc',
        '/usr',
        '/bin',
        '/sbin',
        '/var',
        '/Users',
        '/home',
    ];
    return posixRoots.some((r) => norm === normalizeCaseFolded(r, platform));
}
const MCODE_TOOLS_NODE_MAP_FILENAME = 'mcode-tools-node-map.json';
export function isReadOnlyMcodeToolsNodeMapPath(targetPath, options) {
    const platform = options?.platform ?? process.platform;
    const p = pathModuleFor(platform);
    const normTarget = normalizeCaseFolded(targetPath, platform);
    const candidates = [];
    for (const home of [options?.homedir ?? os.homedir(), ...(options?.extraHomedirs ?? [])]) {
        if (home?.trim()) {
            candidates.push(p.join(home, '.minimax', MCODE_TOOLS_NODE_MAP_FILENAME));
        }
    }
    const customDataDir = (options?.env ?? process.env).MINIMAX_DATA_DIR?.trim();
    if (customDataDir) {
        candidates.push(p.join(p.resolve(customDataDir), MCODE_TOOLS_NODE_MAP_FILENAME));
    }
    for (const rawCompute of [options?.computeDataDir, ...(options?.extraComputeDataDirs ?? [])]) {
        if (!rawCompute?.trim())
            continue;
        const absCompute = p.resolve(cleanTargetForPlatform(rawCompute.trim(), platform));
        if (p.basename(absCompute).toLowerCase() === 'compute') {
            candidates.push(p.join(p.dirname(absCompute), MCODE_TOOLS_NODE_MAP_FILENAME));
        }
    }
    return candidates.some((c) => normalizeCaseFolded(c, platform) === normTarget);
}
function assertNotSensitive(targetPath, rawInput, options) {
    if (isSensitiveBlockedPath(targetPath, options)) {
        throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `access to protected credential or system path is blocked: "${rawInput}"`);
    }
}
async function resolveRealCleaned(target, platform, realpathFn) {
    const resolved = await realpathFn(target);
    return cleanTargetForPlatform(resolved, platform);
}
async function resolveRealWithMissingSuffix(absTarget, platform, realpathFn) {
    const p = pathModuleFor(platform);
    let probe = absTarget;
    const missing = [];
    while (true) {
        try {
            const realProbe = await resolveRealCleaned(probe, platform, realpathFn);
            return missing.length > 0 ? p.join(realProbe, ...missing.reverse()) : realProbe;
        }
        catch (err) {
            if (err?.code !== 'ENOENT')
                return absTarget;
            const parent = p.dirname(probe);
            if (parent === probe)
                return absTarget;
            missing.push(p.basename(probe));
            probe = parent;
        }
    }
}
export async function resolveFencedPath(inputPath, workspaceRoot, options) {
    if (!inputPath || typeof inputPath !== 'string' || inputPath.includes('\0')) {
        throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, 'invalid empty or null-byte path');
    }
    const platform = options?.platform ?? process.platform;
    const p = pathModuleFor(platform);
    const realpathFn = options?.realpathImpl ?? realpath;
    const lstatFn = options?.lstatImpl ?? lstat;
    const cleanedInput = cleanTargetForPlatform(inputPath, platform);
    const { expandedPath, targetsComputeDataRoot } = expandConnectorInputPath(cleanedInput, {
        homedir: options?.homedir,
        computeDataDir: options?.computeDataDir,
        platform,
    });
    const absWorkspace = p.resolve(cleanTargetForPlatform(workspaceRoot, platform));
    const realWorkspaceRoot = await resolveRealWithMissingSuffix(absWorkspace, platform, realpathFn);
    const absComputeData = options?.computeDataDir?.trim()
        ? p.resolve(cleanTargetForPlatform(options.computeDataDir.trim(), platform))
        : undefined;
    const realComputeDataRoot = absComputeData
        ? await resolveRealWithMissingSuffix(absComputeData, platform, realpathFn)
        : undefined;
    const cleanedExpanded = cleanTargetForPlatform(expandedPath, platform);
    const isExplicitAbsolute = p.isAbsolute(cleanedExpanded);
    const candidate = isExplicitAbsolute
        ? p.resolve(cleanedExpanded)
        : p.resolve(realWorkspaceRoot, cleanedExpanded);
    const rawHome = (options?.homedir ?? os.homedir())?.trim();
    const realHome = rawHome
        ? await resolveRealWithMissingSuffix(p.resolve(cleanTargetForPlatform(rawHome, platform)), platform, realpathFn)
        : undefined;
    const sensOpts = {
        homedir: options?.homedir,
        ...(realHome ? { extraHomedirs: [realHome] } : {}),
        platform,
        ...(realComputeDataRoot ? { computeDataDir: realComputeDataRoot } : {}),
        ...(absComputeData ? { extraComputeDataDirs: [absComputeData] } : {}),
    };
    assertNotSensitive(candidate, inputPath, sensOpts);
    const assertNodeMapReadOnly = (target) => {
        if (options?.accessMode !== 'read' && isReadOnlyMcodeToolsNodeMapPath(target, sensOpts)) {
            throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `mutation of read-only mcode-tools node map is blocked: "${inputPath}"`);
        }
    };
    assertNodeMapReadOnly(candidate);
    const targetsReadOnlyNodeMap = isReadOnlyMcodeToolsNodeMapPath(candidate, sensOpts);
    const isAllowedReadOnlyNodeMap = options?.accessMode === 'read' && targetsReadOnlyNodeMap;
    const inLexicalWorkspace = isWithinRoot(candidate, absWorkspace, platform) ||
        isWithinRoot(candidate, realWorkspaceRoot, platform);
    const inLexicalComputeData = Boolean(absComputeData &&
        realComputeDataRoot &&
        (isWithinRoot(candidate, absComputeData, platform) ||
            isWithinRoot(candidate, realComputeDataRoot, platform)));
    const requireWorkspaceContainment = !isAllowedReadOnlyNodeMap &&
        !inLexicalComputeData &&
        (!isExplicitAbsolute || inLexicalWorkspace || options?.strictWorkspaceOnly === true);
    if (requireWorkspaceContainment && !inLexicalWorkspace) {
        throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `path "${inputPath}" escapes workspace root "${workspaceRoot}"`);
    }
    const checkDisallowedMutationRoot = (target) => {
        assertNodeMapReadOnly(target);
        if (!options?.mustNotBeRoot)
            return;
        if (normalizeForComparison(target, platform) ===
            normalizeForComparison(realWorkspaceRoot, platform) ||
            (realComputeDataRoot !== undefined &&
                normalizeForComparison(target, platform) ===
                    normalizeForComparison(realComputeDataRoot, platform)) ||
            isProtectedMutationRoot(target, { homedir: options?.homedir, platform })) {
            throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, 'operation cannot target workspace, compute data, home, or system root itself');
        }
    };
    let probe = candidate;
    const suffixSegments = [];
    while (true) {
        try {
            const lst = await lstatFn(probe);
            const isConfiguredRootItself = normalizeForComparison(probe, platform) === normalizeForComparison(absWorkspace, platform) ||
                (absComputeData !== undefined &&
                    normalizeForComparison(probe, platform) ===
                        normalizeForComparison(absComputeData, platform));
            if (options?.preserveLeafSymlink &&
                !targetsReadOnlyNodeMap &&
                !isConfiguredRootItself &&
                suffixSegments.length === 0 &&
                lst.isSymbolicLink()) {
                const realParent = await resolveRealCleaned(p.dirname(probe), platform, realpathFn);
                const leafLinkPath = p.join(realParent, p.basename(probe));
                assertNotSensitive(leafLinkPath, inputPath, sensOpts);
                if (requireWorkspaceContainment &&
                    !isWithinRoot(leafLinkPath, realWorkspaceRoot, platform)) {
                    throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `symlink parent escapes workspace root: "${inputPath}"`);
                }
                if (inLexicalComputeData &&
                    realComputeDataRoot &&
                    !isWithinRoot(leafLinkPath, realComputeDataRoot, platform)) {
                    throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `symlink parent escapes compute data root: "${inputPath}"`);
                }
                checkDisallowedMutationRoot(leafLinkPath);
                return {
                    resolvedPath: leafLinkPath,
                    realWorkspaceRoot,
                    ...(realComputeDataRoot ? { realComputeDataRoot } : {}),
                    ...(targetsComputeDataRoot ? { targetsComputeDataRoot: true } : {}),
                };
            }
            const realProbe = await resolveRealCleaned(probe, platform, realpathFn);
            const reconstructed = suffixSegments.length > 0
                ? p.join(realProbe, ...[...suffixSegments].reverse())
                : realProbe;
            assertNotSensitive(reconstructed, inputPath, sensOpts);
            if (requireWorkspaceContainment &&
                !isWithinRoot(reconstructed, realWorkspaceRoot, platform)) {
                throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `symlink target escapes workspace root: "${inputPath}"`);
            }
            if (inLexicalComputeData &&
                realComputeDataRoot &&
                !isWithinRoot(reconstructed, realComputeDataRoot, platform)) {
                throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `symlink target escapes compute data root: "${inputPath}"`);
            }
            if (targetsReadOnlyNodeMap &&
                !isReadOnlyMcodeToolsNodeMapPath(reconstructed, sensOpts) &&
                !isWithinRoot(reconstructed, realWorkspaceRoot, platform) &&
                !(realComputeDataRoot && isWithinRoot(reconstructed, realComputeDataRoot, platform))) {
                throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `symlink target escapes read-only node map path: "${inputPath}"`);
            }
            checkDisallowedMutationRoot(reconstructed);
            return {
                resolvedPath: reconstructed,
                realWorkspaceRoot,
                ...(realComputeDataRoot ? { realComputeDataRoot } : {}),
                ...(targetsComputeDataRoot ? { targetsComputeDataRoot: true } : {}),
            };
        }
        catch (err) {
            if (err instanceof ConnectorRpcError)
                throw err;
            const code = err?.code;
            if (code !== 'ENOENT') {
                throw new ConnectorRpcError(SC_ERROR_CODES.PATH_REJECTED, `failed to inspect path "${inputPath}": ${err.message}`);
            }
            const parent = p.dirname(probe);
            if (parent === probe)
                break;
            suffixSegments.push(p.basename(probe));
            probe = parent;
        }
    }
    checkDisallowedMutationRoot(candidate);
    return {
        resolvedPath: candidate,
        realWorkspaceRoot,
        ...(realComputeDataRoot ? { realComputeDataRoot } : {}),
        ...(targetsComputeDataRoot ? { targetsComputeDataRoot: true } : {}),
    };
}
//# sourceMappingURL=path-guard.js.map