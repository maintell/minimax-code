import { setTimeout as sleep } from 'node:timers/promises';
import { attachProgrammaticErrorData, defineRuntimeTool, repairRuntimeToolInput, withProgrammaticResult, } from '@mavis/agent-core/tools';
import { Type } from '@sinclair/typebox';
import { isBackgroundInputRefusal } from './observation/background-refusal.js';
import { computerUseToolResult } from './observation/client.js';
import { ACTIONS, BATCH_FOREGROUND_INPUT, computerUseDescription, computerUseProperties, LINUX_FOREGROUND_INPUT, } from './actions.js';
import { isElementRef, resolveElementRef, resolveWindowRef, sessionObservations, } from './observation/observation-cache.js';
import { thrownComputerUseData } from './result/action-data.js';
import { APP_LIST_PAGE_ARGUMENTS } from './result/app-list.js';
import { describeBatchReread, describeReread, REREAD_FAILED, SCREENSHOT_MAY_BE_GONE, SCREENSHOT_REPLACED, ZOOM_DOES_NOT_RESTORE_PIXELS, } from './result/window-changes.js';
import { withTurnFailureGuard } from './result/failure-guard.js';
import { isComputerUseEnabled, registerComputerUseCall } from './state.js';
import { ZOOM_DESCRIPTION, ZOOM_PROPERTIES, zoomWindowObservation, } from './observation/zoom.js';
/** Only a watched Turn may stop for the background desktop setup card. */
function attendedRequest(ctx) {
    return ctx.computerUseAttended === true ? { interactive: true } : {};
}
/**
 * The gateway's damage to arguments (`{"item": [...]}` arrays, numbers as strings) is
 * undone before schema validation; null targets and values of an allowed type stay as sent.
 */
function prepareComputerUseArguments(args, schema) {
    return repairRuntimeToolInput(schema, args).value;
}
/**
 * Every registered Computer Use tool name, the Task capability ceiling; this does not
 * enable or instantiate tools. computer_batch is last: it composes the single tools and,
 * unlike them, has no native result shape for run_code.
 */
export const COMPUTER_USE_TOOL_NAMES = Object.freeze([
    ...ACTIONS.map(([name]) => name),
    'computer_zoom',
    'computer_batch',
]);
/**
 * Read on every operation so renamed sessions keep the same native identity.
 * Display lookup failures must not prevent an otherwise valid operation.
 */
async function currentSessionTitle(readSessionTitle, sessionId) {
    try {
        return await readSessionTitle?.(sessionId);
    }
    catch {
        return undefined;
    }
}
/** Stops a call before it is registered: the toggle, an abort, then the macOS foreground gate. */
function refusedBeforeDispatch(caller, name, kind, input) {
    if (!isComputerUseEnabled()) {
        const text = 'Computer Use is not enabled';
        return { tool_name: name, text, content: [{ type: 'text', text }], isError: true };
    }
    if (caller.signal?.aborted)
        throw new Error('computer_aborted');
    const refusal = foregroundGateRefusal(kind, input, caller.backgroundAttempts.get(caller.ctx.sessionId));
    if (!refusal)
        return undefined;
    return withProgrammaticResult({
        tool_name: name,
        text: refusal,
        content: [{ type: 'text', text: refusal }],
        isError: true,
    }, { data: { code: FOREGROUND_GATE_CODE, completion: 'not_started' } });
}
/** One gated, abortable Computer Use call; shared by every tool and by computer_batch. */
async function runComputerUseAction(caller, name, kind, input) {
    const { client, readSessionTitle, ctx, signal } = caller;
    const refused = refusedBeforeDispatch(caller, name, kind, input);
    if (refused)
        return refused;
    const combined = registerComputerUseCall(signal);
    try {
        const sessionTitle = await currentSessionTitle(readSessionTitle, ctx.sessionId);
        // Re-check the gate after registration and the asynchronous title lookup.
        // A toggle may have changed while this tool was being queued.
        if (!isComputerUseEnabled())
            throw new Error('computer_disabled');
        if (combined.signal.aborted)
            throw new Error('computer_aborted');
        const payload = await resolveElementTarget(caller, driverPayload(kind, input));
        const observations = sessionObservations(ctx.sessionId);
        const unseen = unseenPixelRefusal(observations, name, kind, payload);
        if (unseen)
            return unseen;
        const value = await callDriver(client, {
            kind,
            sessionId: ctx.sessionId,
            ...(sessionTitle != null ? { sessionTitle } : {}),
            turnId: ctx.turnId,
            ...attendedRequest(ctx),
            generation: 0,
            payload,
        }, { observations, signal: combined.signal });
        if (isBackgroundInputRefusal(value, name))
            recordBackgroundRefusal(caller.backgroundAttempts, ctx.sessionId, kind, payload);
        return computerUseToolResult(name, value, input, {
            observations,
            updateBaseline: caller.updateBaseline ?? true,
        });
    }
    catch (error) {
        const recovery = windowTargetRecovery(error);
        // PTC data of a failure: the code and whether the action may have run.
        const data = thrownComputerUseData(error);
        if (!recovery) {
            attachProgrammaticErrorData(error, data);
            throw describeCompletion(error, kind);
        }
        return withProgrammaticResult({
            tool_name: name,
            text: recovery,
            content: [{ type: 'text', text: recovery }],
            isError: true,
        }, { data: { ...data, code: error.message } });
    }
    finally {
        combined.release();
    }
}
/** A thrown call releases the lease, whose end_session drops every snapshot (measured). */
async function callDriver(client, request, options) {
    try {
        return await client.call(request, options.signal);
    }
    catch (error) {
        options.observations.endPixelContexts();
        throw error;
    }
}
/** Kinds whose x/y (from_x for a drag) are pixels of a window screenshot. */
const PIXEL_KINDS = new Set([
    'click',
    'drag',
    'type',
    'select_text',
    'key',
    'scroll',
]);
const UNSEEN_PIXELS = 'screenshot_context_missing: The screenshot these x/y would map to is one you have not seen in full: computer_zoom took it after your last full screenshot of this window stopped applying (a later read replaced it, or the window screenshot is now another size). Call computer_app_state for this window with include_screenshot:true and take x/y from that new image. The action was not started.';
/**
 * The driver maps x/y to its latest screenshot of the window, and computer_zoom takes
 * one the model only sees a crop of. When the model's full screenshot no longer applied
 * at that zoom, its x/y may come from an older layout the driver would map silently
 * (measured: after a resize, old x/y pressed another button), so they are refused here.
 */
