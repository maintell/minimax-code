/**
 * Structured shortening of a run_code return value that does not fit the
 * outer result (PTC_LIMITS.maxOuterResultBytes, 64 KiB).
 *
 * Keeping only the beginning drops whole array elements: in MCT-202611-AVPBFEFS
 * a program returned four concurrent web_search results as one array, and the
 * hits in the second search plus the third and fourth searches never reached
 * the model. Instead the value is re-rendered from its JSON tree, trying in
 * order until it fits:
 *
 * 1. strings: every long string keeps its start and end under one shared byte
 *    limit L (floor 48 bytes); every key, array item and level is kept.
 * 2. array_items: only when L = 48 still does not fit. Arrays keep their first
 *    and last items (at least one each), then L grows into the space left.
 * 3. object_keys: objects keep their first and last keys, then arrays, then L grow.
 * 4. depth: values below depth D become a summary, then keys, items and L grow.
 * 5. head: the previous behaviour, keep the beginning.
 *
 * JSON text inside a string (a tool's `r.output`) is parsed and shortened by
 * the same rules, then shown compacted, still as a string. Short strings
 * without whitespace (URLs, ids, paths) are never cut. Each step is marked in
 * the output; the caller's note lists what was cut. Anything unexpected falls
 * back to keeping the beginning, so the worst case is the previous behaviour.
 *
 * Pure: no I/O; the only clock read is the elapsed time it reports.
 */
import { PTC_LIMITS } from './contracts.js';
/** Defaults confirmed in the 2026-11-28 proposal. */
const PTC_RETURN_SHORTEN_LIMITS = {
    /** Floor of L: below it array items are omitted instead. */
    minStringBytes: 48,
    /** Strings up to this size without whitespace are never cut. */
    atomicMaxBytes: 256,
    /** Arrays and objects keep at least their first and last child. */
    minChildren: 2,
    /** Shorter JSON text inside a string is left as text. */
    embedMinBytes: 256,
    /** Deeper values fall back to keeping the beginning. */
    maxDepth: 512,
    /** JSON inside a string inside JSON inside a string, at most this many times. */
    maxEmbedDepth: 4,
    /**
     * Larger values are not parsed, as the executor does not parse them either
     * (quickjs-executor completeGuest); they keep their beginning, reported as
     * parse_failed. Bounds the time and memory of shortening.
     */
    maxParseBytes: PTC_LIMITS.maxBridgeMessageBytes,
};
const PATHS_REPORTED = 3;
const UNLIMITED = Number.MAX_SAFE_INTEGER;
const LIMITS = PTC_RETURN_SHORTEN_LIMITS;
/**
 * Shortens `valueJson` (the guest's JSON.stringify of the return value) to at
 * most `budgetBytes` UTF-8 bytes. Never throws.
 */
