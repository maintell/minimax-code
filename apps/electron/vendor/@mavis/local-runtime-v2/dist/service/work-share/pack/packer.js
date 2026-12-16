import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { TEMPLATE_SUFFIXES } from '@mavis/permission';
import { scanFileForSecrets } from '@mavis/shared/work-share';
import { WorkSharePackDiagnosticCode, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { computePluginContentDigest, PluginPackageContractError, } from '../../plugin-system/index.js';
import { normalizedShareMode, writeShareArchive } from './archive.js';
/** Never packed: dependency trees, VCS metadata, local secrets and Finder metadata. */
const EXCLUDED_SEGMENTS = {
    node_modules: true,
    '.git': true,
    '.env': true,
    '.DS_Store': true,
};
/** Skills come from arbitrary folders and zip extractions; also drop macOS resource forks. */
const SKILL_EXCLUDED_SEGMENTS = { ...EXCLUDED_SEGMENTS, __MACOSX: true };
const SCRIPT_EXTENSIONS = {
    '.sh': true,
    '.bash': true,
    '.zsh': true,
    '.fish': true,
    '.py': true,
    '.js': true,
    '.mjs': true,
    '.cjs': true,
    '.ts': true,
    '.mts': true,
    '.cts': true,
    '.rb': true,
    '.pl': true,
    '.php': true,
    '.lua': true,
    '.ps1': true,
    '.bat': true,
    '.cmd': true,
    '.exe': true,
    '.applescript': true,
};
/**
 * `.env.*` holds local secrets too; committed templates stay in the package. The
 * template list is the one tool permissions use (`isEnvFile`), compared case-insensitively.
 */
function isLocalEnvSegment(segment) {
    return segment.startsWith('.env.') && !TEMPLATE_SUFFIXES.includes(segment.slice(5).toLowerCase());
}
export function isExcludedPluginPath(relativePath) {
    return relativePath
        .split('/')
        .some((segment) => EXCLUDED_SEGMENTS[segment] === true || isLocalEnvSegment(segment));
}
export function isExcludedSkillPath(relativePath) {
    return relativePath
        .split('/')
        .some((segment) => SKILL_EXCLUDED_SEGMENTS[segment] === true || isLocalEnvSegment(segment));
}
/** Script-like extension or any execute bit; drives the consent page and summary. */
export function isScriptFile(relativePath, mode) {
    return ((mode & 0o111) !== 0 || SCRIPT_EXTENSIONS[path.extname(relativePath).toLowerCase()] === true);
}
/** A work that cannot be packed; surfaced as a PackShareWork diagnostic, not an HTTP error. */
export class WorkSharePackFailure extends Error {
    diagnostic;
    constructor(diagnostic) {
        super(diagnostic.message);
        this.diagnostic = diagnostic;
        this.name = 'WorkSharePackFailure';
    }
}
export function packFailure(code, message, filePath) {
    return new WorkSharePackFailure({ code, message, ...(filePath ? { path: filePath } : {}) });
}
const LIMIT_CODES = {
    TOO_MANY_ENTRIES: true,
    TOO_MANY_FILES: true,
    FILE_TOO_LARGE: true,
    TOTAL_SIZE_LIMIT: true,
    PATH_TOO_DEEP: true,
    PATH_TOO_LONG: true,
    SEGMENT_TOO_LONG: true,
};
const LINK_CODES = {
    SYMLINK_NOT_ALLOWED: true,
    HARDLINK_NOT_ALLOWED: true,
    SPECIAL_ENTRY_NOT_ALLOWED: true,
};
/** Translates package-contract and filesystem failures into stable pack diagnostics. */
export function toPackDiagnostic(error) {
    if (error instanceof WorkSharePackFailure)
        return error.diagnostic;
    if (error instanceof PluginPackageContractError) {
        return { code: contractDiagnosticCode(error.code), message: `${error.code}: ${error.detail}` };
    }
    return {
        code: WorkSharePackDiagnosticCode.UNREADABLE,
        message: error instanceof Error ? error.message : 'work could not be read',
    };
}
/**
 * Maps a local scan failure for a Plugin directory to the pack diagnostic the user
 * can act on (for example a symlink inside the Plugin), instead of "not shareable".
 */
export function scanDiagnosticCode(code) {
    if (LIMIT_CODES[code])
        return WorkSharePackDiagnosticCode.LIMIT_EXCEEDED;
    if (LINK_CODES[code])
        return WorkSharePackDiagnosticCode.SYMLINK_REJECTED;
    return WorkSharePackDiagnosticCode.UNREADABLE;
}
function contractDiagnosticCode(code) {
    if (LIMIT_CODES[code])
        return WorkSharePackDiagnosticCode.LIMIT_EXCEEDED;
    if (LINK_CODES[code])
        return WorkSharePackDiagnosticCode.SYMLINK_REJECTED;
    if (code === 'FILE_CHANGED_DURING_READ')
        return WorkSharePackDiagnosticCode.UNREADABLE;
    return WorkSharePackDiagnosticCode.INVALID_PATH;
}
/** Shell scripts a Plugin or Skill commonly invokes directly, e.g. from a hook command. */
const POSIX_SHELL_EXTENSIONS = {
    '.sh': true,
    '.bash': true,
    '.zsh': true,
    '.fish': true,
};
/**
 * Archive mode for one packed file. Windows reports no execute bits, so a share packed
 * there would install every script as 0644 on macOS / Linux; shell scripts and files
 * with a shebang are marked executable instead. Elsewhere the real execute bit wins.
 */
function shareFileMode(relativePath, statMode, content, platform = process.platform) {
    if (platform !== 'win32')
        return normalizedShareMode(statMode);
    const shellScript = POSIX_SHELL_EXTENSIONS[path.extname(relativePath).toLowerCase()] === true;
    const shebang = content.length >= 2 && content[0] === 0x23 && content[1] === 0x21;
    return shellScript || shebang ? 0o755 : 0o644;
}
/** Reads raw bytes and the normalized mode of each collected regular file. */
export async function readPackageFiles(root, entries, platform = process.platform) {
    const files = [];
    for (const entry of entries) {
        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
        const handle = await open(path.join(root, ...entry.path.split('/')), flags);
        try {
            const stat = await handle.stat();
            const content = await handle.readFile();
            if (!stat.isFile() || content.length !== entry.declaredSize || stat.nlink > 1) {
                throw packFailure(WorkSharePackDiagnosticCode.UNREADABLE, `${entry.path} changed while packing`, entry.path);
            }
            files.push({
                path: entry.path,
                content,
                mode: shareFileMode(entry.path, stat.mode, content, platform),
                modifiedAtMs: Math.max(0, Math.floor(stat.mtimeMs)),
            });
        }
        finally {
            await handle.close();
        }
    }
    return files;
}
/** Deterministic archive, `sha256-tree-v1` content digest and the full secret scan. */
export async function buildSharePackage(files) {
    const digest = computePluginContentDigest(files.map((file) => ({ path: file.path, kind: 'file', content: file.content })), { pathPolicy: 'agent-plugin', enforceWindowsNames: true });
    const archive = await writeShareArchive(files);
    return {
        archive,
        archiveSha256: createHash('sha256').update(archive).digest('hex'),
        contentDigest: digest.contentDigest,
        secretHits: files.flatMap((file) => scanFileForSecrets(file.path, file.content)),
    };
}
//# sourceMappingURL=packer.js.map