function unseenPixelRefusal(observations, name, kind, payload) {
    const windowRef = payload.window_ref;
    if (!PIXEL_KINDS.has(kind) || payload.scope === 'desktop' || typeof windowRef !== 'string') {
        return undefined;
    }
    if (!isCoordinateTarget(payload) || observations.pixelContext(windowRef) !== 'unseen') {
        return undefined;
    }
    return withProgrammaticResult({
        tool_name: name,
        text: UNSEEN_PIXELS,
        content: [{ type: 'text', text: UNSEEN_PIXELS }],
        isError: true,
    }, { data: { code: 'screenshot_context_missing', completion: 'not_started' } });
}
/** Whether x/y of the window still mapped to a screenshot before an action ran. */
function hadPixelContext(ctx, windowRef) {
    return (typeof windowRef === 'string' &&
        sessionObservations(ctx.sessionId).pixelContext(windowRef) !== 'none');
}
/**
 * A read the host makes for itself, whose result the model never sees whole. Computer Use
 * tells why it runs on the user's own desktop only on the first successful observation of
 * a conversation, so a note this read took is kept for the tool's own result. The
 * background desktop note is not kept: it comes with every observation.
 */
async function readUnseen(caller, name, kind, input) {
    const read = await runComputerUseAction(caller, name, kind, input);
    const { hostDesktopFallback, note } = read.programmatic?.data ?? {};
    if (typeof hostDesktopFallback === 'string' && typeof note === 'string') {
        caller.unseenNotes.push({ hostDesktopFallback, note });
    }
    return read;
}
/**
 * Leads the tool's result with the notes its unseen reads took, as an observation leads
 * with its own, unless the result already shows that read whole. A program that reads
 * only the data gets the note there too.
 */
function withUnseenNotes(caller, result) {
    const notes = caller.unseenNotes.filter(({ note }) => !result.text.includes(note));
    const last = notes.at(-1);
    if (!last)
        return result;
    const text = [...notes.map(({ note }) => note), result.text].join('\n\n');
    const told = {
        ...result,
        text,
        content: [{ type: 'text', text }, ...result.content.slice(1)],
    };
    return result.programmatic
        ? withProgrammaticResult(told, { data: { ...result.programmatic.data, ...last } })
        : told;
}
/**
 * The driver keeps one snapshot per process, so reading another window of the app
 * drops this window's tokens. Such a ref is read back once (the model never sees that
 * read, so the change list keeps its "before"); a control that is really gone still fails.
 */