export function shortenPtcReturnValue(valueJson, budgetBytes) {
    const clock = { startedAt: performance.now(), passes: 0 };
    try {
        return shortenUnchecked(valueJson, budgetBytes, clock);
    }
    catch {
        return headResult(valueJson, budgetBytes, 'internal_error', clock);
    }
}
// ---------------------------------------------------------------------------
// Tree
/** A number inside embedded JSON, kept as written: 324237400418742274 would round. */
class RawNumber {
    source;
    constructor(source) {
        this.source = source;
    }
}
class ReturnTooDeep extends Error {
}
/** Thrown while rendering once the output passes the budget; never leaves this module. */
class RenderOverBudget extends Error {
}
const OVER_BUDGET = new RenderOverBudget('over budget');
/** JSON.parse source text access (Electron 42, Node 22.17); without it embedded JSON stays text. */
const SOURCE_TEXT_SUPPORTED = (() => {
    try {
        const source = JSON.parse('1', (_key, _value, context) => context?.source);
        return source === '1';
    }
    catch {
        return false;
    }
})();
function rawNumberReviver(_key, value, context) {
    return typeof value === 'number' && typeof context?.source === 'string'
        ? new RawNumber(context.source)
        : value;
}
/** Whole-string JSON text is cached up to this size; longer ones are rebuilt per render. */
const WHOLE_CACHE_MAX_BYTES = 1024;
function isAtomicString(text, bytes) {
    return bytes <= LIMITS.atomicMaxBytes && !/\s/u.test(text);
}
function buildTree(input) {
    const stats = { maxStringBytes: 0, maxArrayItems: 0, maxObjectKeys: 0, maxDepth: 0 };
    const plainString = (text) => {
        const { bytes, codePoints } = measure(text);
        if (bytes > stats.maxStringBytes)
            stats.maxStringBytes = bytes;
        return { kind: 'string', value: text, bytes, codePoints, atomic: isAtomicString(text, bytes) };
    };
    const embeddedJson = (text, depth, embedDepth) => {
        let start = 0;
        while (start < text.length && isJsonWhitespace(text.charCodeAt(start)))
            start++;
        const first = text.charCodeAt(start);
        if (first !== 0x7b && first !== 0x5b)
            return undefined;
        const end = jsonValueEnd(text, start);
        if (end < 0)
            return undefined;
        const source = text.slice(start, end);
        if (utf8Length(source) < LIMITS.embedMinBytes)
            return undefined;
        let parsed;
        try {
            parsed = JSON.parse(source, rawNumberReviver);
        }
        catch {
            return undefined;
        }
        const root = build(parsed, depth + 1, embedDepth + 1);
        const trail = text.slice(end);
        return { lead: text.slice(0, start), root, ...(trail ? { trail: plainString(trail) } : {}) };
    };
    const stringNode = (text, depth, embedDepth) => {
        const { bytes, codePoints } = measure(text);
        const atomic = isAtomicString(text, bytes);
        const mayEmbed = !atomic &&
            SOURCE_TEXT_SUPPORTED &&
            bytes >= LIMITS.embedMinBytes &&
            embedDepth < LIMITS.maxEmbedDepth;
        const embedded = mayEmbed ? embeddedJson(text, depth, embedDepth) : undefined;
        if (embedded)
            return { kind: 'string', value: text, bytes, codePoints, atomic, embedded };
        if (bytes > stats.maxStringBytes)
            stats.maxStringBytes = bytes;
        return { kind: 'string', value: text, bytes, codePoints, atomic };
    };
    const objectNode = (record, depth, embedDepth) => {
        const keys = Object.keys(record);
        if (keys.length > stats.maxObjectKeys)
            stats.maxObjectKeys = keys.length;
        return {
            kind: 'object',
            entries: keys.map((key) => {
                const keyText = `${JSON.stringify(key)}:`;
                return {
                    key,
                    keyText,
                    keyBytes: utf8Length(keyText),
                    value: build(record[key], depth + 1, embedDepth),
                };
            }),
        };
    };
    const build = (value, depth, embedDepth) => {
        if (depth > LIMITS.maxDepth)
            throw new ReturnTooDeep();
        if (depth > stats.maxDepth)
            stats.maxDepth = depth;
        if (typeof value === 'string')
            return stringNode(value, depth, embedDepth);
        if (value instanceof RawNumber)
            return { kind: 'primitive', text: value.source };
        if (value === null || typeof value !== 'object') {
            return { kind: 'primitive', text: JSON.stringify(value) };
        }
        if (!Array.isArray(value)) {
            return objectNode(value, depth, embedDepth);
        }
        if (value.length > stats.maxArrayItems)
            stats.maxArrayItems = value.length;
        return { kind: 'array', items: value.map((item) => build(item, depth + 1, embedDepth)) };
    };
    return { root: build(input, 0, 0), stats };
}
/** The tree of `valueJson`, or why it has none. */
function parseTree(valueJson) {
    let parsed;
    try {
        parsed = JSON.parse(valueJson);
    }
    catch {
        return 'parse_failed';
    }
    try {
        return buildTree(parsed);
    }
    catch (error) {
        if (error instanceof ReturnTooDeep)
            return 'too_deep';
        throw error;
    }
}
/** Counts of what the final render cut, with the paths where it happened. */
class Tally {
    cutStrings = 0;
    cutChars = 0;
    omittedItems = 0;
    omittedKeys = 0;
    collapsedValues = 0;
    embeddedJson = 0;
    cutAt = new Map();
    itemsAt = new Map();
    keysAt = new Map();
    collapsedAt = new Map();
    cut(path, chars) {
        this.cutStrings += 1;
        this.cutChars += chars;
        bump(this.cutAt, path);
    }
    items(path, count) {
        this.omittedItems += count;
        bump(this.itemsAt, path, count);
    }
    keys(path, count) {
        this.omittedKeys += count;
        bump(this.keysAt, path, count);
    }
    collapsed(path) {
        this.collapsedValues += 1;
        bump(this.collapsedAt, path);
    }
}
/** Writes output and stops the render as soon as it passes the limit. */
class Sink {
    limit;
    bytes = 0;
    parts;
    constructor(limit, collect) {
        this.limit = limit;
        this.parts = collect ? [] : undefined;
    }
    push(text, bytes = utf8Length(text)) {
        this.bytes += bytes;
        if (this.bytes > this.limit)
            throw OVER_BUDGET;
        this.parts?.push(text);
    }
    remaining() {
        return this.limit - this.bytes;
    }
    text() {
        return this.parts?.join('') ?? '';
    }
}
/**
 * Renders the tree under `limits`; throws OVER_BUDGET once the output passes
 * `budget`. Only the final render collects text and a tally; trial renders count.
 */
