import { parseBunnyItemBrief } from '@mavis/shared/bunny-item-brief';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { replaceFileAtomically } from '../../../../infra/file/jsonl.js';
import { ArtifactCatalogError } from './errors.js';
import { resolveSpaceContextSummaryTag, spaceContextConflict, spaceContextLockedSectionChanged, spaceContextRevisionEcho, spaceContextTidyDidNotShrink, spaceContextTooLong, } from '../../../coordinator-text/index.js';
/**
 * `context.md`: what a space is about and where it stands, next to its files.
 *
 * - `<goal>` mirrors the space's goal in the database (D2). The database is the source; the
 *   block is rewritten whenever the goal changes and is never read back.
 * - `<summary>` is Bunny's: where the space stands now and what the user could say next (最新进展
 *   and 推进建议, the two sections the panel shows), then conventions, settled decisions, Bunny's
 *   progress log, open questions and next steps. Only Bunny writes it (task sessions read it); the
 *   user may edit the file directly, so a write carries the revision it was based on and a stale
 *   revision is a conflict.
 *
 * A space without `context.md` reads as empty. Reading never creates or changes a file.
 */
export const SPACE_CONTEXT_FILE = 'context.md';
/** Where a tidy moves the summary it replaces, oldest block first. */
export const SPACE_CONTEXT_ARCHIVE_FILE = 'context-archive.md';
/**
 * The summary a write may still grow to, and the point past which it is marked for a tidy.
 *
 * A write is refused only above `LIMIT`; between the soft limit and it the space is tidied in
 * the background, so Bunny is never stopped from recording what it just learned.
 */
export function extractChangedByokPanelBriefFields(previousSummary, nextSummary) {
    const before = parseBunnyItemBrief(previousSummary);
    const after = parseBunnyItemBrief(nextSummary);
    const fields = [];
    if (after.progress && after.progress !== before.progress) {
        fields.push({ text: after.progress, label: 'context.md 最新进展' });
    }
    for (const [index, text] of after.suggestions.entries()) {
        if (text !== before.suggestions[index]) {
            fields.push({ text, label: `context.md 推进建议第 ${index + 1} 条` });
        }
    }
    return fields;
}
export const SPACE_CONTEXT_SUMMARY_LIMIT = 32000;
export const SPACE_CONTEXT_SUMMARY_SOFT_LIMIT = 12000;
/**
 * The sections a tidy may never change: what the user sees on the panel, standing rules and
 * questions still awaiting an answer.
 */
export const SPACE_CONTEXT_LOCKED_SECTIONS = ['最新进展', '推进建议', '约定', '待定问题'];
export const SPACE_CONTEXT_LOCKED_SECTIONS_EN = [
    'Latest Progress',
    'Suggested Next Steps',
    'Conventions',
    'Open Questions',
];
export const ALL_SPACE_CONTEXT_LOCKED_SECTIONS = [
    ...SPACE_CONTEXT_LOCKED_SECTIONS,
    ...SPACE_CONTEXT_LOCKED_SECTIONS_EN,
    'Latest progress',
    'Next suggestions',
    'Agreements',
];
/**
 * How much of the current text a conflict carries back.
 *
 * The hard limit, not the soft one. A summary between the soft limit and the hard limit is a
 * legal summary that only a background tidy wants to shrink, so cutting the conflict payload
 * at the soft limit would hand back a prefix the caller can still write whole — and silently
 * drop everything past the cut, on summaries the system itself produces. Cutting at the hard
 * limit leaves that reachable only for a file a hand edit pushed past what any write could
 * produce.
 */
const SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT = SPACE_CONTEXT_SUMMARY_LIMIT;
/** The recommended `<summary>` sections, in order. Not enforced. */
export const SPACE_CONTEXT_SECTIONS = [
    '最新进展',
    '推进建议',
    '约定',
    '已定事项',
    '进展',
    '待定问题',
    '下一步',
];
export const SPACE_CONTEXT_SECTIONS_EN = [
    'Latest Progress',
    'Suggested Next Steps',
    'Conventions',
    'Decisions',
    'Progress',
    'Open Questions',
    'Next Steps',
];
export class SpaceContextConflictError extends ArtifactCatalogError {
    code = 'SPACE_CONTEXT_CONFLICT';
    /** The revision that is current. */
    revision;
    /**
     * Model-facing details; the mavis tool prints them as `error.details`. The text the write
     * would have replaced travels with the current revision, so one more write finishes the
     * change. The write itself still stops at the revision check: a stale revision overwrites
     * nothing.
     */
    modelDetails;
    constructor(input) {
        super(spaceContextConflict(input.providedRevision, input.current.revision), 409);
        const carried = conflictContent(input.current.summary, input.sections);
        this.revision = input.current.revision;
        this.modelDetails = {
            provided_revision: spaceContextRevisionEcho(input.providedRevision),
            current_revision: input.current.revision,
            ...carried.details,
            current_content_truncated: carried.truncated,
            next_step: conflictNextStep(input.sections, carried.truncated),
        };
    }
}
/**
 * The current text a conflict carries back: the whole summary, or only the sections the write
 * tried to change, cut at the conflict limit. A section write replaces whole sections, so the
 * rest of the summary is not what its caller has to merge.
 */