async function resolveElementTarget(caller, payload) {
    const observations = sessionObservations(caller.ctx.sessionId);
    const ref = payload.element_token;
    const windowRef = typeof payload.window_ref === 'string' ? payload.window_ref : undefined;
    const resolved = isElementRef(ref) ? observations.resolve(windowRef, ref) : undefined;
    if (resolved?.status === 'stale') {
        try {
            await readUnseen({ ...caller, updateBaseline: false }, 'computer_app_state', 'app_state', {
                pid: payload.pid ?? resolved.pid,
                window_ref: resolved.windowRef,
                include_screenshot: false,
            });
        }
        catch {
            // A failed read leaves the ref stale, and resolveElementRef reports it as before.
        }
    }
    return resolveElementRef(observations, payload);
}
const SETTLE_MS = 300;
const CHANGE_REPORTING_KINDS = {
    click: true,
    type: true,
    key: true,
    set_value: true,
    select_text: true,
    scroll: true,
    drag: true,
    secondary_action: true,
};
const NO_CHANGES = { text: '', images: [] };
/** The window an observation after an action reads; none for desktop scope or no window_ref. */
function observableWindowTarget(input) {
    const { pid, window_ref: windowRef, scope } = input;
    return scope === 'desktop' || typeof windowRef !== 'string' ? undefined : { pid, windowRef };
}
/**
 * Waits for the UI to settle, then reads `target` once, or the desktop without one.
 * `describe` turns the read into the section the model gets, against `before`; a
 * failed settle or read (an abort rejects the sleep) becomes `failed(error)`.
 */
async function settleAndRead(caller, target, read) {
    try {
        await sleep(SETTLE_MS, undefined, { signal: caller.signal });
        if (!target) {
            const desktop = await readUnseen(caller, 'computer_desktop_state', 'desktop_state', {});
            return read.describe(desktop, read.before, undefined);
        }
        const window = await readUnseen(caller, 'computer_app_state', 'app_state', {
            pid: target.pid,
            window_ref: target.windowRef,
            include_screenshot: read.screenshot,
        });
        const after = sessionObservations(caller.ctx.sessionId).baseline(target.windowRef);
        return read.describe(window, read.before, after);
    }
    catch (error) {
        return read.failed(error);
    }
}
/**
 * What the last action changed in a window this session has read, as a text section
 * without a leading separator, plus the window screenshot when `screenshot` is set (a
 * coordinate action: its next coordinates come from that image). Without a screenshot
 * it is empty when the window was never read, or only through a query (this re-read
 * then becomes the "before" of the next action). A run_code child gets nothing: the
 * program never shows the model this read, so it would cost a settle and a desktop read
 * per action and move the model's baseline. Never throws: the action has already
 * happened, so a failed read must not look like a failed action.
 */
async function observeWindowChanges(caller, target, screenshot, hadPixels) {
    const observations = sessionObservations(caller.ctx.sessionId);
    // A run_code child skips the re-read, so the driver's snapshot (and the model's image) stays.
    if (caller.ctx.parentToolCallId ||
        (!screenshot && !observations.has(target.windowRef)) ||
        caller.signal?.aborted) {
        return NO_CHANGES;
    }
    return settleAndRead(caller, target, {
        screenshot,
        before: observations.baseline(target.windowRef),
        describe: (read, before, after) => {
            const changes = describeReread(read, before, after);
            // This text-only read is now the driver's snapshot: the model's image no longer maps x/y.
            if (!hadPixels || observations.pixelContext(target.windowRef) !== 'none')
                return changes;
            return withPixelNote(changes, read.isError ? SCREENSHOT_MAY_BE_GONE : SCREENSHOT_REPLACED);
        },
        failed: () => {
            if (caller.signal?.aborted)
                return NO_CHANGES;
            // The thrown read ended the session's snapshots (callDriver).
            return hadPixels ? withPixelNote(REREAD_FAILED, SCREENSHOT_MAY_BE_GONE) : REREAD_FAILED;
        },
    });
}
/** `changes` with a line saying the model's last screenshot no longer maps x/y. */
function withPixelNote(changes, note) {
    return { text: [changes.text, note].filter(Boolean).join('\n'), images: changes.images };
}
/** x/y (from_x for a drag) without an element target: the model works from a screenshot. */
function isCoordinateTarget(input) {
    return input.element_token == null && (input.x != null || input.from_x != null);
}
/**
 * `text` followed by what the action(s) changed in the window `input` targets, with the
 * screenshot when that input was at x/y. `hadPixels` is read before the action(s) ran.
 */
async function withWindowChanges(caller, text, input, hadPixels) {
    const target = observableWindowTarget(input);
    if (!target)
        return { text, content: [] };
    const changes = await observeWindowChanges(caller, target, isCoordinateTarget(input), hadPixels);
    return { text: changes.text ? `${text}\n\n${changes.text}` : text, content: changes.images };
}
async function appendWindowChanges(caller, { kind, input, hadPixels }, result) {
    if (!CHANGE_REPORTING_KINDS[kind] || result.isError)
        return result;
    const { text, content } = await withWindowChanges(caller, result.text, input, hadPixels);
    return {
        ...result,
        text,
        content: [{ type: 'text', text }, ...result.content.slice(1), ...content],
    };
}
/**
 * computer_key repeat. One OSWorld run pressed the same
 * key 1392 times, one call each. The host presses it `repeat` times and stops at the
 * first failure, so a failed press is never followed by more input. Once a press took
 * effect, a failure reports how many did instead of the failed press's completion:
 * "not started" would read as nothing happened and invite repeating all of them.
 */
