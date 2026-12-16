/**
 * What the host remembers about the windows a session has read: a short ref per
 * control that survives re-reads (driver element tokens die with their snapshot),
 * and the last full read of each window, so an action can report what it changed
 * instead of the model reading the whole tree again.
 */
/** Both sizes known and equal: the same pixel space. */
function sameScreenshotSize(before, after) {
    if (before?.width === undefined || before.height === undefined)
        return false;
    return before.width === after?.width && before.height === after.height;
}
const MAX_WINDOWS_PER_SESSION = 32;
const MAX_SESSIONS = 64;
const MAX_CHANGE_LINES = 40;
const MAX_ROW_CHARS = 200;
const MAX_VALUE_CHARS = 80;
const CHANGE_CONTEXT_CHARS = 20;
const OBJECT_REPLACEMENT = /\uFFFC/gu;
const CHANGE_FIELDS = ['value', 'enabled', 'selected', 'expanded'];
export function isElementRef(value) {
    return typeof value === 'string' && /^e[1-9]\d*$/u.test(value);
}
/**
 * Models pass a ref; the driver only knows the token of its latest snapshot. An
 * unusable ref fails before the driver is called, so nothing was started.
 */
export function resolveElementRef(observations, payload) {
    const ref = payload.element_token;
    if (!isElementRef(ref))
        return payload;
    const windowRef = typeof payload.window_ref === 'string' ? payload.window_ref : undefined;
    const resolved = observations.resolve(windowRef, ref);
    if (resolved.status === 'resolved')
        return { ...payload, element_token: resolved.token };
    const reason = resolved.status === 'stale'
        ? 'a newer read of this application replaced its target'
        : 'it is not in the latest read of this window';
    throw Object.assign(new Error(`computer_stale_ref: ${ref} cannot be used because ${reason}. Read the window again with computer_app_state and use a ref from that result.`), { code: 'computer_stale_ref', completion: 'not_started' });
}
/** The driver's window_ref, `w:<pid>:<window id>`; models corrupt it, so they see `w1`. */
const DRIVER_WINDOW_REF = /\bw:\d+:\d+\b/gu;
/**
 * A short window ref in `window_ref` becomes the driver's, and so does a bare window id
 * with a pid (`fallbackPid` is a batch's top-level pid); an unknown ref fails.
 */
