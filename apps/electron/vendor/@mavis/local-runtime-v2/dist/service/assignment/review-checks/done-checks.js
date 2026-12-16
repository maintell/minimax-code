/**
 * Typed completion criteria (S3): a criterion may carry a check the runtime can run by itself,
 * so Bunny spends its reading on what needs judgement and never re-derives what a machine knows.
 *
 * Prototype storage: the check rides inside the criterion string as a trailing
 * `⟦check:{json}⟧` mark, so `done_when_json` keeps its `string[]` shape and nothing migrates.
 * A production version stores checks in a column of their own.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
const MARK = /\s*⟦check:(\{.*\})⟧\s*$/u;
/**
 * The largest file a check reads, 32 MiB. Every text deliverable seen so far is far below it; a
 * larger file is not read into memory and its check is reported as not run, with its size,
 * so its criterion goes to judgement instead of failing.
 */
const MAX_CHECK_BYTES = 32 * 1024 * 1024;
function texts(value) {
    return (Array.isArray(value) &&
        value.length > 0 &&
        value.every((item) => typeof item === 'string' && item.trim().length > 0));
}
/** Whether a value is a well-formed check; anything else is treated as no check at all. */
function isDoneCheck(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const check = value;
    if (typeof check.file !== 'string' || !check.file.trim())
        return false;
    switch (check.kind) {
        case 'file_exists':
            return true;
        case 'contains':
        case 'heading':
            return texts(check.all);
        case 'not_contains':
            return texts(check.any);
        default:
            return false;
    }
}
/**
 * The stored form of a criterion: its text, then its check mark when it has one. The tool layer
 * writes the same form (agent-tools local-assignment-tools.ts `storedCriterion`).
 * @internal Exported only for focused tests.
 */
export function encodeCriterion(text, check) {
    const trimmed = text.trim();
    return check ? `${trimmed} ⟦check:${JSON.stringify(check)}⟧` : trimmed;
}
/** A stored criterion read back; a malformed mark leaves the whole string as plain text. */
export function parseCriterion(raw) {
    const match = MARK.exec(raw);
    if (!match?.[1])
        return { text: raw.trim() };
    try {
        const check = JSON.parse(match[1]);
        if (isDoneCheck(check))
            return { text: raw.slice(0, match.index).trim(), check };
    }
    catch {
        // Not a mark this runtime wrote: keep the text as the user's own words.
    }
    return { text: raw.trim() };
}
/** The criterion as people read it, without its check mark. */
export function criterionText(raw) {
    return parseCriterion(raw).text;
}
/**
 * The delivered path a check's `file` names: the same path, a path ending in it, or the only
 * delivered file with that base name. Undefined when none or more than one matches.
 * @internal Exported only for focused tests.
 */
export function matchDeliverable(file, delivered) {
    const name = file.trim().replace(/\\/g, '/');
    const exact = delivered.find((path) => path.replace(/\\/g, '/') === name);
    if (exact)
        return exact;
    const suffix = delivered.filter((path) => path.replace(/\\/g, '/').endsWith(`/${name}`));
    if (suffix.length === 1)
        return suffix[0];
    const named = delivered.filter((path) => basename(path) === basename(name));
    return named.length === 1 ? named[0] : undefined;
}
function errorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
}
/** A reader for one task's deliveries: relative paths resolve against its workspace. */
export function deliverableReader(workspaceDir) {
    return async (path) => {
        const file = isAbsolute(path) ? path : resolve(workspaceDir, path);
        try {
            const info = await stat(file);
            if (!info.isFile())
                return { unreadable: 'failed', error: 'not a regular file' };
            if (info.size > MAX_CHECK_BYTES)
                return { unreadable: 'too_large', bytes: info.size };
            return (await readFile(file)).toString('utf8');
        }
        catch (error) {
            const code = errorCode(error);
            if (code === 'ENOENT' || code === 'ENOTDIR')
                return undefined;
            return { unreadable: 'failed', error: code ?? String(error) };
        }
    };
}
/** File sizes for one task's deliveries, without reading them. */
export function deliverableSize(workspaceDir) {
    return async (path) => {
        try {
            const info = await stat(isAbsolute(path) ? path : resolve(workspaceDir, path));
            return info.isFile() ? info.size : undefined;
        }
        catch {
            return undefined;
        }
    };
}
function megabytes(bytes) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
/**
 * Why a check could not run, in the user's language: the file was never delivered, is no longer
 * on disk, is too large to read, or failed to read. Each names its file.
 */