async function runKeyAction(run, input) {
    const { repeat, ...payload } = (input ?? {});
    const times = typeof repeat === 'number' && Number.isInteger(repeat) ? repeat : 1;
    let result = await run(payload);
    if (times <= 1 || result.isError)
        return result;
    for (let pressed = 1; pressed < times; pressed += 1) {
        let failure;
        try {
            result = await run(payload);
            if (!result.isError)
                continue;
            failure = {
                text: result.text,
                content: result.content.slice(1),
                data: result.programmatic?.data ?? {},
            };
        }
        catch (error) {
            failure = thrownKeyPressFailure(error, pressed + 1);
        }
        return partialKeyFailure(result.tool_name, failure, pressed, times);
    }
    const text = `${result.text}\nPressed ${times} times.`;
    return withProgrammaticResult({ ...result, text, content: [{ type: 'text', text }, ...result.content.slice(1)] }, { data: { ...result.programmatic?.data, pressed: times, requested: times } });
}
/** A press after `pressed` successful ones failed: the counts replace the call's completion. */
function partialKeyFailure(toolName, failure, pressed, requested) {
    // The call's `completion` would describe the failed press as if it were the whole call.
    const { completion, ...data } = failure.data;
    const text = `Pressed ${pressed} of ${requested} times, then press ${pressed + 1} failed; no later press was sent. Do not repeat the presses that took effect.\n${failure.text}`;
    return withProgrammaticResult({
        tool_name: toolName,
        text,
        content: [{ type: 'text', text }, ...failure.content],
        isError: true,
    }, {
        data: {
            ...data,
            ...(completion === undefined ? {} : { failedPressCompletion: completion }),
            pressed,
            requested,
        },
    });
}
const PRESS_COMPLETION_SENTENCES = {
    not_started: 'was not started.',
    completed: 'completed before the error.',
    unknown: 'may have run; read the window state before pressing again.',
};
/**
 * The error ends with a completion sentence worded for a whole action; it is
 * restated for the failed press.
 */
