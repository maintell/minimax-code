import { realpath } from 'node:fs/promises';
import { WORK_SHARE_SUMMARY_SCHEMA, WORK_SHARE_SUMMARY_JSON_MAX_BYTES, normalizeWorkShareAuthor, } from '@mavis/shared/work-share';
import { WorkSharePackDiagnosticCode } from '@mavis/thrift-gen/generated/desktop-service/types';
import { collectPluginPackageFiles, parseSkillFrontmatter, PluginReaderError, } from '../../plugin-system/index.js';
import { SKILL_MARKDOWN_MAX_BYTES, SKILL_NAME_PATTERN, SKILL_PACKAGE_MAX_BYTES, } from '../../skill/index.js';
import { contentUpdatedAt } from './archive.js';
import { isExcludedSkillPath, isScriptFile, packFailure, readPackageFiles } from './packer.js';
const SKILL_MARKDOWN = 'SKILL.md';
// Leave room for the file list under the cloud's 256 KiB summary limit.
const SKILL_PREVIEW_JSON_MAX_BYTES = 64 * 1024;
/**
 * Reads a Skill directory for sharing. The directory itself may be a symlink and is
 * resolved once; inside it every entry is lstat'ed and any symlink is rejected, so
 * no byte outside the resolved directory is read.
 */
export async function readSkillDirectoryForShare(entry) {
    if (!SKILL_NAME_PATTERN.test(entry.name)) {
        throw packFailure(WorkSharePackDiagnosticCode.INVALID_SKILL, `Skill name ${JSON.stringify(entry.name)} is not shareable`);
    }
    const root = await realpath(entry.skillDir);
    const collected = await collectPluginPackageFiles(root, {
        pathPolicy: 'agent-plugin',
        enforceWindowsNames: true,
        skip: isExcludedSkillPath,
    });
    const files = await readPackageFiles(root, collected);
    const identity = readSkillPackageIdentity(files);
    if (identity.name !== entry.name) {
        throw packFailure(WorkSharePackDiagnosticCode.INVALID_SKILL, `SKILL.md name ${JSON.stringify(identity.name)} does not match Skill ${JSON.stringify(entry.name)}`, SKILL_MARKDOWN);
    }
    return { name: entry.name, files, summary: skillSummary(entry, files) };
}
/**
 * Validates a Skill package (single root `SKILL.md` within the size limits, no NUL
 * byte, valid frontmatter `name`) and returns its frontmatter identity. Pack and
 * install apply the same rule as archon_server.
 */
export function readSkillPackageIdentity(files) {
    const content = readSkillMarkdown(files);
    let frontmatter;
    try {
        frontmatter = parseSkillFrontmatter(content.toString('utf8'), SKILL_MARKDOWN);
    }
    catch (error) {
        if (error instanceof PluginReaderError) {
            throw packFailure(WorkSharePackDiagnosticCode.INVALID_SKILL, error.message, SKILL_MARKDOWN);
        }
        throw error;
    }
    const name = frontmatter.name;
    if (typeof name !== 'string' || !SKILL_NAME_PATTERN.test(name)) {
        throw packFailure(WorkSharePackDiagnosticCode.INVALID_SKILL, 'SKILL.md has no valid frontmatter name', SKILL_MARKDOWN);
    }
    const description = frontmatter.description;
    return { name, ...(typeof description === 'string' && description ? { description } : {}) };
}
/** The single root `SKILL.md` bytes, after the package size and NUL checks. */
function readSkillMarkdown(files) {
    const markdown = files.filter((file) => file.path === SKILL_MARKDOWN);
    if (markdown.length !== 1 || !markdown[0]) {
        throw packFailure(WorkSharePackDiagnosticCode.INVALID_SKILL, 'SKILL.md is missing');
    }
    const content = markdown[0].content;
    if (content.length > SKILL_MARKDOWN_MAX_BYTES) {
        throw packFailure(WorkSharePackDiagnosticCode.LIMIT_EXCEEDED, 'SKILL.md exceeds 1 MiB', SKILL_MARKDOWN);
    }
    const total = files.reduce((sum, file) => sum + file.content.length, 0);
    if (total > SKILL_PACKAGE_MAX_BYTES) {
        throw packFailure(WorkSharePackDiagnosticCode.LIMIT_EXCEEDED, 'Skill exceeds 10 MiB');
    }
    if (content.includes(0)) {
        throw packFailure(WorkSharePackDiagnosticCode.INVALID_SKILL, 'SKILL.md contains a NUL byte', SKILL_MARKDOWN);
    }
    return content;
}
const SKILL_VERSION_MAX_LENGTH = 64;
/**
 * Author / version declared by the Skill itself: top-level `author` / `version`
 * or the spec's free-form `metadata` map. Missing values stay missing; the share
 * card never substitutes the sharer's nickname or a made-up version.
 */
function readSkillAuthorAndVersion(markdown) {
    let frontmatter;
    try {
        frontmatter = parseSkillFrontmatter(markdown, SKILL_MARKDOWN);
    }
    catch {
        return {};
    }
    const metadata = asRecord(frontmatter.metadata);
    const author = normalizeWorkShareAuthor(frontmatter.author ?? metadata.author);
    const version = normalizeSkillVersion(frontmatter.version ?? metadata.version);
    return { ...(author ? { author } : {}), ...(version ? { version } : {}) };
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
}
function normalizeSkillVersion(value) {
    if (typeof value !== 'string' && typeof value !== 'number')
        return '';
    return [...String(value).trim()].slice(0, SKILL_VERSION_MAX_LENGTH).join('');
}
function skillSummary(entry, files) {
    const declared = readSkillAuthorAndVersion(readSkillMarkdown(files).toString('utf8'));
    const base = {
        schema: WORK_SHARE_SUMMARY_SCHEMA,
        kind: 'skill',
        name: entry.name,
        ...(entry.description ? { description: entry.description } : {}),
        ...declared,
        fileCount: files.length,
        totalBytes: files.reduce((total, file) => total + file.content.length, 0),
        ...contentUpdatedAt(files),
        files: files.map((file) => ({
            path: file.path,
            sizeBytes: file.content.length,
            isScript: isScriptFile(file.path, file.mode),
        })),
    };
    const markdown = readSkillMarkdown(files).toString('utf8');
    const points = [...markdown];
    const overhead = Buffer.byteLength(JSON.stringify({ ...base, skillMarkdown: '', skillMarkdownTruncated: true }), 'utf8');
    const budget = Math.max(0, Math.min(SKILL_PREVIEW_JSON_MAX_BYTES, WORK_SHARE_SUMMARY_JSON_MAX_BYTES - overhead));
    let low = 0;
    let high = points.length;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (Buffer.byteLength(JSON.stringify(points.slice(0, middle).join('')), 'utf8') - 2 <= budget)
            low = middle;
        else
            high = middle - 1;
    }
    // If the existing summary already fills the limit, don't make it fail merely by adding preview metadata.
    if (overhead > WORK_SHARE_SUMMARY_JSON_MAX_BYTES)
        return base;
    return {
        ...base,
        skillMarkdown: points.slice(0, low).join(''),
        skillMarkdownTruncated: low < points.length,
    };
}
//# sourceMappingURL=skill-pack.js.map