function conflictContent(summary, headings) {
    if (!headings) {
        const truncated = summary.length > SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT;
        return {
            details: {
                current_summary: truncated
                    ? summary.slice(0, SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT)
                    : summary,
            },
            truncated,
        };
    }
    const lines = summary.replace(/\r\n/g, '\n').split('\n');
    const carried = [];
    let used = 0;
    for (const raw of headings) {
        const heading = raw.trim();
        const content = collectMatchingSections(lines, sectionHeadingCandidates(heading)).join('\n\n');
        if (used + content.length > SPACE_CONTEXT_CONFLICT_SUMMARY_LIMIT)
            return { details: { current_sections: carried }, truncated: true };
        used += content.length;
        carried.push({ heading, content });
    }
    return { details: { current_sections: carried }, truncated: false };
}
/** What the caller should do with what came back. */
function conflictNextStep(headings, truncated) {
    if (isBunnyEnglishLocale()) {
        const merge = headings
            ? 'Merge the changes in `current_sections` into the `sections` you want to write'
            : 'Merge the changes in `current_summary` into the `summary` you want to write';
        const step = `${merge}, then write again with \`current_revision\`; nothing was written this time, so do not resend as-is.`;
        return truncated
            ? `The returned content was truncated at the limit; call bunny_task_space_context_read first to read the full content. ${step}`
            : step;
    }
    const merge = headings
        ? '把 current_sections 里这几节的改动并进你要写的 sections'
        : '把 current_summary 里的改动并进你要写的 summary';
    const step = `${merge}，用 current_revision 再写一次；这次没有写入，不要原样重发。`;
    return truncated
        ? `回传的内容到上限被截断，先 bunny_task_space_context_read 读完整内容；${step}`
        : step;
}
export function spaceContextRevision(summary) {
    return createHash('sha256').update(summary).digest('hex').slice(0, 12);
}
/**
 * The `<summary>` of a context.md text; a file without the tags is all summary.
 */
export function parseSpaceContext(text) {
    const goalEnd = text.lastIndexOf('</goal>');
    const start = text.indexOf('<summary>', goalEnd < 0 ? 0 : goalEnd);
    const end = text.lastIndexOf('</summary>');
    if (start >= 0 && end > start)
        return trimBlock(text.slice(start + '<summary>'.length, end));
    const goalStart = text.indexOf('<goal>');
    const withoutGoal = goalStart >= 0 && goalEnd > goalStart
        ? `${text.slice(0, goalStart)}${text.slice(goalEnd + '</goal>'.length)}`
        : text;
    return trimBlock(withoutGoal.replace(/^\s*<!--[\s\S]*?-->/, ''));
}
/** A tag's content without the blank lines and indentation around it. */
function trimBlock(text) {
    return text.trim();
}
/** @internal Exported only for focused tests. */
export function renderSpaceContext(goal, summary, locale) {
    const comment = isBunnyEnglishLocale(locale)
        ? '<!-- Goal is synced from item settings by the system; do not edit manually. Summary is maintained by Bunny. -->'
        : '<!-- 目标由系统从事项设置同步写出，不要手改；现状（summary）由 Bunny 维护。 -->';
    return [
        comment,
        '<goal>',
        ...(goal.trim() ? [goal.trim()] : []),
        '</goal>',
        '',
        '<summary>',
        ...(summary.trim() ? [summary.trim()] : []),
        '</summary>',
        '',
    ].join('\n');
}
/**
 * The summary a new space starts with: the recommended sections, empty.
 * @internal Exported only for focused tests.
 */
export function spaceContextSkeleton(locale) {
    const headings = isBunnyEnglishLocale(locale)
        ? SPACE_CONTEXT_SECTIONS_EN
        : SPACE_CONTEXT_SECTIONS;
    return headings.map((heading) => `## ${heading}`).join('\n\n');
}
export function readSpaceContext(directory) {
    const file = path.join(directory, SPACE_CONTEXT_FILE);
    if (existsSync(file)) {
        const summary = parseSpaceContext(readFileSync(file, 'utf8'));
        return { summary, revision: spaceContextRevision(summary), source: 'context' };
    }
    return { summary: '', revision: spaceContextRevision(''), source: 'empty' };
}
export function validateSpaceContextSummary(summary) {
    if (summary.length > SPACE_CONTEXT_SUMMARY_LIMIT)
        throw new ArtifactCatalogError(spaceContextTooLong(summary.length, SPACE_CONTEXT_SUMMARY_LIMIT));
    if (summary.includes('</summary>'))
        throw new ArtifactCatalogError(resolveSpaceContextSummaryTag());
    return summary.trim();
}
/** Whether a summary is long enough that the background tidy should shrink it. */
export function spaceContextNeedsTidy(summary) {
    return summary.length > SPACE_CONTEXT_SUMMARY_SOFT_LIMIT;
}
/** What is on disk now; throws the conflict a stale `revision` gets. */
export function currentSpaceContext(directory, input) {
    const current = readSpaceContext(directory);
    if (current.revision !== input.revision)
        throw new SpaceContextConflictError({
            providedRevision: input.revision,
            current,
            ...(input.sections ? { sections: input.sections.map((section) => section.heading) } : {}),
        });
    return current;
}
/**
 * The summary a write would leave, checked: the whole new one, or the named sections merged
 * into `current`. Throws what the write itself would throw, so a caller can refuse a write
 * before anything leaves the process.
 */