function thrownKeyPressFailure(error, press) {
    const data = thrownComputerUseData(error);
    const message = error instanceof Error ? error.message : String(error);
    const completion = typeof data.completion === 'string' ? data.completion : '';
    const actionSentence = COMPLETION_SENTENCES[completion];
    const reason = actionSentence && message.endsWith(actionSentence)
        ? message.slice(0, -actionSentence.length).trimEnd()
        : message;
    const pressSentence = PRESS_COMPLETION_SENTENCES[completion];
    const separator = /[.!?。]$/u.test(reason) || !reason ? ' ' : '. ';
    return {
        text: pressSentence ? `${reason}${separator}Press ${press} ${pressSentence}`.trim() : reason,
        content: [],
        data,
    };
}
const KEY_REPEAT_PROPERTY = {
    type: 'integer',
    minimum: 1,
    maximum: 50,
    description: 'Press the same key or shortcut this many times in order (default 1). Stops at the first failed press.',
};
const BATCH_ACTION_KINDS = ['click', 'type', 'key', 'scroll', 'drag'];
/** The single tools computer_batch runs, one per action item kind. */
const BATCH_ENTRIES = ACTIONS.filter(([, , kind]) => BATCH_ACTION_KINDS.includes(kind));
/** One OSWorld batch was refused at 21 items; stop-at-first-failure bounds a long one. */
const BATCH_MAX_ITEMS = 40;
const BATCH_DESCRIPTION = `Run up to ${BATCH_MAX_ITEMS} GUI steps in order in one call: click, type, key, scroll, drag and wait. Each action item takes \`tool\` (one of those action names) plus the same fields as the matching computer_* tool. A wait item is { tool: "wait", ms } and pauses 50-5000 ms before the next item, for example while a menu or dialog opens. Top-level pid, window_ref and scope are defaults for every item that omits them, so a batch on one window states its target once. Execution stops at the first failed action and later items are not sent. Use it for a known sequence, such as filling several fields, pressing keys or dragging several items. Read every coordinate from the latest screenshot; if an action will change the layout, end the batch after it and observe again. After a successful batch the result lists what changed in the last target window since your previous read of it. Set screenshot:true to receive a fresh observation of the last target after the actions instead: the window screenshot with what changed since your previous full read of that window, the whole window state when there is no such read or the batch stopped at a failed action, or the desktop screenshot for scope:"desktop".`;
/** Top-level batch fields; each is the default of an item that omits it. */
const BATCH_DEFAULT_PROPERTIES = {
    pid: { type: 'integer', description: 'Default pid of every item that omits pid.' },
    window_ref: {
        type: 'string',
        description: 'Default window_ref of every item that omits window_ref.',
    },
    scope: {
        type: 'string',
        enum: ['window', 'desktop'],
        description: 'Default scope of every click, type and key item that omits scope. Items whose scope is desktop get no pid or window_ref default.',
    },
};
const BATCH_WAIT_PROPERTIES = {
    ms: {
        type: 'integer',
        minimum: 50,
        maximum: 5000,
        description: 'Milliseconds to pause before the next item.',
    },
};
/** First line of an action receipt, without the host guidance that may follow it. */
function receiptLine(result) {
    const line = (result.text.split('\n').find((part) => part.trim()) ?? '').trim();
    return line.length > 240 ? `${line.slice(0, 240)}…` : line;
}
function batchTool(client, readSessionTitle, backgroundAttempts, failureStreaks) {
    // `tool` is the discriminator: computer_click already owns an `action` field.
    const variants = [
        ...BATCH_ENTRIES.map(([, , kind, properties]) => ({
            type: 'object',
            additionalProperties: false,
            required: ['tool'],
            properties: {
                tool: { type: 'string', enum: [kind] },
                ...computerUseProperties(kind, properties),
                ...(kind === 'key' ? { repeat: KEY_REPEAT_PROPERTY } : {}),
            },
        })),
        {
            type: 'object',
            additionalProperties: false,
            required: ['tool', 'ms'],
            properties: { tool: { type: 'string', enum: ['wait'] }, ...BATCH_WAIT_PROPERTIES },
        },
    ];
    const schema = {
        type: 'object',
        additionalProperties: false,
        required: ['actions'],
        properties: {
            ...BATCH_DEFAULT_PROPERTIES,
            actions: {
                type: 'array',
                minItems: 1,
                maxItems: BATCH_MAX_ITEMS,
                items: { anyOf: variants },
            },
            screenshot: {
                type: 'boolean',
                description: 'Return a fresh observation of the last target after the actions.',
            },
        },
    };
    return defineRuntimeTool({
        name: 'computer_batch',
        // Every Linux input is foreground (no delivery_mode), so Linux states the one route.
        description: `${BATCH_DESCRIPTION} ${process.platform === 'linux' ? LINUX_FOREGROUND_INPUT : BATCH_FOREGROUND_INPUT}`,
        prepareArguments: (args) => prepareComputerUseArguments(args, schema),
        schema: Type.Unsafe(schema),
        execute: async (ctx, input, signal) => withTurnFailureGuard({ streaks: failureStreaks, ctx, name: 'computer_batch', signal }, async () => {
            // The runtime validated `input` against the schema above before execute runs.
            const { actions, screenshot, ...defaults } = withDriverWindowRefs(ctx, 'batch', input);
            const caller = {
                client,
                readSessionTitle,
                ctx,
                signal,
                backgroundAttempts,
                unseenNotes: [],
            };
            const hadPixels = new Set([defaults.window_ref, ...actions.map((item) => item.window_ref)].filter((ref) => hadPixelContext(ctx, ref)));
            const { lines, failed, last } = await runBatchItems(caller, BATCH_ENTRIES, actions, defaults);
            // Whether the failed item took effect is its own line's to say: a thrown failure ends
            // with its completion, and a key repeat with how many presses took effect.
            const header = failed
                ? `Stopped at action ${lines.length} of ${actions.length}${lines.length < actions.length ? '; later items were not sent' : ''}.`
                : `Executed ${actions.length} of ${actions.length} actions.`;
            const summary = [header, ...lines].join('\n');
            let observed = {
                text: summary,
                content: [],
            };
            if (last && !signal?.aborted) {
                if (screenshot)
                    observed = await observeAfterBatch(caller, summary, last, failed);
                else if (!failed) {
                    const ref = last.window_ref;
                    const before = typeof ref === 'string' && hadPixels.has(ref);
                    observed = await withWindowChanges(caller, summary, last, before);
                }
            }
            return withUnseenNotes(caller, {
                tool_name: 'computer_batch',
                text: observed.text,
                content: [{ type: 'text', text: observed.text }, ...observed.content],
                ...(failed ? { isError: true } : {}),
            });
        }),
    });
}
/** Runs the items in order and stops at the first failure; later items are never sent. */
async function runBatchItems(caller, entries, actions, defaults) {
    const lines = [];
    let last;
    for (const [index, item] of actions.entries()) {
        let step;
        try {
            step = await runBatchItem(caller, entries, item, defaults);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            step = { line: `${String(item.tool)} failed: ${message}`, failed: true };
        }
        lines.push(`${index + 1}. ${step.line}`);
        last = step.target ?? last;
        if (step.failed)
            return { lines, failed: true, last };
    }
    return { lines, failed: false, last };
}
async function runBatchItem(caller, entries, item, defaults) {
    const { tool, ...args } = item;
    if (tool === 'wait') {
        await waitInBatch(caller.signal, args.ms);
        return { line: `wait: ${String(args.ms)} ms`, failed: false };
    }
    const entry = entries.find(([, , k]) => k === tool);
    if (!entry)
        return { line: `${String(tool)} failed: not a batch action`, failed: true };
    const [name, , kind, properties] = entry;
    const target = withBatchDefaults(args, properties, defaults);
    const run = (payload) => runComputerUseAction(caller, name, kind, payload);
    const result = kind === 'key' ? await runKeyAction(run, target) : await run(target);
    return result.isError
        ? { line: `${kind} failed: ${result.text}`, failed: true, target }
        : { line: `${kind}: ${receiptLine(result)}`, failed: false, target };
}
/**
 * Fills the target fields an item omits (or sets to null) from the top-level
 * defaults. scope only applies to the kinds that have one; a desktop item
 * takes no window target.
 */