function render(root, limits, budget, tally) {
    const sink = new Sink(budget, tally !== undefined);
    new Renderer(limits, tally).emit(root, { depth: 0, path: tally ? '$' : undefined }, sink);
    return sink.text();
}
class Renderer {
    limits;
    tally;
    constructor(limits, tally) {
        this.limits = limits;
        this.tally = tally;
    }
    emit(node, at, sink) {
        if (node.kind === 'primitive')
            sink.push(node.text, node.text.length);
        else if (node.kind === 'string')
            this.emitString(node, at, sink);
        else
            this.emitContainer(node, at, sink);
    }
    shownWhole(node) {
        return node.atomic || node.bytes <= this.limits.L;
    }
    emitString(node, at, sink) {
        if (!node.embedded && this.shownWhole(node)) {
            const whole = wholeJson(node);
            sink.push(whole.text, whole.bytes);
            return;
        }
        sink.push(JSON.stringify(this.stringText(node, at, sink)));
    }
    /** The string's text after shortening, before JSON escaping. */
    stringText(node, at, sink) {
        const embedded = node.embedded;
        if (!embedded)
            return this.shownWhole(node) ? node.value : this.cutString(node, at.path);
        // Escaping only adds bytes, so the unescaped text may stop at what is left.
        const inner = new Sink(sink.remaining(), true);
        const path = at.path === undefined ? undefined : `${at.path}<json>`;
        this.emit(embedded.root, { depth: at.depth + 1, path }, inner);
        if (this.tally)
            this.tally.embeddedJson += 1;
        const trail = embedded.trail ? this.stringText(embedded.trail, at, sink) : '';
        return `${embedded.lead}${inner.text()}${trail}`;
    }
    /** Keeps the start and end of a string within L bytes, marker included. */
    cutString(node, path) {
        // Sized with the whole length: the real count is smaller, never longer.
        const keep = Math.max(0, this.limits.L - utf8Length(cutMarker(node.codePoints)));
        const head = takeStart(node.value, Math.ceil(keep / 2));
        const tail = takeEnd(node.value, keep - head.bytes, head.end);
        const cut = node.codePoints - head.codePoints - tail.codePoints;
        this.tally?.cut(path, cut);
        return `${node.value.slice(0, head.end)}${cutMarker(cut)}${node.value.slice(tail.start)}`;
    }
    emitContainer(node, at, sink) {
        const length = childCount(node);
        if (length > 0 && at.depth >= this.limits.D) {
            this.tally?.collapsed(at.path);
            sink.push(JSON.stringify(summary(node, length)));
            return;
        }
        const kept = keptRange(length, node.kind === 'array' ? this.limits.Ka : this.limits.Ko);
        const [open, close] = BRACKETS[node.kind];
        sink.push(open, 1);
        for (let index = 0; index < kept.head; index++) {
            if (index > 0)
                sink.push(',', 1);
            this.emitChild(node, index, at, sink);
        }
        if (kept.tailStart > kept.head) {
            sink.push(',', 1);
            this.emitOmitted(node, kept, at.path, sink);
            for (let index = kept.tailStart; index < length; index++) {
                sink.push(',', 1);
                this.emitChild(node, index, at, sink);
            }
        }
        sink.push(close, 1);
    }
    emitChild(node, index, at, sink) {
        const depth = at.depth + 1;
        if (node.kind === 'array') {
            const path = at.path === undefined ? undefined : `${at.path}[*]`;
            this.emit(node.items[index], { depth, path }, sink);
            return;
        }
        const entry = node.entries[index];
        sink.push(entry.keyText, entry.keyBytes);
        const path = at.path === undefined ? undefined : keyPath(at.path, entry.key);
        this.emit(entry.value, { depth, path }, sink);
    }
    /** The marker standing for the children between the kept start and end. */
    emitOmitted(node, kept, path, sink) {
        const omitted = kept.tailStart - kept.head;
        if (node.kind === 'array') {
            sink.push(JSON.stringify(`…[${omitted} items omitted: index ${kept.head}–${kept.tailStart - 1}]…`));
            this.tally?.items(path, omitted);
            return;
        }
        node.markerKey ??= omittedKeysMarker(node.entries);
        sink.push(`${JSON.stringify(node.markerKey)}:${JSON.stringify(`[${omitted} keys omitted]`)}`);
        this.tally?.keys(path, omitted);
    }
}
const BRACKETS = { array: ['[', ']'], object: ['{', '}'] };
/** A limited container keeps at least one child at each end, since a limit is at least 2. */
function keptRange(length, cap) {
    if (length <= cap)
        return { head: length, tailStart: length };
    return { head: Math.ceil(cap / 2), tailStart: length - Math.floor(cap / 2) };
}
function childCount(node) {
    return node.kind === 'array' ? node.items.length : node.entries.length;
}
function summary(node, length) {
    return node.kind === 'array' ? `[array of ${length} items]` : `[object with ${length} keys]`;
}
function wholeJson(node) {
    if (node.whole)
        return node.whole;
    const text = JSON.stringify(node.value);
    const whole = { text, bytes: utf8Length(text) };
    if (node.bytes <= WHOLE_CACHE_MAX_BYTES)
        node.whole = whole;
    return whole;
}
function cutMarker(chars) {
    return `…[${chars} chars cut]…`;
}
/** "…", or "……" and so on when the object already has that key. */
function omittedKeysMarker(entries) {
    const keys = new Set(entries.map((entry) => entry.key));
    let marker = '…';
    while (keys.has(marker))
        marker += '…';
    return marker;
}
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
function keyPath(path, key) {
    return IDENTIFIER.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}