function uncheckedDetailEn(file, path, result) {
    if (path === undefined)
        return `${file} is not among the delivered files; machine check cannot run`;
    if (!result)
        return `Delivered file ${path} is no longer on disk; machine check cannot run`;
    if (result.unreadable === 'too_large')
        return `Delivered file ${path} is ${megabytes(result.bytes ?? 0)}, exceeding the machine check limit of ${megabytes(MAX_CHECK_BYTES)}; machine check not run`;
    return `Failed to read delivered file ${path} (${result.error ?? 'unknown error'}); machine check cannot run`;
}
function uncheckedDetail(file, path, result) {
    if (isBunnyEnglishLocale())
        return uncheckedDetailEn(file, path, result);
    if (path === undefined)
        return `交付文件里没有 ${file}，无法机器检查`;
    if (!result)
        return `交付文件 ${path} 已不在磁盘上，无法机器检查`;
    if (result.unreadable === 'too_large')
        return `交付文件 ${path} 有 ${megabytes(result.bytes ?? 0)}，超过机器检查上限 ${megabytes(MAX_CHECK_BYTES)}，未做机器检查`;
    return `读取交付文件 ${path} 失败（${result.error ?? '未知错误'}），无法机器检查`;
}
function headings(text) {
    return text
        .split(/\r?\n/u)
        .map((line) => /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line)?.[1])
        .filter((line) => line !== undefined);
}
function formatOutcomeItems(items, zhPrefix, enPrefix) {
    if (!items.length)
        return '';
    const en = isBunnyEnglishLocale();
    return `${en ? enPrefix : zhPrefix}${items.join(en ? ', ' : '、')}`;
}
function outcome(check, content) {
    switch (check.kind) {
        case 'file_exists':
            return '';
        case 'contains':
            return formatOutcomeItems(check.all.filter((needle) => !content.includes(needle)), '缺少：', 'Missing: ');
        case 'not_contains':
            return formatOutcomeItems(check.any.filter((needle) => content.includes(needle)), '不应出现：', 'Must not appear: ');
        case 'heading': {
            const titles = headings(content);
            return formatOutcomeItems(check.all.filter((needle) => !titles.some((title) => title.includes(needle))), '缺少标题：', 'Missing heading: ');
        }
    }
}
/** A check that ran and found the files short of the criterion. */
export function failedCheck(result) {
    return !result.passed && !result.unchecked;
}
/** Runs every typed criterion against the delivered files; plain criteria are skipped. */
export async function runDoneChecks(criteria, delivered, read) {
    const results = [];
    for (const raw of criteria) {
        const { text, check } = parseCriterion(raw);
        if (!check)
            continue;
        const path = matchDeliverable(check.file, delivered);
        const content = path === undefined ? undefined : await read(path);
        // A file too large to read still exists: that is all `file_exists` asks.
        if (check.kind === 'file_exists' && content !== undefined) {
            results.push({ criterion: text, check, passed: true, detail: '' });
            continue;
        }
        if (typeof content !== 'string') {
            const detail = uncheckedDetail(check.file, path, content);
            results.push({ criterion: text, check, passed: false, unchecked: true, detail });
            continue;
        }
        const detail = outcome(check, content);
        results.push({ criterion: text, check, passed: detail === '', detail });
    }
    return results;
}
//# sourceMappingURL=done-checks.js.map