function withBatchDefaults(args, properties, defaults) {
    const resolved = { ...args };
    if ('scope' in properties && resolved.scope == null && defaults.scope !== undefined) {
        resolved.scope = defaults.scope;
    }
    if (resolved.scope === 'desktop')
        return resolved;
    for (const key of ['pid', 'window_ref']) {
        if (resolved[key] == null && defaults[key] !== undefined)
            resolved[key] = defaults[key];
    }
    return resolved;
}
/** A wait item sleeps on the host and is aborted like any Computer Use call. */
async function waitInBatch(signal, ms) {
    const combined = registerComputerUseCall(signal);
    try {
        await sleep(ms, undefined, { signal: combined.signal });
    }
    catch {
        // The batch row reports the same code as an aborted Computer Use call, not AbortError.
        throw new Error('computer_aborted');
    }
    finally {
        combined.release();
    }
}
/**
 * Successful window batches reuse the model's baseline for a screenshot plus changes.
 * Failed batches, PTC children and incomparable reads retain the complete observation.
 */
async function observeAfterBatch(caller, summary, last, failed) {
    const target = observableWindowTarget(last);
    const compact = !failed && !caller.ctx.parentToolCallId;
    const changes = await settleAndRead(caller, target, {
        screenshot: true,
        before: compact && target
            ? sessionObservations(caller.ctx.sessionId).baseline(target.windowRef)
            : undefined,
        describe: describeBatchReread,
        failed: (error) => ({
            text: `The observation after the actions failed: ${error instanceof Error ? error.message : String(error)}`,
            images: [],
        }),
    });
    return { text: `${summary}\n\n${changes.text}`, content: changes.images };
}
/**
 * A zoom while the model's full screenshot no longer applies gives it only a crop of the
 * driver's new one, so x/y stay refused (unseenPixelRefusal) and the result says so.
 */