export function nextSpaceContextSummary(current, input) {
    return validateSpaceContextSummary(input.sections ? mergeSpaceContextSections(current, input.sections) : input.summary);
}
/**
 * The checks a tidied summary must pass against the one it replaces: valid, every locked
 * section unchanged, and shorter. Returns the summary to write; throws what the write would.
 */
export function checkTidiedSpaceContext(current, candidate) {
    const summary = validateSpaceContextSummary(candidate);
    for (const heading of ALL_SPACE_CONTEXT_LOCKED_SECTIONS)
        if (spaceContextLockedSection(summary, heading) !== spaceContextLockedSection(current, heading))
            throw new ArtifactCatalogError(spaceContextLockedSectionChanged(heading));
    if (summary.length >= current.length)
        throw new ArtifactCatalogError(spaceContextTidyDidNotShrink(current.length, summary.length));
    return summary;
}
/**
 * Rewrites `<summary>` when `revision` is still current, keeping `<goal>` in step with the
 * database: the whole summary, or only the named sections merged into the current one. The
 * merged result passes the same checks as a whole summary. The caller serializes writes to
 * one space.
 */
export async function writeSpaceContext(directory, input) {
    const current = currentSpaceContext(directory, input);
    const summary = nextSpaceContextSummary(current.summary, input);
    await replaceFileAtomically(path.join(directory, SPACE_CONTEXT_FILE), renderSpaceContext(input.goal, summary));
    return {
        revision: spaceContextRevision(summary),
        changed: summary !== current.summary,
        summary,
    };
}
/**
 * Replaces a summary the tidy rewrote, after moving the summary it replaces into
 * `context-archive.md`. It refuses a stale revision like any write, a summary over the limit,
 * and any change to a locked section (what the panel shows, rules and open questions are Bunny's
 * to retire, not the tidy's). The caller serializes writes to one space.
 */
