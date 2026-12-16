import { PTC_LIMITS, } from '../../execution/ptc/contracts.js';
import { PTC_RETURN_NOTICE_RESERVE_BYTES, ptcReturnTruncationNotice, spillPtcReturnValue, truncateUtf8, utf8Bytes, } from '../../execution/ptc/return-spill.js';
import { shortenPtcReturnValue, } from '../../execution/ptc/structured-return.js';
/** Console output is guest text, so it never becomes host_forced_content. */
export function consoleBlock(output) {
    if (!output || (output.bytes === 0 && !output.truncated))
        return undefined;
    const text = output.text === '' || output.text.endsWith('\n') ? output.text : `${output.text}\n`;
    const note = output.truncated
        ? `[console output truncated: showing the first ${output.bytes} bytes]\n`
        : '';
    return `<ptc_console>\n${text}${note}</ptc_console>`;
}
/**
 * Host notes are kept whole; a return value that does not fit is shortened
 * (children already ran, and rerunning could repeat writes) and ends with a
 * note saying what is shown. The value keeps its keys and structure where
 * they fit, long strings keeping their start and end (structured-return.ts);
 * otherwise it keeps its beginning. Only when the host notes and console
 * output alone exceed the limit does delivery stay incomplete.
 */
export function buildOuterText(forced, consoleText, primary, spill) {
    const prefix = forced.join('\n');
    const forcedContent = prefix ? { forcedContent: prefix } : {};
    const leading = joinPresent([prefix, consoleText, primary.header]);
    const text = joinPresent([leading, primary.body]);
    if (utf8Bytes(text) <= PTC_LIMITS.maxOuterResultBytes)
        return { text, ...forcedContent };
    if (!primary.truncatable)
        return incompleteOuterText(prefix);
    const before = leading ? `${leading}\n` : '';
    // Room for the value: the limit minus host notes, console, the line break and the note.
    const budget = PTC_LIMITS.maxOuterResultBytes - utf8Bytes(before) - 1 - PTC_RETURN_NOTICE_RESERVE_BYTES;
    const shortening = {
        prefix,
        before,
        body: primary.body,
        totalBytes: utf8Bytes(primary.body),
        shortened: shortenPtcReturnValue(primary.body, budget),
    };
    return placeReturnValue(shortening, spill);
}
/**
 * Saves the whole return value, then the same outer text with the note naming
 * where it was saved, or why it was not. The value is not shortened again.
 */
export async function withReturnSpill(outer, call, body, write) {
    const spill = await spillPtcReturnValue(call, body, write);
    return outer.returnShortening ? placeReturnValue(outer.returnShortening, spill) : outer;
}
function placeReturnValue(shortening, spill) {
    const { prefix, before, body, totalBytes, shortened } = shortening;
    const forcedContent = prefix ? { forcedContent: prefix } : {};
    const spilled = Boolean(spill && 'path' in spill);
    const limit = PTC_LIMITS.maxOuterResultBytes;
    if (shortened.report.mode !== 'head') {
        const shownBytes = utf8Bytes(shortened.text);
        const notice = ptcReturnTruncationNotice(shownBytes, totalBytes, spill, shortened.report);
        if (utf8Bytes(before) + shownBytes + 1 + utf8Bytes(notice) <= limit) {
            return {
                text: `${before}${shortened.text}\n${notice}`,
                ...forcedContent,
                returnTruncated: { shownBytes, totalBytes, spilled, report: shortened.report },
                returnShortening: shortening,
            };
        }
    }
    // Keep the beginning, exactly as before structured shortening. Reached when
    // the value could not be shortened by structure, or when the note naming a
    // very long artifact path outgrew the bytes reserved for it.
    const report = shortened.report.mode === 'head'
        ? shortened.report
        : { ...shortened.report, mode: 'head', headReason: 'skeleton_over_budget' };
    const notice = (shown) => ptcReturnTruncationNotice(shown, totalBytes, spill);
    const available = limit - utf8Bytes(before) - utf8Bytes(`\n${notice(totalBytes)}`);
    if (available < 0)
        return incompleteOuterText(prefix);
    const shown = truncateUtf8(body, available);
    const shownBytes = utf8Bytes(shown);
    return {
        text: `${before}${shown}\n${notice(shownBytes)}`,
        ...forcedContent,
        returnTruncated: { shownBytes, totalBytes, spilled, report },
        returnShortening: shortening,
    };
}
function incompleteOuterText(prefix) {
    const marker = '\n<ptc_error code="PTC_DELIVERY_INCOMPLETE">PTC output exceeded the outer result limit. Mandatory feedback or the program return was not delivered in full.</ptc_error>';
    const markerBytes = utf8Bytes(marker);
    const incompleteContent = `${truncateUtf8(prefix, PTC_LIMITS.maxOuterResultBytes - markerBytes)}${marker}`;
    return { text: incompleteContent, forcedContent: incompleteContent, incomplete: true };
}
function joinPresent(parts) {
    return parts.filter((part) => part !== undefined && part !== '').join('\n');
}
/**
 * The `undefined` values the guest dropped from the program return value, read
 * off the completed message onto the outer result; absent when it dropped none.
 */
export function returnValueDrops(message) {
    const paths = Array.isArray(message.droppedUndefinedPaths)
        ? message.droppedUndefinedPaths.filter((path) => typeof path === 'string')
        : [];
    const count = typeof message.droppedUndefinedCount === 'number' &&
        Number.isSafeInteger(message.droppedUndefinedCount)
        ? Math.max(message.droppedUndefinedCount, paths.length)
        : paths.length;
    return count > 0 ? { droppedUndefinedPaths: paths, droppedUndefinedCount: count } : {};
}
/**
 * @internal Exported only for focused tests; callers use guestFailureHint.
 *
 * `tools.mcp__mcode-browser__group_status(...)` is valid JavaScript that reads as
 * `tools.mcp__mcode - browser__group_status(...)`, so the program fails with
 * "'browser__group_status' is not defined" and the model cannot tell why. Plugin MCP
 * servers are mostly named with "-" (mcode-browser, chrome-devtools, email-workbench), and
 * a model that had just read the plugin Skill still wrote the dot form. When a failed
 * program used dot access on such a tool name, name the bracket form in the error.
 */
export function hyphenatedToolNameHint(code, toolNames) {
    const used = [];
    for (const name of toolNames) {
        if (name.includes('-') && dotAccess(name).test(code))
            used.push(name);
    }
    if (used.length === 0)
        return undefined;
    const shown = used.slice(0, 3);
    return `A tool name containing "-" needs bracket access: JavaScript reads tools.${shown[0]} as a subtraction. Write ${shown.map((name) => `tools["${name}"]`).join(', ')} instead.`;
}
/** The hint for a program that failed inside the guest, or undefined. */
export function guestFailureHint(result, code, tools) {
    if (result.status === 'completed' || result.error?.code !== 'guest_error')
        return undefined;
    return hyphenatedToolNameHint(code, tools.map((tool) => tool.name));
}
function dotAccess(name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\.\\s*${escaped}(?![\\w$-])`);
}
//# sourceMappingURL=outer-result-text.js.map