export function resolveWindowRef(observations, payload, fallbackPid) {
    const ref = payload.window_ref;
    if (typeof ref === 'string' && /^[1-9]\d*$/u.test(ref)) {
        // Models copy window_id=... from a read header into window_ref.
        const pid = payload.pid ?? fallbackPid;
        if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
            return { ...payload, window_ref: `w:${pid}:${ref}` };
        }
        throw windowRefError('computer_invalid_window_ref', `${ref} is a window id, not a window_ref. Pass the window_ref (such as w1) from computer_window_list.`);
    }
    if (typeof ref !== 'string' || !/^w[1-9]\d*$/u.test(ref))
        return payload;
    const windowRef = observations.driverWindowRef(ref);
    if (windowRef !== undefined)
        return { ...payload, window_ref: windowRef };
    throw windowRefError('computer_unknown_window_ref', `${ref} is not a window ref of this session. Call computer_window_list with the application's pid and use a window_ref from that result.`);
}
function windowRefError(code, message) {
    return Object.assign(new Error(`${code}: ${message}`), { code, completion: 'not_started' });
}
/** Refs and baselines of one session; numbering is shared by its windows. */
export class WindowObservations {
    nextId = 1;
    nextWindow = 1;
    /** Driver window_ref -> short ref, and back; kept for the session like element refs. */
    shortWindowRefs = new Map();
    driverWindowRefs = new Map();
    windows = new Map();
    /** Refs of this read by element_index; only rows with a driver token get one. */
    record(input) {
        const entry = this.touchWindow(input.windowRef);
        entry.pid = input.pid;
        const nodes = elementNodes(input.elements, input.partial);
        const ids = input.partial ? this.matchPartial(entry, nodes) : this.matchFull(entry, nodes);
        const refs = new Map();
        const tokens = new Map();
        for (const node of nodes) {
            const id = ids.get(node.index);
            const token = input.tokens.get(node.index);
            if (id === undefined || token === undefined)
                continue;
            const ref = `e${id}`;
            refs.set(node.index, ref);
            tokens.set(ref, token);
            entry.issuedRefs.add(ref);
        }
        entry.tokens = tokens;
        entry.partial = input.partial;
        if (!input.partial)
            entry.queryOnly.clear();
        this.invalidateSiblingWindows(entry);
        if (!input.partial && input.updatesBaseline) {
            entry.baseline = {
                rows: baselineRows(nodes, ids, refs, input.rowBodies),
                textRows: input.textRows.map(normalizedText),
            };
        }
        return refs;
    }
    has(windowRef) {
        return this.windows.has(windowRef);
    }
    /**
     * Returns true if static per-window guidance was already emitted in this session;
     * marks it shown when `markShown` is true so later reads stay compact without
     * mutating earlier messages in history.
     */
    noteWindowBoilerplate(windowRef, markShown) {
        const existing = this.windows.get(windowRef);
        const alreadyShown = existing?.boilerplateShown === true;
        if (markShown) {
            const entry = this.touchWindow(windowRef);
            entry.boilerplateShown = true;
        }
        return alreadyShown;
    }
    /**
     * A read of this window, with or without elements, succeeded or not. On the native
     * driver (0.34.1, measured) a read without a screenshot (a query, one with no matching
     * element, the host's re-read after an element action) ends the window's pixel
     * context and one with a screenshot starts it; a read of another window of the same
     * process changes neither. A failed read is counted as ending it.
     */
    notePixelRead(windowRef, pid, read) {
        if (!read.screenshot && !this.windows.has(windowRef))
            return 'none';
        const entry = this.touchWindow(windowRef);
        if (pid !== undefined)
            entry.pid ??= pid;
        const size = read.screenshot;
        if (!size) {
            entry.pixels = 'none';
            entry.pixelSize = undefined;
            return entry.pixels;
        }
        const kept = entry.pixels === 'seen' && sameScreenshotSize(entry.pixelSize, size);
        entry.pixels = read.seen || kept ? 'seen' : 'unseen';
        entry.pixelSize = size;
        return entry.pixels;
    }
    pixelContext(windowRef) {
        return this.windows.get(windowRef)?.pixels ?? 'none';
    }
    /**
     * A Computer Use call that throws (even one refused before the driver, such as an
     * invalid argument) releases the lease, and its end_session drops every snapshot of
     * the session (measured), so no window keeps a pixel context.
     */
    endPixelContexts() {
        for (const entry of this.windows.values()) {
            entry.pixels = 'none';
            entry.pixelSize = undefined;
        }
    }
    baseline(windowRef) {
        return this.windows.get(windowRef)?.baseline;
    }
    driverWindowRef(shortRef) {
        return this.driverWindowRefs.get(shortRef);
    }
    /** Every driver window_ref in a result (text or PTC data) replaced by its short ref. */
    shortenWindowRefs(value) {
        if (typeof value === 'string') {
            return value.replace(DRIVER_WINDOW_REF, (ref) => this.shortWindowRef(ref));
        }
        if (Array.isArray(value))
            return value.map((item) => this.shortenWindowRefs(item));
        if (typeof value !== 'object' || value === null)
            return value;
        return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, this.shortenWindowRefs(field)]));
    }
    shortWindowRef(windowRef) {
        const known = this.shortWindowRefs.get(windowRef);
        if (known !== undefined)
            return known;
        const shortRef = `w${this.nextWindow++}`;
        this.shortWindowRefs.set(windowRef, shortRef);
        this.driverWindowRefs.set(shortRef, windowRef);
        return shortRef;
    }
    /** Without a window_ref the ref finds its window: refs are unique across a session. */
    resolve(windowRef, ref) {
        const found = [...this.windows].find(([key, candidate]) => windowRef === undefined ? candidate.issuedRefs.has(ref) : key === windowRef);
        const [key, entry] = found ?? [];
        if (key === undefined || !entry?.issuedRefs.has(ref))
            return { status: 'unknown' };
        const token = entry.tokens.get(ref);
        if (token !== undefined)
            return { status: 'resolved', token };
        return entry.partial
            ? { status: 'stale', windowRef: key, pid: entry.pid }
            : { status: 'unknown' };
    }
    touchWindow(windowRef) {
        const entry = this.windows.get(windowRef) ?? {
            pid: undefined,
            identities: new Map(),
            issuedRefs: new Set(),
            tokens: new Map(),
            partial: true,
            baseline: undefined,
            pixels: 'none',
            pixelSize: undefined,
            boilerplateShown: false,
            queryOnly: new Map(),
        };
        this.windows.delete(windowRef);
        this.windows.set(windowRef, entry);
        if (this.windows.size > MAX_WINDOWS_PER_SESSION) {
            this.windows.delete(this.windows.keys().next().value);
        }
        return entry;
    }
    /**
     * The driver keeps one snapshot per process, so this read killed the others' tokens.
     * Their pixel context stays: on the driver a sibling's read, with or without a
     * screenshot, leaves this window's x/y mapped (measured).
     */
    invalidateSiblingWindows(current) {
        if (current.pid === undefined)
            return;
        for (const entry of this.windows.values()) {
            if (entry === current || entry.pid !== current.pid)
                continue;
            entry.tokens = new Map();
            entry.partial = true;
        }
    }
    /** Top-down, so a child's identity builds on its parent's stable id, not its label. */
    matchFull(entry, nodes) {
        const ids = new Map();
        const present = new Set(nodes.map((node) => node.index));
        const children = new Map();
        for (const node of nodes) {
            const parent = node.parentIndex !== undefined && present.has(node.parentIndex)
                ? node.parentIndex
                : undefined;
            children.set(parent, [...(children.get(parent) ?? []), node]);
        }
        const queue = [undefined];
        for (let cursor = 0; cursor < queue.length; cursor += 1) {
            const parent = queue[cursor];
            const siblings = children.get(parent);
            if (!siblings)
                continue;
            const parentId = parent === undefined ? undefined : ids.get(parent);
            this.matchSiblings({ entry, siblings, parentId, ids });
            queue.push(...siblings.map((node) => node.index));
        }
        return ids;
    }
    matchSiblings(input) {
        const { entry, siblings, parentId, ids } = input;
        const ordinals = new Map();
        const pending = [];
        const matched = new Set();
        for (const node of siblings) {
            const base = `${parentId ?? ''}\0${node.role}\0${node.label}`;
            const ordinal = ordinals.get(base) ?? 0;
            ordinals.set(base, ordinal + 1);
            const key = `${base}\0${ordinal}`;
            const id = entry.identities.get(key);
            if (id === undefined) {
                pending.push({ node, key });
            }
            else {
                ids.set(node.index, id);
                matched.add(id);
            }
        }
        for (const { node, key } of pending) {
            const id = this.unmatchedControlId(entry, node, parentId === undefined, matched);
            entry.identities.set(key, id);
            ids.set(node.index, id);
        }
    }
    /** No identity matched: a retitled root, a control first seen through a query, or a new one. */
    unmatchedControlId(entry, node, isRoot, matched) {
        const renamed = isRoot ? renamedRoot(entry, node, matched) : undefined;
        if (!renamed)
            return adoptQueryOnly(entry, node) ?? this.nextId++;
        for (const [known, id] of entry.identities) {
            if (id === renamed.id)
                entry.identities.delete(known);
        }
        return renamed.id;
    }
    /**
     * A partial read lacks the siblings and often the parents an identity needs, so its
     * rows are matched against the last full read by role and label, in document order.
     */
    matchPartial(entry, nodes) {
        const known = new Map();
        for (const row of entry.baseline?.rows ?? []) {
            const key = `${row.role}\0${row.label}`;
            known.set(key, [...(known.get(key) ?? []), row]);
        }
        const ids = new Map();
        const taken = new Map();
        for (const node of nodes) {
            const parentId = node.parentIndex === undefined ? undefined : ids.get(node.parentIndex);
            const base = `${node.role}\0${node.label}`;
            const group = `${base}\0${parentId ?? ''}`;
            const ordinal = taken.get(group) ?? 0;
            taken.set(group, ordinal + 1);
            const row = (known.get(base) ?? []).filter((candidate) => parentId === undefined || candidate.parentId === parentId)[ordinal];
            ids.set(node.index, row?.id ?? this.queryOnlyId(entry, node, `${group}\0${ordinal}`));
        }
        return ids;
    }
    queryOnlyId(entry, node, key) {
        const known = entry.queryOnly.get(key);
        if (known !== undefined)
            return known.id;
        const id = this.nextId++;
        entry.queryOnly.set(key, { id, roleLabel: `${node.role}\0${node.label}` });
        return id;
    }
}
/** A control first seen through a query keeps that ref when a full read finds it. */
function adoptQueryOnly(entry, node) {
    const roleLabel = `${node.role}\0${node.label}`;
    for (const [key, candidate] of entry.queryOnly) {
        if (candidate.roleLabel !== roleLabel)
            continue;
        entry.queryOnly.delete(key);
        return candidate.id;
    }
    return undefined;
}
/**
 * A retitled window root would otherwise take every identity below it along.
 * Only the root is matched this way: a list row that scrolled out and the one
 * that scrolled in are different controls, however alike they look.
 */