export async function writeTidiedSpaceContext(directory, input) {
    const current = readSpaceContext(directory);
    if (current.revision !== input.revision)
        throw new SpaceContextConflictError({ providedRevision: input.revision, current });
    const summary = checkTidiedSpaceContext(current.summary, input.summary);
    await appendSpaceContextArchive(directory, current.summary, input.nowMs);
    // The user may have edited the file by hand while the archive was written: their text wins.
    const latest = readSpaceContext(directory);
    if (latest.revision !== input.revision)
        throw new SpaceContextConflictError({ providedRevision: input.revision, current: latest });
    await replaceFileAtomically(path.join(directory, SPACE_CONTEXT_FILE), renderSpaceContext(input.goal, summary));
    return {
        revision: spaceContextRevision(summary),
        changed: summary !== current.summary,
        summary,
    };
}
/** Appends one replaced summary to the archive, oldest block first. */
async function appendSpaceContextArchive(directory, summary, nowMs) {
    const file = path.join(directory, SPACE_CONTEXT_ARCHIVE_FILE);
    const previous = existsSync(file) ? readFileSync(file, 'utf8').trimEnd() : '';
    const time = new Date(nowMs).toISOString();
    const block = isBunnyEnglishLocale()
        ? `## ${time} (${summary.length} chars)\n\n${summary}`
        : `## ${time}（${summary.length} 字符）\n\n${summary}`;
    await replaceFileAtomically(file, previous ? `${previous}\n\n${block}\n` : `${block}\n`);
}
const MARKDOWN_HEADING = /^(#{1,6})\s+\S/;
function headingLevel(line) {
    return MARKDOWN_HEADING.exec(line.trim())?.[1]?.length;
}
/**
 * Replaces each named section of a summary. A section runs from its heading line (matched as
 * the whole line, trimmed) to the next heading of the same or a higher level, so its
 * sub-sections go with it. Empty content removes the section; a heading not found is added
 * at the end. The two sections the panel shows (`## 最新进展`, `## 推进建议`) are the exception:
 * written, they always go to the top, in that order, before the first `## ` heading, so a
 * summary that predates them gets them at its start. Heading-like lines inside fenced or
 * indented code are not headings. Text outside the named sections stays as it is, except blank
 * lines where a section was cut out.
 * @internal Exported only for focused tests.
 */
export function mergeSpaceContextSections(summary, updates) {
    let lines = summary.trim() ? summary.replace(/\r\n/g, '\n').split('\n') : [];
    for (const update of updates) {
        const heading = update.heading.trim();
        const content = update.content.trim();
        const block = content ? [heading, '', ...content.split('\n')] : [];
        const candidates = sectionHeadingCandidates(heading);
        const slot = panelSectionSlot(heading);
        if (slot !== undefined) {
            const rest = removeMatchingSections(lines, candidates);
            const at = panelSectionIndex(rest, slot);
            lines = joinParts([rest.slice(0, at), block, rest.slice(at)]);
            continue;
        }
        const first = firstSectionRange(lines, candidates);
        lines = first
            ? joinParts([
                lines.slice(0, first.start),
                block,
                removeMatchingSections(lines.slice(first.end), candidates),
            ])
            : joinParts([lines, block]);
    }
    return lines.join('\n').trim();
}
/** Synonym heading groups across Chinese, English, and legacy English aliases. */
const SECTION_HEADING_GROUPS = [
    [`## ${SPACE_CONTEXT_SECTIONS[0]}`, `## ${SPACE_CONTEXT_SECTIONS_EN[0]}`, '## Latest progress'],
    [`## ${SPACE_CONTEXT_SECTIONS[1]}`, `## ${SPACE_CONTEXT_SECTIONS_EN[1]}`, '## Next suggestions'],
    [`## ${SPACE_CONTEXT_SECTIONS[2]}`, `## ${SPACE_CONTEXT_SECTIONS_EN[2]}`, '## Agreements'],
    [`## ${SPACE_CONTEXT_SECTIONS[3]}`, `## ${SPACE_CONTEXT_SECTIONS_EN[3]}`],
    [`## ${SPACE_CONTEXT_SECTIONS[4]}`, `## ${SPACE_CONTEXT_SECTIONS_EN[4]}`],
    [`## ${SPACE_CONTEXT_SECTIONS[5]}`, `## ${SPACE_CONTEXT_SECTIONS_EN[5]}`],
    [`## ${SPACE_CONTEXT_SECTIONS[6]}`, `## ${SPACE_CONTEXT_SECTIONS_EN[6]}`],
];
/** Sections a regular background brief refresh must keep verbatim (`约定`, `已定事项`, `待定问题`). */
const REFRESH_PROTECTED_GROUPS = [
    SECTION_HEADING_GROUPS[2], // 约定 / Conventions / Agreements
    SECTION_HEADING_GROUPS[3], // 已定事项 / Decisions
    SECTION_HEADING_GROUPS[5],
];
/**
 * Prepares a candidate `<summary>` produced by the background silent brief refresher.
 * On regular changes (`preserveLockedDecisions: true`, i.e. anything other than `space.merged`
 * or `space.split`), any existing `## 约定`, `## 已定事项` and `## 待定问题` sections in
 * `currentSummary` are preserved byte-for-byte and cannot be deleted or modified.
 */
export function mergeRefreshedSpaceContextSummary(currentSummary, candidateSummary, options) {
    const parsedCandidate = validateSpaceContextSummary(parseSpaceContext(candidateSummary));
    if (!options.preserveLockedDecisions)
        return parsedCandidate;
    const currentLines = currentSummary.trim()
        ? currentSummary.replace(/\r\n/g, '\n').split('\n')
        : [];
    let lines = parsedCandidate ? parsedCandidate.replace(/\r\n/g, '\n').split('\n') : [];
    for (const group of REFRESH_PROTECTED_GROUPS) {
        const originalBlocks = collectMatchingSections(currentLines, group);
        if (originalBlocks.length === 0) {
            lines = removeMatchingSections(lines, group);
            continue;
        }
        const preservedLines = originalBlocks.join('\n\n').split('\n');
        const firstInCandidate = firstSectionRange(lines, group);
        if (firstInCandidate) {
            lines = joinParts([
                lines.slice(0, firstInCandidate.start),
                preservedLines,
                removeMatchingSections(lines.slice(firstInCandidate.end), group),
            ]);
        }
        else {
            lines = joinParts([lines, preservedLines]);
        }
    }
    return validateSpaceContextSummary(lines.join('\n').trim());
}
/** The panel's two top slots (progress first, suggestions second) across Chinese and English. */
const PANEL_SECTION_SLOTS = SECTION_HEADING_GROUPS.slice(0, 2);
function sectionHeadingCandidates(heading) {
    return SECTION_HEADING_GROUPS.find((group) => group.includes(heading)) ?? [heading];
}
function firstSectionRange(lines, candidates) {
    let earliest;
    for (const candidate of candidates) {
        const range = sectionRange(lines, candidate);
        if (range && (!earliest || range.start < earliest.start))
            earliest = range;
    }
    return earliest;
}
function removeMatchingSections(lines, candidates) {
    let rest = [...lines];
    let match = firstSectionRange(rest, candidates);
    while (match) {
        rest = joinParts([rest.slice(0, match.start), rest.slice(match.end)]);
        match = firstSectionRange(rest, candidates);
    }
    return rest;
}
function collectMatchingSections(lines, candidates) {
    const parts = [];
    let rest = [...lines];
    let match = firstSectionRange(rest, candidates);
    while (match) {
        parts.push(trimBlankEdges(rest.slice(match.start, match.end)).join('\n'));
        rest = joinParts([rest.slice(0, match.start), rest.slice(match.end)]);
        match = firstSectionRange(rest, candidates);
    }
    return parts;
}
function panelSectionSlot(heading) {
    const index = PANEL_SECTION_SLOTS.findIndex((group) => group.includes(heading));
    return index < 0 ? undefined : index;
}
/**
 * Where a panel section goes: after the panel sections that come before its slot, else before
 * the first `## ` heading, else at the end (a summary of free text only).
 */
function panelSectionIndex(lines, slot) {
    for (const earlierGroup of PANEL_SECTION_SLOTS.slice(0, slot).reverse()) {
        for (const earlier of earlierGroup) {
            const range = sectionRange(lines, earlier);
            if (range)
                return range.end;
        }
    }
    const structural = structuralLines(lines);
    const first = lines.findIndex((line, index) => structural[index] && headingLevel(line) === 2);
    return first < 0 ? lines.length : first;
}
/** Where the section under `heading` starts and ends (exclusive), or undefined when absent. */
function sectionRange(lines, heading) {
    const structural = structuralLines(lines);
    const start = lines.findIndex((line, index) => structural[index] && line.trim() === heading);
    if (start < 0)
        return undefined;
    const level = headingLevel(heading);
    let end = start + 1;
    while (end < lines.length) {
        const next = structural[end] ? headingLevel(lines[end] ?? '') : undefined;
        if (next !== undefined && (level === undefined || next <= level))
            break;
        end += 1;
    }
    return { start, end };
}
/**
 * Every `## <heading>` section of a summary, heading line and sub-sections included, in order:
 * the text a tidy must keep byte for byte. Headings inside fenced or indented code do not start
 * or end a section, so a rule written after a code example still counts as part of it.
 */
export function spaceContextLockedSection(summary, heading) {
    const lines = summary.replace(/\r\n/g, '\n').split('\n');
    const structural = structuralLines(lines);
    const parts = [];
    for (let start = 0; start < lines.length; start += 1) {
        if (!structural[start] || lines[start]?.trim() !== `## ${heading}`)
            continue;
        let end = start + 1;
        while (end < lines.length && !(structural[end] && (headingLevel(lines[end] ?? '') ?? 7) <= 2))
            end += 1;
        parts.push(trimBlankEdges(lines.slice(start, end)).join('\n'));
        start = end - 1;
    }
    return parts.join('\n\n');
}
/** Lines that can be a heading: outside fenced code and not indented as code. */
function structuralLines(lines) {
    let fence;
    return lines.map((line) => {
        const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (fence !== undefined) {
            // A closing fence carries no info string, as in session-system/messages/repo/search-match.ts:
            // a nested ```lang line inside the block must not end it, or heading-like lines after it
            // would read as headings and cut the section short.
            if (marker?.startsWith(fence) && line.trim() === marker)
                fence = undefined;
            return false;
        }
        if (marker !== undefined) {
            fence = marker;
            return false;
        }
        return /^ {0,3}\S/.test(line);
    });
}
/** Joins parts with one blank line, trimming blank lines only where two parts meet. */
function joinParts(parts) {
    const kept = parts.map(trimBlankEdges).filter((part) => part.length > 0);
    return kept.flatMap((part, index) => (index === 0 ? [...part] : ['', ...part]));
}
function trimBlankEdges(part) {
    let start = 0;
    let end = part.length;
    while (start < end && !part[start]?.trim())
        start += 1;
    while (end > start && !part[end - 1]?.trim())
        end -= 1;
    return part.slice(start, end);
}
/**
 * Rewrites `<goal>` from the database, keeping the summary. A space that has no context.md yet
 * gets one only when `create` is set (a new space).
 */
export async function syncSpaceContextGoal(directory, goal, options = {}) {
    const file = path.join(directory, SPACE_CONTEXT_FILE);
    if (!existsSync(file)) {
        if (!options.create)
            return false;
        await replaceFileAtomically(file, renderSpaceContext(goal, spaceContextSkeleton()));
        return true;
    }
    const text = readFileSync(file, 'utf8');
    const next = renderSpaceContext(goal, parseSpaceContext(text));
    if (next === text)
        return false;
    await replaceFileAtomically(file, next);
    return true;
}
/** The body of one `## heading` section, or an empty string. */
export function spaceContextSection(summary, heading) {
    return sections(summary).find((section) => section.heading === heading)?.body ?? '';
}
const TASK_EXCERPT_DEFAULT_LIMIT = 4_000;
const TASK_PROGRESS_MAX_ITEMS = 5;
const SUGGESTION_HEADINGS_LOWER = new Set(['推进建议', 'suggested next steps', 'next suggestions']);
const CONVENTION_HEADINGS_LOWER = new Set(['约定', 'conventions', 'agreements']);
const PROGRESS_HEADINGS_LOWER = new Set(['进展', 'progress']);
const LIST_MARKER_RE = /^([ \t]*)(?:[-*+]|\d+[.)])\s+/u;
export function isSpaceConventionHeading(heading) {
    return CONVENTION_HEADINGS_LOWER.has(heading.trim().toLowerCase());
}
function contextPathInSpace(spaceDir) {
    if (!spaceDir)
        return SPACE_CONTEXT_FILE;
    const trimmed = spaceDir.replace(/[\\/]+$/u, '');
    const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
    return `${trimmed}${sep}${SPACE_CONTEXT_FILE}`;
}
function taskExcerptFoldHint(spaceDir) {
    const filePath = contextPathInSpace(spaceDir);
    return isBunnyEnglishLocale()
        ? `[Earlier progress or lengthy content folded; full item brief at ${filePath}]`
        : `[已折叠早期进展或超长内容，完整事项简报见 ${filePath}]`;
}
function stripTrailingBareHeading(prefix) {
    let current = prefix.trimEnd();
    while (current) {
        const lastLine = current.split('\n').at(-1)?.trim() ?? '';
        if (!/^#{1,6}\s+\S/u.test(lastLine))
            return current;
        const prevNewline = current.lastIndexOf('\n');
        if (prevNewline < 0)
            return '';
        current = current.slice(0, prevNewline).trimEnd();
    }
    return '';
}
function sliceUnicodeSafe(text, maxUnits) {
    if (maxUnits <= 0)
        return '';
    if (text.length <= maxUnits)
        return text;
    let end = maxUnits;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff)
        end -= 1;
    return end > 0 ? text.slice(0, end) : '';
}
function truncateTextToBudget(text, budget) {
    if (budget <= 0)
        return '';
    if (text.length <= budget)
        return text;
    const slice = sliceUnicodeSafe(text, budget);
    const minCut = Math.floor(budget / 2);
    const paraCut = slice.lastIndexOf('\n\n');
    if (paraCut >= minCut) {
        const cleaned = stripTrailingBareHeading(slice.slice(0, paraCut));
        if (cleaned.length >= minCut)
            return cleaned;
    }
    const lineCut = slice.lastIndexOf('\n');
    if (lineCut >= minCut) {
        const cleaned = stripTrailingBareHeading(slice.slice(0, lineCut));
        if (cleaned.length >= minCut)
            return cleaned;
    }
    return slice.trimEnd();
}
function parseTimezoneOffsetMs(tz) {
    if (!tz || tz === 'Z' || tz === 'z')
        return 0;
    const sign = tz.startsWith('-') ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000;
}
function parseClockFields(match) {
    const hour = Number(match[4] ?? 0);
    const minute = Number(match[5] ?? 0);
    const second = Number(match[6] ?? 0);
    const fractionMs = match[7] === undefined ? 0 : Number(`0.${match[7]}`) * 1_000;
    return (((hour * 60 + minute) * 60 + second) * 1_000 + fractionMs - parseTimezoneOffsetMs(match[8]));
}
function parseLeadingDateKey(item) {
    const cleaned = item
        .trim()
        .replace(/^(?:[-*+]|\d+[.)])\s+/u, '')
        .replace(/^(?:\*\*|\[|\()?\s*/u, '');
    const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?)?(?=$|\D)/iu.exec(cleaned);
    if (!match)
        return undefined;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31)
        return undefined;
    return Date.UTC(year, month - 1, day) + parseClockFields(match);
}
/** Marks lines outside fenced code blocks (` ``` ` / `~~~`); fence delimiters themselves are false. */
function outsideFenceFlags(lines) {
    let fence;
    return lines.map((line) => {
        const marker = /^[ \t]*(?:`{3,}|~{3,})/u.exec(line)?.[0]?.trimStart();
        if (fence !== undefined) {
            if (marker?.startsWith(fence) && line.trim() === marker)
                fence = undefined;
            return false;
        }
        if (marker !== undefined) {
            fence = marker;
            return false;
        }
        return true;
    });
}
function listIndentWidth(ws) {
    let width = 0;
    for (const ch of ws)
        width += ch === '\t' ? 2 : 1;
    return width;
}
function minListIndent(lines, outsideFence) {
    let min;
    lines.forEach((line, index) => {
        if (!outsideFence[index])
            return;
        const match = LIST_MARKER_RE.exec(line);
        if (!match)
            return;
        const width = listIndentWidth(match[1] ?? '');
        if (min === undefined || width < min)
            min = width;
    });
    return min;
}
function extractTopListItems(lines, topIndent, outsideFence) {
    const isTopListLine = (line, index) => {
        if (!outsideFence[index])
            return false;
        const match = LIST_MARKER_RE.exec(line);
        return match !== null && listIndentWidth(match[1] ?? '') <= topIndent;
    };
    const items = [];
    let current = [];
    lines.forEach((line, index) => {
        if (isTopListLine(line, index)) {
            if (current.length > 0)
                items.push(trimBlankEdges(current).join('\n').trimEnd());
            current = [line];
        }
        else if (current.length > 0 || line.trim()) {
            current.push(line);
        }
    });
    if (current.length > 0)
        items.push(trimBlankEdges(current).join('\n').trimEnd());
    return items.filter(Boolean);
}
function splitProgressItems(body) {
    const lines = body.split('\n');
    const outsideFence = outsideFenceFlags(lines);
    const topIndent = minListIndent(lines, outsideFence);
    if (topIndent !== undefined) {
        return { items: extractTopListItems(lines, topIndent, outsideFence), sep: '\n' };
    }
    const paragraphs = body
        .split(/\n{2,}/u)
        .map((block) => block.trim())
        .filter(Boolean);
    if (paragraphs.length > 1)
        return { items: paragraphs, sep: '\n\n' };
    const plainLines = lines.map((line) => line.trim()).filter(Boolean);
    return { items: plainLines, sep: '\n' };
}
function selectRecentProgressItems(items, keepCount) {
    if (keepCount <= 0)
        return [];
    if (items.length <= keepCount)
        return items;
    const dates = items.map(parseLeadingDateKey);
    const strictlyDescending = items.length >= 2 &&
        dates.every((d) => d !== undefined) &&
        dates.every((d, idx) => idx === 0 || dates[idx - 1] > d);
    return strictlyDescending ? items.slice(0, keepCount) : items.slice(items.length - keepCount);
}
function parseH2Sections(rawLines, structural) {
    const parsedSections = [];
    let currentHeading = '';
    let currentLines = [];
    const flushSection = () => {
        const body = trimBlankEdges(currentLines).join('\n').trimEnd();
        if (currentHeading || body.trim())
            parsedSections.push({ heading: currentHeading, body });
    };
    for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        const match = structural[i] ? /^## +(.+?)\s*$/u.exec(line) : null;
        if (!match) {
            currentLines.push(line);
            continue;
        }
        flushSection();
        currentHeading = match[1];
        currentLines = [];
    }
    flushSection();
    return parsedSections;
}
function filterTaskExcerptSections(parsedSections, omitConventions) {
    return parsedSections.filter((section) => {
        if (!section.body.trim())
            return false;
        const lower = section.heading.trim().toLowerCase();
        if (SUGGESTION_HEADINGS_LOWER.has(lower))
            return false;
        if (omitConventions && isSpaceConventionHeading(section.heading))
            return false;
        return true;
    });
}
function renderTaskSectionsWithProgressCap(keptSections, progressCap) {
    let folded = false;
    const blocks = [];
    for (const section of keptSections) {
        const lower = section.heading.trim().toLowerCase();
        if (!PROGRESS_HEADINGS_LOWER.has(lower)) {
            blocks.push(section.heading ? `## ${section.heading}\n${section.body}` : section.body);
            continue;
        }
        const { items, sep } = splitProgressItems(section.body);
        if (items.length > progressCap)
            folded = true;
        const chosen = selectRecentProgressItems(items, progressCap);
        if (chosen.length > 0) {
            blocks.push(`## ${section.heading}\n${chosen.join(sep)}`);
        }
    }
    return { text: blocks.join('\n\n'), folded };
}
function appendExcerptWithHint(body, hint, limit) {
    if (limit <= hint.length + 1)
        return sliceUnicodeSafe(`${body}\n${hint}`, limit);
    const bodyBudget = limit - hint.length - 1;
    const fitted = truncateTextToBudget(body, bodyBudget);
    return fitted ? `${fitted}\n${hint}` : sliceUnicodeSafe(hint, limit);
}
function joinBodyAndHintWithinLimit(body, hint, limit) {
    const combined = `${body}\n${hint}`;
    return body && combined.length <= limit ? combined : appendExcerptWithHint(body, hint, limit);
}
function orderPreservedSections(keptSections, rawConvText, fittedOther) {
    if (!fittedOther)
        return rawConvText;
    const firstConvIndex = keptSections.findIndex((s) => isSpaceConventionHeading(s.heading));
    const firstOtherIndex = keptSections.findIndex((s) => !isSpaceConventionHeading(s.heading));
    const convComesFirst = firstConvIndex >= 0 && (firstOtherIndex < 0 || firstConvIndex < firstOtherIndex);
    return convComesFirst ? `${rawConvText}\n\n${fittedOther}` : `${fittedOther}\n\n${rawConvText}`;
}
function fitOverflowWithPreservedConventions(keptSections, hint, limit) {
    const convSections = keptSections.filter((s) => isSpaceConventionHeading(s.heading));
    if (convSections.length === 0)
        return undefined;
    const bodyBudget = Math.max(1, limit - hint.length - 1);
    const rawConvText = renderTaskSectionsWithProgressCap(convSections, 0).text;
    if (!rawConvText)
        return undefined;
    const otherSections = keptSections.filter((s) => !isSpaceConventionHeading(s.heading));
    const rawOtherText = otherSections.length > 0 ? renderTaskSectionsWithProgressCap(otherSections, 0).text : '';
    if (!rawOtherText) {
        return appendExcerptWithHint(rawConvText, hint, limit);
    }
    if (rawConvText.length + 2 + rawOtherText.length <= bodyBudget) {
        return joinBodyAndHintWithinLimit(orderPreservedSections(keptSections, rawConvText, rawOtherText), hint, limit);
    }
    const reservedOther = Math.min(rawOtherText.length, Math.floor(bodyBudget * 0.45));
    const convCap = Math.min(rawConvText.length, Math.max(1, bodyBudget - reservedOther - 2));
    const fittedConv = truncateTextToBudget(rawConvText, convCap);
    const otherBudget = Math.max(0, bodyBudget - fittedConv.length - 2);
    const fittedOther = otherBudget > 0 ? truncateTextToBudget(rawOtherText, otherBudget) : '';
    return joinBodyAndHintWithinLimit(orderPreservedSections(keptSections, fittedConv, fittedOther), hint, limit);
}
function fitOverflowFallback(keptSections, fallbackText, hint, limit) {
    return (fitOverflowWithPreservedConventions(keptSections, hint, limit) ??
        appendExcerptWithHint(fallbackText, hint, limit));
}
function fitStructuredSectionsToLimit(keptSections, hint, limit) {
    const initial = renderTaskSectionsWithProgressCap(keptSections, TASK_PROGRESS_MAX_ITEMS);
    if (!initial.folded && initial.text.length <= limit)
        return initial.text;
    if (initial.folded && `${initial.text}\n${hint}`.length <= limit) {
        return `${initial.text}\n${hint}`;
    }
    const bodyBudget = Math.max(1, limit - hint.length - 1);
    for (let cap = TASK_PROGRESS_MAX_ITEMS - 1; cap >= 0; cap -= 1) {
        const candidate = renderTaskSectionsWithProgressCap(keptSections, cap);
        if (candidate.text && candidate.text.length <= bodyBudget) {
            return joinBodyAndHintWithinLimit(candidate.text, hint, limit);
        }
        if (cap === 0) {
            return fitOverflowFallback(keptSections, candidate.text || initial.text, hint, limit);
        }
    }
    return fitOverflowFallback(keptSections, initial.text, hint, limit);
}
/**
 * Structured `context.md` excerpt for Bunny task execution reminders, strictly `<= limit`
 * characters INCLUDING the trailing single-line path hint when any progress folding or body
 * truncation occurred.
 */
export function spaceContextTaskExcerpt(summary, options = {}) {
    const limit = options.limit ?? TASK_EXCERPT_DEFAULT_LIMIT;
    const normalized = summary.replace(/\r\n/g, '\n').trim();
    if (!normalized || limit <= 0)
        return '';
    const hint = taskExcerptFoldHint(options.spaceDir);
    const rawLines = normalized.split('\n');
    const structural = structuralLines(rawLines);
    const hasH2 = rawLines.some((line, index) => structural[index] && /^## +.+$/u.test(line));
    if (!hasH2) {
        return normalized.length <= limit ? normalized : appendExcerptWithHint(normalized, hint, limit);
    }
    const keptSections = filterTaskExcerptSections(parseH2Sections(rawLines, structural), options.omitConventions);
    if (keptSections.length === 0)
        return '';
    return fitStructuredSectionsToLimit(keptSections, hint, limit);
}
/**
 * The first ~`limit` characters of the summary's non-empty sections, leaving out the `omit`
 * headings, cut at a section boundary when one is close enough, else at a line break.
 */
export function spaceContextExcerpt(summary, limit = 800, omit = []) {
    const parts = sections(summary);
    const content = parts.length
        ? parts
            .filter((section) => section.body && !omit.includes(section.heading))
            .map((section) => section.heading ? `## ${section.heading}\n${section.body}` : section.body)
            .join('\n\n')
        : summary.trim();
    if (content.length <= limit)
        return content;
    const head = content.slice(0, limit);
    // Prefer a section boundary, then a line break, as long as it keeps at least half the limit.
    const cut = [head.lastIndexOf('\n## '), head.lastIndexOf('\n')].find((index) => index > limit / 2) ?? limit;
    return `${content.slice(0, cut).trimEnd()}\n…`;
}
/** The summary's `## ` sections in order; text before the first heading has an empty heading. */
export function spaceContextSections(summary) {
    return sections(summary);
}
/** `## ` sections of a Markdown text (ignoring headings inside fenced code); text before the first heading has an empty heading. */
function sections(text) {
    const rawLines = text.replace(/\r\n/g, '\n').split('\n');
    return parseH2Sections(rawLines, structuralLines(rawLines));
}
//# sourceMappingURL=space-context.js.map