function bump(counts, path, by = 1) {
    const key = path ?? '$';
    counts.set(key, (counts.get(key) ?? 0) + by);
}
// ---------------------------------------------------------------------------
// Phases
/** Binary searches over one render limit at a time. */
class LimitSearch {
    root;
    budget;
    clock;
    constructor(root, budget, clock) {
        this.root = root;
        this.budget = budget;
        this.clock = clock;
    }
    fits(limits) {
        this.clock.passes += 1;
        try {
            render(this.root, limits, this.budget);
            return true;
        }
        catch (error) {
            if (error === OVER_BUDGET)
                return false;
            throw error;
        }
    }
    /** Largest value in [low, high] that fits, or undefined when `low` does not. */
    largest(low, high, limitsFor) {
        let lo = low;
        let hi = Math.max(low, high);
        if (!this.fits(limitsFor(lo)))
            return undefined;
        while (lo < hi) {
            const mid = Math.floor((lo + hi + 1) / 2);
            if (this.fits(limitsFor(mid)))
                lo = mid;
            else
                hi = mid - 1;
        }
        return lo;
    }
}
/** Steps 1-4 of the module comment, the first that fits; undefined when none does. */
function chooseLimits(search, stats) {
    const floor = LIMITS.minStringBytes;
    const fewest = LIMITS.minChildren;
    // L past the budget cannot fit unless no string is that long, which L = maxStringBytes covers.
    const longest = Math.min(stats.maxStringBytes, Math.max(0, search.budget));
    const unlimited = { Ka: UNLIMITED, Ko: UNLIMITED, D: UNLIMITED };
    /** Strings first count at the floor; L then grows into what is left. */
    const withLargestL = (limits) => ({
        ...limits,
        L: search.largest(floor, longest, (L) => ({ ...limits, L })) ?? floor,
    });
    const largestItems = (limits) => search.largest(fewest, stats.maxArrayItems, (Ka) => ({ ...limits, Ka })) ?? fewest;
    const largestKeys = (limits) => search.largest(fewest, stats.maxObjectKeys, (Ko) => ({ ...limits, Ko })) ?? fewest;
    const strings = () => {
        const L = search.largest(floor, longest, (value) => ({ ...unlimited, L: value }));
        return L === undefined ? undefined : { limits: { ...unlimited, L }, phase: 'strings' };
    };
    const arrayItems = () => {
        const Ka = search.largest(fewest, stats.maxArrayItems, (value) => ({
            ...unlimited,
            L: floor,
            Ka: value,
        }));
        return Ka === undefined
            ? undefined
            : { limits: withLargestL({ ...unlimited, Ka }), phase: 'array_items' };
    };
    const objectKeys = () => {
        const Ko = search.largest(fewest, stats.maxObjectKeys, (value) => ({
            L: floor,
            Ka: fewest,
            Ko: value,
            D: UNLIMITED,
        }));
        if (Ko === undefined)
            return undefined;
        const Ka = largestItems({ L: floor, Ko, D: UNLIMITED });
        return { limits: withLargestL({ Ka, Ko, D: UNLIMITED }), phase: 'object_keys' };
    };
    const depth = () => {
        const D = search.largest(1, stats.maxDepth, (value) => ({
            L: floor,
            Ka: fewest,
            Ko: fewest,
            D: value,
        }));
        if (D === undefined)
            return undefined;
        const Ko = largestKeys({ L: floor, Ka: fewest, D });
        const Ka = largestItems({ L: floor, Ko, D });
        return { limits: withLargestL({ Ka, Ko, D }), phase: 'depth' };
    };
    return strings() ?? arrayItems() ?? objectKeys() ?? depth();
}
function shortenUnchecked(valueJson, budget, clock) {
    const bytes = utf8Length(valueJson);
    if (bytes <= budget)
        return { text: valueJson, report: emptyReport('none', clock) };
    if (bytes > LIMITS.maxParseBytes)
        return headResult(valueJson, budget, 'parse_failed', clock);
    const tree = parseTree(valueJson);
    if (typeof tree === 'string')
        return headResult(valueJson, budget, tree, clock);
    const chosen = chooseLimits(new LimitSearch(tree.root, budget, clock), tree.stats);
    if (!chosen)
        return headResult(valueJson, budget, 'skeleton_over_budget', clock);
    const tally = new Tally();
    const text = render(tree.root, chosen.limits, budget, tally);
    return { text, report: structuredReport(chosen, tally, clock) };
}
// ---------------------------------------------------------------------------
// Reports
function emptyReport(mode, clock) {
    return {
        mode,
        cutStrings: 0,
        cutChars: 0,
        omittedItems: 0,
        omittedKeys: 0,
        collapsedValues: 0,
        embeddedJson: 0,
        cutStringPaths: [],
        omittedItemPaths: [],
        omittedKeyPaths: [],
        collapsedPaths: [],
        passes: clock.passes,
        elapsedMs: performance.now() - clock.startedAt,
    };
}
function headResult(valueJson, budget, headReason, clock) {
    return {
        text: truncateUtf8(valueJson, Math.max(0, budget)),
        report: { ...emptyReport('head', clock), headReason },
    };
}
function structuredReport({ limits, phase }, tally, clock) {
    const finite = (key, value) => (value === UNLIMITED ? {} : { [key]: value });
    return {
        ...emptyReport('structured', clock),
        phase,
        stringLimitBytes: limits.L,
        ...finite('arrayItemLimit', limits.Ka),
        ...finite('objectKeyLimit', limits.Ko),
        ...finite('depthLimit', limits.D),
        cutStrings: tally.cutStrings,
        cutChars: tally.cutChars,
        omittedItems: tally.omittedItems,
        omittedKeys: tally.omittedKeys,
        collapsedValues: tally.collapsedValues,
        embeddedJson: tally.embeddedJson,
        cutStringPaths: topPaths(tally.cutAt),
        omittedItemPaths: topPaths(tally.itemsAt),
        omittedKeyPaths: topPaths(tally.keysAt),
        collapsedPaths: topPaths(tally.collapsedAt),
    };
}
/** Most frequent first; ties keep the order they were first seen in. */
function topPaths(counts) {
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, PATHS_REPORTED)
        .map(([path, count]) => ({ path, count }));
}
// ---------------------------------------------------------------------------
// Text helpers
function isJsonWhitespace(code) {
    return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}