function renamedRoot(entry, node, matched) {
    const candidates = (entry.baseline?.rows ?? []).filter((row) => row.parentId === undefined && row.role === node.role && !matched.has(row.id));
    return candidates.length === 1 ? candidates[0] : undefined;
}
function elementNodes(elements, partial) {
    const nodes = [];
    const ancestors = [];
    for (const element of elements) {
        const index = element.element_index;
        if (typeof index !== 'number' || !Number.isInteger(index))
            continue;
        const treeParent = depthParent(ancestors, element.depth, index);
        const structuredParent = Number.isInteger(element.parent_index)
            ? element.parent_index
            : undefined;
        nodes.push({
            index,
            // A partial read's depth points at whichever matching row came before.
            parentIndex: structuredParent ?? (partial ? undefined : treeParent),
            role: typeof element.role === 'string' ? element.role : '',
            label: typeof element.label === 'string' ? normalizedText(element.label) : '',
            element,
        });
    }
    return nodes;
}
/** Keeps `ancestors` as the open path of a depth-ordered tree; the parent of this row. */
function depthParent(ancestors, depth, index) {
    if (typeof depth !== 'number')
        return ancestors.at(-1)?.index;
    while ((ancestors.at(-1)?.depth ?? -1) >= depth)
        ancestors.pop();
    const parent = ancestors.at(-1)?.index;
    ancestors.push({ depth, index });
    return parent;
}
function baselineRows(nodes, ids, refs, bodies) {
    return nodes.flatMap((node) => {
        const id = ids.get(node.index);
        const body = bodies.get(node.index);
        if (id === undefined || body === undefined)
            return [];
        return [
            {
                id,
                parentId: node.parentIndex === undefined ? undefined : ids.get(node.parentIndex),
                role: node.role,
                label: node.label,
                ref: refs.get(node.index),
                body,
                value: rowValue(node.element.value),
                enabled: booleanField(node.element.enabled),
                selected: booleanField(node.element.selected),
                expanded: booleanField(node.element.expanded),
            },
        ];
    });
}
function rowValue(value) {
    if (typeof value === 'string')
        return normalizedText(value);
    if (typeof value === 'number' || typeof value === 'boolean')
        return String(value);
    return undefined;
}
function booleanField(value) {
    return typeof value === 'boolean' ? value : undefined;
}
/** Embedded-object placeholders count a control's children; they carry no text. */
function normalizedText(value) {
    return value.replace(OBJECT_REPLACEMENT, '').trim();
}
/** The change list of an action result: what differs between two full reads. */
export function formatWindowChanges(before, after) {
    const previous = new Map(before.rows.map((row) => [row.id, row]));
    const current = new Set(after.rows.map((row) => row.id));
    const changed = after.rows.flatMap((row) => {
        const old = previous.get(row.id);
        return old ? changeLine(old, row) : [];
    });
    const added = after.rows.filter((row) => !previous.has(row.id)).map((row) => `+ ${rowText(row)}`);
    const removed = before.rows
        .filter((row) => !current.has(row.id))
        .map((row) => `- ${row.ref ?? clip(row.body, MAX_ROW_CHARS)}`);
    const lines = [
        ...changed,
        ...added,
        ...multisetDifference(after.textRows, before.textRows).map((row) => `+ ${clip(row, MAX_ROW_CHARS)}`),
        ...removed,
        ...multisetDifference(before.textRows, after.textRows).map((row) => `- ${clip(row, MAX_ROW_CHARS)}`),
    ];
    if (lines.length === 0)
        return 'No accessible change in this window.';
    const header = 'Changes in this window since the previous read:';
    if (lines.length <= MAX_CHANGE_LINES)
        return [header, ...lines].join('\n');
    const hidden = lines.length - MAX_CHANGE_LINES;
    return [
        header,
        ...lines.slice(0, MAX_CHANGE_LINES),
        `… ${hidden} more changes not listed; computer_app_state shows the full window.`,
    ].join('\n');
}
function changeLine(before, after) {
    const parts = [];
    if (before.label !== after.label)
        parts.push(changePart('label', before.label, after.label));
    for (const field of CHANGE_FIELDS) {
        if (before[field] !== after[field]) {
            parts.push(changePart(field, before[field], after[field]));
        }
    }
    if (parts.length === 0)
        return [];
    return [`~ ${after.ref ?? clip(after.body, MAX_ROW_CHARS)}: ${parts.join('; ')}`];
}
function changePart(field, before, after) {
    if (typeof before !== 'string' || typeof after !== 'string') {
        return `${field} ${JSON.stringify(before) ?? 'none'} -> ${JSON.stringify(after) ?? 'none'}`;
    }
    const [shownBefore, shownAfter] = clipDifference(before, after);
    return `${field} ${JSON.stringify(shownBefore)} -> ${JSON.stringify(shownAfter)}`;
}
/** Long values are clipped around the first difference, where the edit is visible. */
function clipDifference(before, after) {
    let common = 0;
    while (common < before.length && before[common] === after[common])
        common += 1;
    const start = Math.max(0, common - CHANGE_CONTEXT_CHARS);
    return [before, after].map((value) => `${start > 0 ? '…' : ''}${clip(value.slice(start), MAX_VALUE_CHARS)}`);
}
function clip(value, limit) {
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
}
function rowText(row) {
    const body = clip(row.body, MAX_ROW_CHARS);
    return row.ref ? `${row.ref} ${body}` : body;
}
function multisetDifference(left, right) {
    const counts = new Map();
    for (const value of right)
        counts.set(value, (counts.get(value) ?? 0) + 1);
    return left.filter((value) => {
        const remaining = counts.get(value) ?? 0;
        if (remaining === 0)
            return true;
        counts.set(value, remaining - 1);
        return false;
    });
}
const sessions = new Map();
/** Bounded because a session never announces its end to this layer. */
export function sessionObservations(sessionId) {
    const observations = sessions.get(sessionId) ?? new WindowObservations();
    sessions.delete(sessionId);
    sessions.set(sessionId, observations);
    if (sessions.size > MAX_SESSIONS)
        sessions.delete(sessions.keys().next().value);
    return observations;
}
//# sourceMappingURL=observation-cache.js.map