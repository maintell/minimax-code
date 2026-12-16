const COMMUNICATION_HEADING = '# Communication & Delivery';
/** Inserts the Host's harness, response-style and (interactive) preamble rules into an identity prompt. */
export function addRuntimeRules(prompt, scope) {
    const placed = guidanceInsertions(scope).reduce(insertGuidance, {
        text: prompt,
        rules: [],
    });
    return { text: placed.text, rules: mergeRanges(placed.rules) };
}
/**
 * Sorted, with overlapping ranges joined: a rule placed under a heading another
 * rule added (`# Communication & Delivery`) lies inside that rule's range.
 */
function mergeRanges(ranges) {
    const sorted = [...ranges].sort((left, right) => left.startOffset - right.startOffset);
    return sorted.reduce((merged, range) => {
        const last = merged.at(-1);
        if (last && range.startOffset <= last.endOffset) {
            merged[merged.length - 1] = {
                startOffset: last.startOffset,
                endOffset: Math.max(last.endOffset, range.endOffset),
            };
        }
        else {
            merged.push(range);
        }
        return merged;
    }, []);
}
function guidanceInsertions(scope) {
    const { interactiveSurface, rules } = scope;
    const root = interactiveSurface ? scope.rootSessionPrompt.trim() : '';
    const rootGuidance = root ? [{ heading: '# Core Judgment', guidance: root }] : [];
    if (!rules)
        return rootGuidance;
    const preamble = interactiveSurface
        ? [
            {
                heading: '## Preamble messages',
                fallbackHeading: COMMUNICATION_HEADING,
                guidance: rules.preamble,
                rule: true,
            },
        ]
        : [];
    return [
        { heading: '# Harness', guidance: rules.harness, rule: true },
        {
            heading: '## Response Style',
            fallbackHeading: COMMUNICATION_HEADING,
            guidance: rules.responseStyle,
            rule: true,
        },
        ...rootGuidance,
        ...preamble,
    ];
}
function insertGuidance(identity, insertion) {
    const placed = addSectionGuidance(identity.text, insertion);
    return {
        text: placed.text,
        rules: [
            ...identity.rules.map(({ startOffset, endOffset }) => ({
                startOffset: placed.move(startOffset),
                endOffset: placed.move(endOffset),
            })),
            ...(insertion.rule ? [placed.guidance] : []),
        ],
    };
}
/** Insert before range projection; headings inside fenced examples are data. */
function addSectionGuidance(prompt, insertion) {
    const { heading, guidance } = insertion;
    const fallbackHeading = insertion.fallbackHeading ?? heading;
    const lines = prompt.split('\n');
    const headings = findPromptHeadings(lines);
    const targetHeading = headings.has(headingTitle(heading)) ? heading : fallbackHeading;
    const target = headings.get(headingTitle(targetHeading));
    if (target === undefined)
        return appendSection(prompt, `${fallbackHeading}\n${guidance}`);
    // Apollo and custom prompts may retain older levels; follow their existing hierarchy.
    const levelOffset = target.level - targetHeading.indexOf(' ');
    return insertUnderHeading(prompt, target.index, alignGuidanceHeadings(guidance, levelOffset));
}
/** Puts the guidance right under the heading line, in place of the blank lines after it. */
function insertUnderHeading(prompt, headingIndex, guidanceLines) {
    const lines = prompt.split('\n');
    const insertionIndex = headingIndex + 1;
    let contentIndex = insertionIndex;
    while (contentIndex < lines.length && !lines[contentIndex]?.trim())
        contentIndex += 1;
    const continuesList = /^[-*+] /u.test(guidanceLines.at(-1) ?? '') && /^[-*+] /u.test(lines[contentIndex] ?? '');
    // The blank lines between the heading and its content give way to the guidance.
    const editStart = lineOffset(lines, insertionIndex);
    const editEnd = lineOffset(lines, contentIndex);
    lines.splice(insertionIndex, contentIndex - insertionIndex, ...guidanceLines, ...(contentIndex < lines.length && !continuesList ? [''] : []));
    const text = lines.join('\n');
    const shift = text.length - prompt.length;
    return {
        text,
        guidance: { startOffset: editStart, endOffset: editStart + guidanceLines.join('\n').length },
        move: (offset) => {
            if (offset < editStart)
                return offset;
            return offset < editEnd ? editEnd + shift : offset + shift;
        },
    };
}
/** A section appended after the trimmed prompt, for a prompt without the target heading. */
function appendSection(prompt, section) {
    const kept = prompt.trim();
    const leading = prompt.length - prompt.trimStart().length;
    const startOffset = kept ? kept.length + 2 : 0;
    return {
        text: kept ? `${kept}\n\n${section}` : section,
        guidance: { startOffset, endOffset: startOffset + section.length },
        move: (offset) => Math.min(Math.max(offset - leading, 0), kept.length),
    };
}
function lineOffset(lines, index) {
    return lines.slice(0, index).reduce((offset, line) => offset + line.length + 1, 0);
}
function alignGuidanceHeadings(guidance, levelOffset) {
    const lines = guidance.split('\n');
    for (const { index, level } of findPromptHeadings(lines).values()) {
        lines[index] =
            `${'#'.repeat(Math.min(6, Math.max(1, level + levelOffset)))} ${headingTitle(lines[index] ?? '')}`;
    }
    return lines;
}
function headingTitle(heading) {
    return heading.replace(/^#{1,6} /u, '').trim();
}
function findPromptHeadings(lines) {
    const headings = new Map();
    let fence = '';
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
        if (marker) {
            if (!fence)
                fence = marker;
            else if (marker[0] === fence[0] && marker.length >= fence.length)
                fence = '';
            continue;
        }
        const heading = !fence && /^#{1,6} /u.exec(line);
        if (heading && !headings.has(headingTitle(line))) {
            // The match is the heading marker plus its trailing space.
            headings.set(headingTitle(line), { index, level: heading[0].length - 1 });
        }
    }
    return headings;
}
//# sourceMappingURL=runtime-rules.js.map