/** End of the JSON object or array starting at `start`, or -1 when it never closes. */
function jsonValueEnd(text, start) {
    let depth = 0;
    for (let index = start; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code === 0x22)
            index = closingQuote(text, index);
        else if (code === 0x7b || code === 0x5b)
            depth += 1;
        else if (code === 0x7d || code === 0x5d) {
            depth -= 1;
            if (depth === 0)
                return index + 1;
        }
    }
    return -1;
}
/** Index of the quote closing the JSON string opened at `open`, or the text length. */
function closingQuote(text, open) {
    for (let index = open + 1; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code === 0x5c)
            index += 1;
        else if (code === 0x22)
            return index;
    }
    return text.length;
}
function isHighSurrogate(code) {
    return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code) {
    return code >= 0xdc00 && code <= 0xdfff;
}
/** UTF-8 bytes of the code point at `index` and the UTF-16 units it takes; a lone surrogate is U+FFFD. */
function codePointAt(text, index) {
    const code = text.charCodeAt(index);
    if (code < 0x80)
        return { units: 1, bytes: 1 };
    if (code < 0x800)
        return { units: 1, bytes: 2 };
    if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) {
        return { units: 2, bytes: 4 };
    }
    return { units: 1, bytes: 3 };
}
/** UTF-8 bytes as TextEncoder counts them, and code points. */
function measure(text) {
    let bytes = 0;
    let codePoints = 0;
    for (let index = 0; index < text.length;) {
        const next = codePointAt(text, index);
        bytes += next.bytes;
        codePoints += 1;
        index += next.units;
    }
    return { bytes, codePoints };
}
/** UTF-8 bytes as TextEncoder counts them; no allocation, it runs on every write. */
function utf8Length(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code < 0x80)
            bytes += 1;
        else if (code < 0x800)
            bytes += 2;
        else if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) {
            bytes += 4;
            index += 1;
        }
        else
            bytes += 3;
    }
    return bytes;
}
/** Longest start of `text` within `maxBytes`. */
function takeStart(text, maxBytes) {
    let end = 0;
    let bytes = 0;
    let codePoints = 0;
    while (end < text.length) {
        const next = codePointAt(text, end);
        if (bytes + next.bytes > maxBytes)
            break;
        bytes += next.bytes;
        end += next.units;
        codePoints += 1;
    }
    return { end, bytes, codePoints };
}
/** Longest end of `text` within `maxBytes` that starts at or after `floor`. */
function takeEnd(text, maxBytes, floor) {
    let start = text.length;
    let bytes = 0;
    let codePoints = 0;
    while (start > floor) {
        const index = start - 1 > floor && isSurrogatePairEnd(text, start - 1) ? start - 2 : start - 1;
        const next = codePointAt(text, index);
        if (bytes + next.bytes > maxBytes)
            break;
        bytes += next.bytes;
        start = index;
        codePoints += 1;
    }
    return { start, codePoints };
}
/** `index` holds the low half of a surrogate pair. */
function isSurrogatePairEnd(text, index) {
    return isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1));
}
/** Keeps the beginning of `value` within `maximumBytes`, never splitting a character. */
function truncateUtf8(value, maximumBytes) {
    const bytes = new TextEncoder().encode(value);
    if (bytes.byteLength <= maximumBytes)
        return value;
    return new TextDecoder().decode(bytes.slice(0, Math.max(0, maximumBytes)), { stream: true });
}
//# sourceMappingURL=structured-return.js.map