function withZoomPixelNote(ctx, windowRef, zoomed) {
    if (zoomed.isError || sessionObservations(ctx.sessionId).pixelContext(windowRef) !== 'unseen') {
        return zoomed;
    }
    const text = `${zoomed.text}\n\n${ZOOM_DOES_NOT_RESTORE_PIXELS}`;
    return {
        ...zoomed,
        text,
        content: [{ type: 'text', text }, ...zoomed.content.slice(1)],
    };
}
/** computer_zoom: a crop of a fresh window screenshot of the exact window. */
function zoomTool(client, readSessionTitle, backgroundAttempts, failureStreaks) {
    const schema = {
        type: 'object',
        additionalProperties: false,
        required: ['window_ref', 'x', 'y', 'width', 'height'],
        properties: ZOOM_PROPERTIES,
    };
    return defineRuntimeTool({
        name: 'computer_zoom',
        description: ZOOM_DESCRIPTION,
        prepareArguments: (args) => prepareComputerUseArguments(args, schema),
        schema: Type.Unsafe(schema),
        execute: async (ctx, input, signal) => withTurnFailureGuard({ streaks: failureStreaks, ctx, name: 'computer_zoom', signal }, async () => {
            const resolved = withDriverWindowRefs(ctx, 'zoom', input);
            const { pid, window_ref: windowRef, ...region } = resolved;
            const caller = {
                client,
                readSessionTitle,
                ctx,
                signal,
                backgroundAttempts,
                unseenNotes: [],
            };
            const observation = await readUnseen({ ...caller, updateBaseline: false }, 'computer_app_state', 'app_state', {
                ...(pid !== undefined ? { pid } : {}),
                window_ref: windowRef,
                include_screenshot: true,
            });
            return withUnseenNotes(caller, withZoomPixelNote(ctx, windowRef, zoomWindowObservation(observation, region)));
        }),
    });
}
export function buildComputerUseRuntimeTools(client, readSessionTitle, 
// Tools are rebuilt every turn: the owner keeps this map so the gate remembers a session's refusals.
backgroundAttempts = new Map(), failureStreaks = new Map()) {
    if (!client)
        return [];
    return [
        ...ACTIONS.map(([name, description, kind, properties]) => {
            const schema = {
                type: 'object',
                additionalProperties: false,
                properties: {
                    ...computerUseProperties(kind, properties),
                    ...(kind === 'key' ? { repeat: KEY_REPEAT_PROPERTY } : {}),
                },
                ...(['window_list', 'app_activate'].includes(kind) ? { required: ['pid'] } : {}),
                ...(kind === 'verify_state' ? { required: ['window_ref', 'expect'] } : {}),
                ...(kind === 'window_set_frame' ? { required: ['pid', 'window_ref', 'x', 'y'] } : {}),
            };
            return defineRuntimeTool({
                name,
                description: computerUseDescription(kind, description),
                prepareArguments: (args) => prepareComputerUseArguments(args, schema),
                schema: Type.Unsafe(schema),
                execute: async (ctx, input, signal) => withTurnFailureGuard({ streaks: failureStreaks, ctx, name, signal }, async () => {
                    const caller = {
                        client,
                        readSessionTitle,
                        ctx,
                        signal,
                        backgroundAttempts,
                        unseenNotes: [],
                    };
                    const resolved = withDriverWindowRefs(ctx, kind, input);
                    const hadPixels = hadPixelContext(ctx, resolved.window_ref);
                    const run = (payload) => runComputerUseAction(caller, name, kind, payload);
                    try {
                        const result = await (kind === 'key' ? runKeyAction(run, resolved) : run(resolved));
                        return withUnseenNotes(caller, await appendWindowChanges(caller, { kind, input: resolved, hadPixels }, result));
                    }
                    catch (error) {
                        // The action failed after a read the model never saw: the error tells its note.
                        if (error instanceof Error && caller.unseenNotes.length > 0) {
                            error.message = [...caller.unseenNotes.map(({ note }) => note), error.message].join('\n\n');
                        }
                        throw error;
                    }
                }),
            });
        }),
        zoomTool(client, readSessionTitle, backgroundAttempts, failureStreaks),
        batchTool(client, readSessionTitle, backgroundAttempts, failureStreaks),
    ];
}
/** app_list paging is done by the host; the driver and utility get the same payload as before. */
function driverPayload(kind, input) {
    const payload = (input ?? {});
    if (kind !== 'app_list' || !APP_LIST_PAGE_ARGUMENTS.some((key) => key in payload))
        return payload;
    return Object.fromEntries(Object.entries(payload).filter(([key]) => !APP_LIST_PAGE_ARGUMENTS.includes(key)));
}
const FOREGROUND_GATE_CODE = 'computer_foreground_requires_background_attempt';
const FOREGROUND_GATED_INPUT_KINDS = new Set([
    'click',
    'type',
    'key',
    'select_text',
    'scroll',
]);
const MAX_TRACKED_SESSIONS = 256;
/** Same rule as the driver mapping: window_ref names the app, and pid 0 is a placeholder. */
function targetPid(payload) {
    if (typeof payload.window_ref === 'string') {
        const match = /^w:([1-9][0-9]*):[1-9][0-9]*$/.exec(payload.window_ref);
        return match ? Number(match[1]) : undefined;
    }
    const { pid } = payload;
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}
function isWindowBackgroundInput(kind, payload) {
    return (FOREGROUND_GATED_INPUT_KINDS.has(kind) &&
        payload.scope !== 'desktop' &&
        payload.delivery_mode !== 'foreground');
}
/**
 * macOS background-first policy: foreground input and activation steal focus
 * (and can switch Spaces), so they need a background input on the same app
 * that the driver refused in this session.
 */
function foregroundGateRefusal(kind, input, attempted) {
    if (process.platform !== 'darwin')
        return;
    const payload = (input ?? {});
    const activation = kind === 'app_activate';
    const foregroundInput = FOREGROUND_GATED_INPUT_KINDS.has(kind) &&
        payload.scope !== 'desktop' &&
        payload.delivery_mode === 'foreground';
    if (!activation && !foregroundInput)
        return;
    const pid = targetPid(payload);
    if (pid !== undefined && attempted?.has(pid))
        return;
    const action = activation ? 'Activation' : 'Foreground input';
    return `${FOREGROUND_GATE_CODE}: ${action} was not sent. On macOS, try background input on this app's exact window first; foreground takes focus from the user and can switch desktop Spaces. A window covered by other windows is normal: computer_app_state with include_screenshot:true captures the exact window even when it is occluded, and background element_token or screenshot x/y input reaches it without bringing it forward. Shell screen captures show whatever is on top of the screen, not the target window. Foreground is accepted only after the driver refuses background input on this app's window. If a background action did not have the intended effect, re-ground it on a fresh screenshot of the exact window and retry in the background; when that keeps failing, stop and tell the user what could not be done.`;
}
function recordBackgroundRefusal(attempts, sessionId, kind, payload) {
    if (!isWindowBackgroundInput(kind, payload))
        return;
    const pid = targetPid(payload);
    if (pid === undefined)
        return;
    let pids = attempts.get(sessionId);
    if (!pids) {
        if (attempts.size >= MAX_TRACKED_SESSIONS) {
            const oldest = attempts.keys().next().value;
            if (oldest !== undefined)
                attempts.delete(oldest);
        }
        pids = new Set();
        attempts.set(sessionId, pids);
    }
    pids.add(pid);
}
/**
 * A short window ref (w1) becomes the driver's window_ref before anything else reads
 * the input, including a batch's items; an unknown one fails before any call.
 */
function withDriverWindowRefs(ctx, kind, input) {
    const observations = sessionObservations(ctx.sessionId);
    try {
        const resolved = resolveWindowRef(observations, (input ?? {}));
        if (!Array.isArray(resolved.actions))
            return resolved;
        const actions = resolved.actions.map((item) => resolveWindowRef(observations, item, resolved.pid));
        return { ...resolved, actions };
    }
    catch (error) {
        attachProgrammaticErrorData(error, thrownComputerUseData(error));
        throw describeCompletion(error, kind);
    }
}
const COMPLETION_SENTENCES = {
    not_started: 'The action was not started.',
    completed: 'The action completed before the error; do not repeat it.',
    unknown: 'The action may have run; read the window state before repeating it.',
};
/**
 * Observation tools only read the desktop (the same kinds the Computer Use
 * client treats as observations). A failed read cannot have changed anything,
 * so "the action may have run" would be false and only prompts a needless
 * re-read; their errors keep `completion` but get no sentence.
 */
const OBSERVATION_KINDS = new Set([
    'app_list',
    'window_list',
    'display_list',
    'desktop_state',
    'app_state',
    'verify_state',
]);
/**
 * A model sees only the message of a thrown error, not its `completion`.
 * Without it, it cannot tell whether an irreversible action (send, delete)
 * may already have happened, so it may repeat it or wrongly assume nothing
 * happened. The sentence is appended in place: the same error object keeps
 * its type, `code` and `completion` for every other consumer.
 */
function describeCompletion(error, kind) {
    if (!(error instanceof Error) || OBSERVATION_KINDS.has(kind))
        return error;
    const completion = Reflect.get(error, 'completion');
    const sentence = typeof completion === 'string' ? COMPLETION_SENTENCES[completion] : undefined;
    if (!sentence || error.message.endsWith(sentence))
        return error;
    const message = error.message.trimEnd();
    error.message =
        `${message}${/[.!?。]$/u.test(message) || !message ? ' ' : '. '}${sentence}`.trim();
    return error;
}
function windowTargetRecovery(error) {
    if (!(error instanceof Error))
        return;
    const reasons = {
        computer_window_not_found: 'The requested window is no longer in the current application window inventory. Its old window_ref and element tokens cannot be reused.',
        computer_ambiguous_window_target: 'The application has multiple windows; the intended window has not been identified.',
        computer_window_ref_required: 'An exact current application window is required for this operation.',
    };
    const reason = reasons[error.message];
    if (!reason)
        return;
    return `${error.message}: ${reason} Refresh computer_app_list if the process may have changed, then computer_window_list for that PID. Choose only an observed window_ref and inspect it with computer_app_state before taking a fresh element token. Never guess a neighboring window ID. If the intended window is closed, use computer_app_launch in background for that application or the known document URL, then observe again. On macOS, when the application has no window at all, open one with computer_key addressed by pid alone and its New Window shortcut (cmd+n) instead: an application with no window comes to the front when it opens a document. If no matching actionable window returns, stop and report the limitation. For an identified application needing foreground recovery, announce the focus change before activation or desktop recovery; respect an explicit background-only constraint. Never act on an unidentified window.`;
}
//# sourceMappingURL=tools.js.map