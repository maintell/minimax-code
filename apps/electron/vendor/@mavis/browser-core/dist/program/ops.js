import { platformModifier, splitKeyCombo } from '../browser-action-helpers.js';
import { MainFrameNavigationPending, pendingLoadFacts, pendingNavigationReport, pendingNavigationResult, } from '../browser-main-frame-load.js';
import { selectMutationFailure, SELECT_MUTATION_FUNCTION } from '../browser-extended-actions.js';
import { ensureMainFrameKnown, sendMainFrameNavigationCommand, watchMainFrameNavigation, } from '../browser-navigation-watch.js';
import { deliverInputRelease } from '../browser-held-input.js';
import { asString, cdp, delay, isRecord } from '../browser-state.js';
import { isBrowserOperationInterruption } from '../operation-timeout.js';
import { awaitMainFrameCommit, callOnceReady, isRetryablePageError, retryUntilOk, } from './actionability.js';
import { BrowserProgramError, notActionable, waitTimedOut } from './errors.js';
import { callAtBackendNode, callAtLocator, callProgramPage, pinLocatorNode, } from './locator-resolver.js';
import { runPageScript } from './page-evaluate.js';
import { describeProgramLocator, } from './types.js';
/** Actions wait this long for the element to become actionable, as the design says. */
const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
/** Navigations and explicit waits, the same as Playwright's defaults. */
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const READBACK_RETRY_MS = 50;
const READBACK_RETRIES = 2;
/** A check whose click reached the control waits this long for a state that follows a server answer. */
const CHECK_SETTLE_MS = 1_000;
const POLL_INTERVAL_MS = 50;
const MAX_READ_ALL_ROWS = 5_000;
const DEFAULT_READ_ALL_ROWS = 2_000;
/** Characters a readAll carries; the rest of the rows are reported as truncated. */
const READ_ALL_CHAR_BUDGET = 4 * 1024 * 1024;
const MAX_OBSERVE_ELEMENTS = 300;
function loadReached(readyState, wait) {
    return wait === 'load' ? readyState === 'complete' : readyState !== 'loading';
}
/**
 * Where a pointer action dispatches, in main-viewport pixels. A ref's element
 * in a frame whose place in the page could not be measured has only a point
 * in its frame's viewport: a click there would land on another element.
 */
function pointerPoint(located) {
    if (located.frameLocal === true ||
        typeof located.x !== 'number' ||
        typeof located.y !== 'number') {
        throw new BrowserProgramError('NOT_ACTIONABLE', 'The target is inside a frame whose position in the page could not be measured, so the pointer cannot be aimed at it.', {
            retryable: false,
            recovery: 'Locate it with page.locator(css), page.getByRole() or page.getByText() instead of the ref: locators reach into iframes.',
        });
    }
    return { x: located.x, y: located.y };
}
/** The page operations: conditions instead of fixed delays, no page summaries, no screenshots. */
export class BrowserProgramOps {
    host;
    constructor(host) {
        this.host = host;
    }
    get state() {
        return this.host.state;
    }
    /** Runs one op inside the session gate; the result follows the Browser Core result shape. */
    run(op) {
        switch (op.op) {
            case 'goto':
                return this.goto(op.url, op.wait ?? 'load', op.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
            case 'back':
                return this.back(op.wait ?? 'load', op.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
            case 'reload':
                return this.reload(op.wait ?? 'load', op.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
            case 'click':
            case 'dblclick':
                return this.click(op.target, op.op === 'dblclick' ? 2 : 1, this.actionTimeout(op));
            case 'hover':
                return this.hover(op.target, this.actionTimeout(op));
            case 'scrollIntoView':
                return this.scrollIntoView(op.target, this.actionTimeout(op));
            case 'check':
            case 'uncheck':
                return this.setChecked(op.target, op.op === 'check', this.actionTimeout(op));
            case 'fill':
                return this.fill(op.target, op.value, this.actionTimeout(op));
            case 'type':
                return this.type(op.target, op.value, this.actionTimeout(op));
            case 'press':
                return this.press(op.target, op.key, this.actionTimeout(op));
            case 'selectOption':
                return this.selectOption(op.target, op.values, this.actionTimeout(op));
            case 'read':
                return this.read(op.target, op.what, this.actionTimeout(op));
            case 'readAll':
                return this.readAll(op.target, op.fields, op.limit, this.actionTimeout(op));
            case 'rows':
                return this.rows(op);
            case 'waitFor':
                return this.waitFor(op);
            case 'waitForResponse':
                return this.waitForResponse(op.urlIncludes, op.afterSequence, op.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
            case 'consoleMessages':
                return this.consoleMessages(op);
            case 'networkRequests':
                return this.networkRequests(op);
            case 'observe':
                return this.observe(op.mode ?? 'interactive');
            case 'url':
            case 'title':
                return this.pageFact(op.op, this.actionTimeout(op));
            case 'screenshot':
                return this.screenshot(op.fullPage === true);
            case 'mouseClick':
                return this.mouseClick(op.x, op.y, op.button, op.clickCount);
            case 'mouseMove':
                return this.mouseMove(op.x, op.y);
            case 'mouseWheel':
                return this.mouseWheel(op.x, op.y, op.deltaX, op.deltaY);
            case 'keyDown':
            case 'mouseDown':
            case 'keyUp':
            case 'mouseUp':
                return this.holdOrLift(op);
            case 'releaseInput':
                return this.releaseInput();
            case 'evaluate':
                return runPageScript(this.host, op);
            default:
                throw new BrowserProgramError('INVALID_OP', `${op.op} does not run in the session gate.`);
        }
    }
    actionTimeout(op) {
        return op.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    }
    /** page.mouse.click: real input at viewport coordinates, no element and no actionability check. */
    async mouseClick(x, y, button, clickCount) {
        await awaitMainFrameCommit(this.state, Date.now() + DEFAULT_ACTION_TIMEOUT_MS);
        await this.state.beforePointerAction?.({ action: clickCount > 1 ? 'double_click' : 'click', point: { x, y } }, this.state.commandSignal);
        await this.host.enableNetworkForSubmit();
        await ensureMainFrameKnown(this.state);
        const watch = watchMainFrameNavigation(this.state);
        try {
            await this.host.dispatchMouse(x, y, 'mouseMoved');
            for (let current = 1; current <= clickCount; current += 1) {
                await this.host.dispatchMouse(x, y, 'mousePressed', { button, clickCount: current });
                await this.host.dispatchMouse(x, y, 'mouseReleased', { button, clickCount: current });
            }
            return this.writeResult(await watch.settle());
        }
        finally {
            watch.dispose();
        }
    }
    async mouseMove(x, y) {
        await awaitMainFrameCommit(this.state, Date.now() + DEFAULT_ACTION_TIMEOUT_MS);
        await this.state.beforePointerAction?.({ action: 'hover', point: { x, y } }, this.state.commandSignal);
        await this.host.dispatchMouse(x, y, 'mouseMoved');
        this.host.invalidateObservation();
        return { success: true, value: {}, effect: { dispatched: true } };
    }
    async mouseWheel(x, y, deltaX, deltaY) {
        await awaitMainFrameCommit(this.state, Date.now() + DEFAULT_ACTION_TIMEOUT_MS);
        await this.host.dispatchMouse(x, y, 'mouseWheel', { deltaX, deltaY });
        this.host.invalidateObservation();
        return { success: true, value: {}, effect: { dispatched: true } };
    }
    /**
     * keyboard.down / mouse.down: the key or button stays down for the ops that
     * follow (a game's movement, a drag) until the program lifts it with
     * keyboard.up / mouse.up, or ends. Lifting never waits for a pending load.
     */
    async holdOrLift(op) {
        const { input } = this.host;
        const lifting = op.op === 'keyUp' || op.op === 'mouseUp';
        // Lifting runs without control of the page: it only ever lifts what this
        // page's programs hold, never sends a stray keyup or mouseup to the page.
        if (lifting && !('key' in op ? input.isKeyHeld(op.key) : input.isButtonHeld(op.button))) {
            return { success: true, value: { released: [] } };
        }
        if (!lifting)
            await awaitMainFrameCommit(this.state, Date.now() + DEFAULT_ACTION_TIMEOUT_MS);
        if ('key' in op) {
            await input.key(op.op === 'keyDown' ? 'down' : 'up', op.key);
        }
        else {
            const type = op.op === 'mouseDown' ? 'mousePressed' : 'mouseReleased';
            await input.button(type, op.button, op.clickCount);
        }
        this.host.invalidateObservation();
        return { success: true, value: {}, effect: { dispatched: true } };
    }
    /**
     * Lifts every key and button the page's programs hold, on its own budget
     * like run_script's release. What did not reach the page stays on the
     * session, and the op ends as an interruption so Browser Core resends it on
     * the recovered connection (or recreates the page).
     */
    async releaseInput() {
        const { released, events } = this.host.input.takeRelease();
        const undelivered = await deliverInputRelease(this.state, events);
        if (undelivered.length > 0) {
            this.state.pendingInputRelease = undelivered;
            throw Object.assign(new Error(`BROWSER_OPERATION_TIMEOUT: held input could not be released (${released.join(', ')})`), { code: 'BROWSER_OPERATION_TIMEOUT' });
        }
        return { success: true, value: { released } };
    }
    async goto(url, wait, timeoutMs) {
        if (!/^https?:\/\//iu.test(url) && url !== 'about:blank') {
            throw new BrowserProgramError('INVALID_OP', 'goto needs an absolute http(s) URL.');
        }
        const deadline = Date.now() + timeoutMs;
        // Buffers the page's requests for waitForResponse from its first request on.
        await this.state.cdpHelper.startDOMListener(this.state.commandSignal);
        const before = this.state.mainFrameLoad?.pending ? undefined : await this.documentIdentity();
        return this.pendingIfSlow('page.goto', async () => {
            const navigation = await sendMainFrameNavigationCommand(this.state, 'Page.navigate', { url }, Math.max(1, deadline - Date.now()));
            if (navigation.errorText &&
                (navigation.errorText !== 'net::ERR_ABORTED' || navigation.isDownload === true)) {
                throw new BrowserProgramError('NAVIGATION_FAILED', navigation.errorText, {
                    recovery: 'Check the URL; the page was not loaded.',
                });
            }
            return this.settleNavigation(before, wait, deadline, navigation.errorText);
        });
    }
    /**
     * A GET the server answered whose document is still loading at the deadline
     * is a result with the pending load, not a timeout: the load goes on and the
     * next op waits for its commit (same as navigate and reload actions).
     */
    async pendingIfSlow(op, navigate) {
        try {
            return await navigate();
        }
        catch (error) {
            if (!(error instanceof MainFrameNavigationPending))
                throw error;
            this.host.invalidate();
            const result = pendingNavigationResult(op, error.load, {});
            return { ...result, value: { url: error.load.url ?? '', loaded: false, pending: true } };
        }
    }
    async back(wait, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        const history = await cdp(this.state, 'Page.getNavigationHistory');
        const index = history.currentIndex - 1;
        const entry = history.entries[index];
        if (!entry) {
            throw new BrowserProgramError('NO_HISTORY', 'There is no earlier page in this tab.', {
                recovery: 'Use page.goto(url) instead.',
            });
        }
        await cdp(this.state, 'Page.navigateToHistoryEntry', { entryId: entry.id });
        await this.host.waitForHistoryEntryReady({ index, entryId: entry.id }, Math.max(1, deadline - Date.now()));
        return this.settleNavigation(undefined, wait, deadline);
    }
    async reload(wait, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        const before = this.state.mainFrameLoad?.pending ? undefined : await this.documentIdentity();
        return this.pendingIfSlow('page.reload', async () => {
            await sendMainFrameNavigationCommand(this.state, 'Page.reload', { ignoreCache: false }, Math.max(1, deadline - Date.now()));
            return this.settleNavigation(before, wait, deadline);
        });
    }
    async documentIdentity() {
        const page = await callProgramPage(this.state, { kind: 'page' });
        return typeof page.url === 'string' && typeof page.timeOrigin === 'number'
            ? { url: page.url, timeOrigin: page.timeOrigin }
            : undefined;
    }
    async settleNavigation(before, wait, deadline, errorText) {
        try {
            await this.host.waitForDocumentReady((state) => !before || state.url !== before.url || state.timeOrigin !== before.timeOrigin, Math.max(1, deadline - Date.now()));
        }
        catch (error) {
            if (!errorText || error instanceof MainFrameNavigationPending)
                throw error;
            throw new BrowserProgramError('NAVIGATION_FAILED', errorText, {
                recovery: 'Check the URL; the page was not loaded.',
            });
        }
        let page = await callProgramPage(this.state, { kind: 'page' });
        let loaded = loadReached(page.readyState, wait);
        while (!loaded && Date.now() < deadline) {
            await delay(POLL_INTERVAL_MS, this.state.commandSignal);
            page = await callProgramPage(this.state, { kind: 'page' });
            loaded = loadReached(page.readyState, wait);
        }
        const url = asString(page.url);
        if (url.startsWith('chrome-error://')) {
            throw new BrowserProgramError('NAVIGATION_FAILED', 'Chrome rendered its error page.', {
                recovery: 'Check the URL and whether the site is reachable.',
            });
        }
        this.host.invalidate();
        const title = asString(page.title);
        return {
            success: true,
            url,
            title,
            value: { url, title, loaded },
            navigation: { detected: true, urlChanged: true, loaded, committed: true },
        };
    }
    async pointerClick(located, clickCount) {
        const { x, y } = pointerPoint(located);
        await this.state.beforePointerAction?.({ action: clickCount > 1 ? 'double_click' : 'click', point: { x, y } }, this.state.commandSignal);
        await this.host.dispatchMouse(x, y, 'mouseMoved');
        for (let current = 1; current <= clickCount; current += 1) {
            await this.host.dispatchMouse(x, y, 'mousePressed', { button: 'left', clickCount: current });
            await this.host.dispatchMouse(x, y, 'mouseReleased', { button: 'left', clickCount: current });
        }
    }
    /** The result of a write that may navigate: what browser events showed, never a page read. */
    writeResult(facts, extra = {}) {
        this.host.invalidateObservation();
        const load = facts.committed || facts.sameDocument ? undefined : this.state.mainFrameLoad?.pending;
        const navigation = load || facts.detected
            ? {
                detected: true,
                ...(facts.url ? { url: facts.url } : {}),
                ...(facts.sameDocument ? { sameDocument: true } : {}),
                ...(facts.committed ? { committed: true } : {}),
                ...(load ? pendingLoadFacts(load) : {}),
            }
            : undefined;
        return {
            success: true,
            value: { ...(navigation ? { navigation } : {}), ...extra },
            effect: { dispatched: true },
            ...(navigation ? { navigation } : {}),
            ...(facts.url ? { url: facts.url } : {}),
        };
    }
    async click(target, clickCount, timeoutMs) {
        const located = await retryUntilOk(this.state, target, { kind: 'probe', checks: { enabled: true, pointer: true } }, timeoutMs);
        await this.host.enableNetworkForSubmit();
        await ensureMainFrameKnown(this.state);
        const watch = watchMainFrameNavigation(this.state);
        try {
            await this.pointerClick(located, clickCount);
            const facts = await watch.settle();
            return {
                ...this.writeResult(facts),
                ...(located.opensNewTab === true ? { opensNewTab: true } : {}),
            };
        }
        finally {
            watch.dispose();
        }
    }
    async hover(target, timeoutMs) {
        const located = await retryUntilOk(this.state, target, { kind: 'probe', checks: { pointer: true } }, timeoutMs);
        const { x, y } = pointerPoint(located);
        await this.state.beforePointerAction?.({ action: 'hover', point: { x, y } }, this.state.commandSignal);
        await this.host.dispatchMouse(x, y, 'mouseMoved');
        this.host.invalidateObservation();
        return { success: true, value: {}, effect: { dispatched: true } };
    }
    /**
     * locator.scrollIntoViewIfNeeded(): waits for the element to be visible and
     * scrolls it to the middle of the viewport unless it is already in view, as
     * Playwright's does; covered or moving elements are fine. Bench: 20 programs
     * failed calling it (lazy review sections, a screenshot of one block).
     */
    async scrollIntoView(target, timeoutMs) {
        await retryUntilOk(this.state, target, { kind: 'probe', checks: { scroll: true } }, timeoutMs);
        this.host.invalidateObservation();
        return { success: true, value: {} };
    }
    async setChecked(target, checked, timeoutMs) {
        const before = await retryUntilOk(this.state, target, { kind: 'checkState' }, timeoutMs);
        if (before.checkable !== true) {
            throw new BrowserProgramError('TARGET_NOT_CHECKABLE', 'The target is not a checkbox or radio.', {
                recovery: 'Locate the checkbox or radio itself, or use click().',
            });
        }
        if (before.checked === checked) {
            return { success: true, value: { checked }, effect: { dispatched: false } };
        }
        const located = await retryUntilOk(this.state, target, { kind: 'probe', checks: { enabled: true, pointer: true, labelFallback: true } }, timeoutMs);
        // The read-back and the fallback act on the element the click aimed at: a
        // locator such as `input:not(:checked)` names the next box once this one is checked.
        const pinned = await pinLocatorNode(this.state, target).catch((error) => {
            if (isBrowserOperationInterruption(error))
                throw error;
            return undefined;
        });
        const at = pinned
            ? (request) => callAtBackendNode(this.state, pinned.backendNodeId, { ...request, chain: [] }, pinned.sessionId ? { sessionId: pinned.sessionId } : {})
            : undefined;
        // Whether the pointer click reaches the control (or one of its labels):
        // one that did must not be clicked again, its state may follow a server answer.
        await at?.({ kind: 'armClick' }).catch((error) => {
            if (isBrowserOperationInterruption(error))
                throw error;
        });
        await this.host.enableNetworkForSubmit();
        await ensureMainFrameKnown(this.state);
        // A checkbox whose change handler loads another URL (filter facets)
        // replaces the document: report the navigation like a click instead of
        // reading back a control that is gone.
        const watch = watchMainFrameNavigation(this.state);
        try {
            await this.pointerClick(located, 1);
            const facts = await watch.settle();
            if (facts.detected && !facts.sameDocument)
                return this.writeResult(facts, { checked });
        }
        finally {
            watch.dispose();
        }
        this.host.invalidateObservation();
        // A radio cannot be unchecked at all: no fallback click for that.
        const after = at
            ? await this.pinnedCheckState(at, checked, checked || before.type !== 'radio')
            : undefined;
        if (after?.checked === checked) {
            return { success: true, value: { checked }, effect: { dispatched: true } };
        }
        const action = checked ? 'check' : 'uncheck';
        if (!after) {
            // The page replaced the control, or it could not be pinned: nothing is
            // clicked again, and no other element's state, nor the detached old
            // node's, stands in for its own.
            return {
                success: false,
                code: 'CHECK_STATE_UNCONFIRMED',
                error: `The ${action} was dispatched, but the control it reached could not be read back.`,
                recovery: 'The click may have applied. Read the page before retrying.',
                effect: { dispatched: true },
            };
        }
        if (after.reached === true || after.reachUnknown === true) {
            return {
                success: false,
                code: 'CHECK_STATE_UNCONFIRMED',
                error: after.reached === true
                    ? `The ${action} reached the control, but it is still ${after.checked === true ? 'checked' : 'unchecked'} ${CHECK_SETTLE_MS} ms later.`
                    : `The ${action} was dispatched, but the control is still ${after.checked === true ? 'checked' : 'unchecked'}; whether the click reached it is unknown.`,
                recovery: 'A control that follows a server answer may still change. Read it before retrying: clicking it again could toggle it back.',
                effect: { dispatched: true },
            };
        }
        return {
            success: false,
            code: 'CHECK_STATE_NOT_APPLIED',
            error: `The ${action} was dispatched, but the control is ${after.checked === true ? 'checked' : 'unchecked'}.`,
            recovery: 'The page may reject or control this field; read it before retrying.',
            effect: { dispatched: true },
        };
    }
    /**
     * The state of the control a check clicked, read from that node only. A
     * click that reached the control is never repeated: a control that follows a
     * server answer gets up to CHECK_SETTLE_MS to show it (`reached` in the
     * answer when it does not). Only a click that provably missed (a styled
     * label of another control) gets one direct activation; one whose reach is
     * unknown (`reachUnknown`: not armed, or a page handler stopped every click
     * before our listeners) gets none. A node the page took
     * out (detached, though CDP still resolves it while JavaScript holds it, or
     * gone) reads as undefined and gets no fallback click: its old handlers could
     * send the write a second time.
     */
    async pinnedCheckState(at, checked, canFallBack) {
        try {
            // Removes the listener whatever the state: read before anything else.
            const { reached } = await at({ kind: 'clickReached' });
            let after = await at({ kind: 'checkState' });
            if (after.connected === false)
                return undefined;
            if (after.checked === checked)
                return after;
            if (reached === true) {
                const deadline = Date.now() + CHECK_SETTLE_MS;
                while (after.checked !== checked && Date.now() < deadline) {
                    await delay(POLL_INTERVAL_MS, this.state.commandSignal);
                    after = await at({ kind: 'checkState' });
                    if (after.connected === false)
                        return undefined;
                }
                return after.checked === checked ? after : { ...after, reached: true };
            }
            // Unknown (undefined): whether the click reached it is unknown, so no second click.
            if (reached !== false)
                return { ...after, reachUnknown: true };
            if (!canFallBack)
                return after;
            if ((await at({ kind: 'activate' })).connected === false)
                return undefined;
            const again = await at({ kind: 'checkState' });
            return again.connected === false ? undefined : again;
        }
        catch (error) {
            if (error instanceof BrowserProgramError && error.code === 'STALE_ELEMENT_REF')
                return undefined;
            throw error;
        }
    }
    async fill(target, value, timeoutMs) {
        const generation = this.state.generation;
        const prepared = await retryUntilOk(this.state, target, { kind: 'prepareFill', value }, timeoutMs);
        if (prepared.mode === 'value') {
            this.host.invalidateObservation();
            if (asString(prepared.actual) === value) {
                return { success: true, value: { value }, effect: { dispatched: true } };
            }
            return {
                success: false,
                code: 'ACTION_EFFECT_MISMATCH',
                error: `The field normalized the value to ${JSON.stringify(prepared.actual)}.`,
                recovery: 'Use the format this input type accepts, for example YYYY-MM-DD for a date.',
                actual: prepared.actual,
                effect: { dispatched: true },
            };
        }
        // The text goes to whatever holds focus when it is inserted: a field whose
        // focus handler hands focus on (to an amount field, a search box) would get
        // it in another field. The read-back reads the field itself, not the focus;
        // a field the page re-rendered on input is read through the locator again.
        const pinned = await pinLocatorNode(this.state, target).catch((error) => {
            if (isBrowserOperationInterruption(error))
                throw error;
            return undefined;
        });
        const at = async (request) => {
            if (!pinned)
                return callAtLocator(this.state, target, request);
            try {
                return await callAtBackendNode(this.state, pinned.backendNodeId, { ...request, chain: [] }, pinned.sessionId ? { sessionId: pinned.sessionId } : {});
            }
            catch (error) {
                if (!(error instanceof BrowserProgramError && error.code === 'STALE_ELEMENT_REF')) {
                    throw error;
                }
                return callAtLocator(this.state, target, request);
            }
        };
        if ((await at({ kind: 'focused' })).focused !== true) {
            throw notActionable(describeProgramLocator(target), 'not_focusable', timeoutMs);
        }
        // A code editor selects all on its own key and takes the text as a paste:
        // inserted text is typed, and Monaco indents each new line.
        const codeEditor = prepared.mode === 'codeEditor';
        if (codeEditor)
            await this.host.dispatchKey('a', ['Control']);
        if (value === '')
            await this.host.dispatchKey('Backspace', []);
        else if (!codeEditor || (await at({ kind: 'pasteCodeEditor', value })).pasted !== true) {
            await cdp(this.state, 'Input.insertText', { text: value });
        }
        return this.verifyFill(value, generation, at);
    }
    /** A controlled field may apply the value a tick later, so a mismatch is read again twice. */
    async verifyFill(value, generation, at) {
        this.host.invalidateObservation();
        if (this.state.generation !== generation)
            return unexpectedNavigationResult();
        let check = await at({ kind: 'fillCheck', expected: value });
        for (let retry = 0; check.matches !== true && retry < READBACK_RETRIES; retry += 1) {
            await delay(READBACK_RETRY_MS, this.state.commandSignal);
            if (this.state.generation !== generation)
                return unexpectedNavigationResult();
            check = await at({ kind: 'fillCheck', expected: value });
        }
        if (check.matches === true) {
            return { success: true, value: { value }, effect: { dispatched: true, verified: true } };
        }
        return {
            success: false,
            code: 'ACTION_EFFECT_MISMATCH',
            error: `After filling, the field holds ${typeof check.actual === 'string' ? JSON.stringify(check.actual) : 'a different value'}.`,
            recovery: 'The page reformats or rejects this value. Read the field and decide; for a rich editor, end the program and use the single-step fill action on its ref.',
            ...(typeof check.actual === 'string' ? { actual: check.actual } : {}),
            effect: { dispatched: true, verified: false },
        };
    }
    async type(target, value, timeoutMs) {
        const focused = target
            ? await retryUntilOk(this.state, target, { kind: 'focus' }, timeoutMs)
            : undefined;
        // A code editor takes the text as a paste, kept as it is (see fill),
        // whether addressed by locator or typed at the currently focused editor.
        const pasted = value !== '' &&
            (target !== undefined
                ? focused?.codeEditor === true &&
                    (await callAtLocator(this.state, target, { kind: 'pasteCodeEditor', value })).pasted ===
                        true
                : (await callProgramPage(this.state, { kind: 'pasteFocusedCodeEditor', value })).pasted ===
                    true);
        if (!pasted)
            await cdp(this.state, 'Input.insertText', { text: value });
        this.host.invalidateObservation();
        return { success: true, value: {}, effect: { dispatched: true } };
    }
    async press(target, combo, timeoutMs) {
        const parts = splitKeyCombo(combo);
        const key = parts.at(-1) ?? combo;
        // Before focusing anything: a refused press changes nothing on the page.
        this.host.input.assertNotHeld(key);
        if (target)
            await retryUntilOk(this.state, target, { kind: 'focus' }, timeoutMs);
        await this.host.enableNetworkForSubmit();
        await ensureMainFrameKnown(this.state);
        const watch = watchMainFrameNavigation(this.state);
        try {
            await this.host.dispatchKey(key, parts.slice(0, -1).map(platformModifier));
            return this.writeResult(await watch.settle());
        }
        finally {
            watch.dispose();
        }
    }
    async selectOption(target, values, timeoutMs) {
        const startedAt = Date.now();
        await ensureMainFrameKnown(this.state);
        // A select whose change handler loads another URL (sort or page-size
        // pickers) navigates right after the selection: report it like a click.
        const watch = watchMainFrameNavigation(this.state);
        try {
            const answer = await retryUntilOk(this.state, target, { kind: 'select', values }, timeoutMs, SELECT_MUTATION_FUNCTION);
            const mutation = answer.mutation;
            const refused = selectMutationFailure(mutation, values, startedAt, undefined);
            if (refused)
                return refused;
            const selected = mutation?.selectedValues ?? [];
            const wanted = mutation?.resolvedValues ?? values;
            const facts = await watch.settle();
            if (facts.detected && !facts.sameDocument) {
                return this.writeResult(facts, { values: selected });
            }
            this.host.invalidateObservation();
            if (selected.length === wanted.length && wanted.every((value) => selected.includes(value))) {
                return { success: true, value: { values: selected }, effect: { dispatched: true } };
            }
        }
        finally {
            watch.dispose();
        }
        return {
            success: false,
            code: 'SELECT_STATE_NOT_APPLIED',
            error: 'A page script changed the selection right after it was made.',
            recovery: 'Read the select before retrying.',
            effect: { dispatched: true },
        };
    }
    async read(target, what, timeoutMs) {
        if (what === 'count') {
            const counted = await callOnceReady(this.state, target, { kind: 'count' }, timeoutMs, (response) => response.count === 0);
            return { success: true, value: counted.count ?? 0, visibleCount: counted.visible };
        }
        if (what === 'visible' || what === 'enabled' || what === 'checked') {
            // A control that is not there is not visible, enabled or checked; a program's
            // "is there a next page" check must not wait out a timeout or throw.
            const state = await callOnceReady(this.state, target, { kind: 'read', what }, timeoutMs, (response) => response.error === 'not_found');
            return { success: true, value: state.error === 'not_found' ? false : state.value };
        }
        const answer = await retryUntilOk(this.state, target, { kind: 'read', what }, timeoutMs);
        return { success: true, value: answer.value };
    }
    async readAll(target, fields, limit, timeoutMs) {
        const answer = await callOnceReady(this.state, target, {
            kind: 'readAll',
            fields,
            limit: Math.min(limit ?? DEFAULT_READ_ALL_ROWS, MAX_READ_ALL_ROWS),
            budget: READ_ALL_CHAR_BUDGET,
        }, timeoutMs, (response) => response.total === 0);
        return {
            success: true,
            value: {
                rows: answer.rows ?? [],
                total: answer.total ?? 0,
                truncated: answer.truncated === true,
            },
        };
    }
    async rows(op) {
        const [first] = op.target.chain;
        if (op.target.chain.length !== 1 || first?.by !== 'css') {
            throw new BrowserProgramError('INVALID_OP', 'rows() needs a plain page.locator(css) target.', {
                recovery: 'Use readAll() or allTextContents() for other locators.',
            });
        }
        await awaitMainFrameCommit(this.state, Date.now() + (op.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS));
        const page = await this.host.query({
            kind: 'rows',
            selector: first.selector,
            ...(op.fields ? { fields: op.fields } : {}),
            ...(op.limit === undefined ? {} : { limit: op.limit }),
            ...(op.offset === undefined ? {} : { offset: op.offset }),
            ...(op.maxChars === undefined ? {} : { maxChars: op.maxChars }),
        });
        if (!isRecord(page))
            throw new BrowserProgramError('BROWSER_OP_FAILED', 'rows returned nothing.');
        if (page.success === false)
            return page;
        return {
            success: true,
            value: {
                rows: page.rows ?? [],
                totalRows: page.totalRows ?? 0,
                ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
            },
        };
    }
    async waitFor(op) {
        const timeoutMs = op.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
        const deadline = Date.now() + timeoutMs;
        const what = describeWait(op.target, op.state, op.url, op.text, op.load);
        for (;;) {
            await awaitMainFrameCommit(this.state, Math.max(deadline, Date.now() + 1));
            if (await this.waitConditionMet(op))
                return { success: true, value: { waited: true } };
            if (Date.now() >= deadline)
                throw waitTimedOut(what, timeoutMs);
            await delay(POLL_INTERVAL_MS, this.state.commandSignal);
        }
    }
    async waitConditionMet(op) {
        if (op.url !== undefined || op.text !== undefined || op.load !== undefined) {
            const page = await callProgramPage(this.state, {
                kind: 'page',
                ...(op.url === undefined ? {} : { url: op.url }),
                ...(op.text === undefined ? {} : { text: op.text }),
            }).catch((error) => {
                if (isRetryablePageError(error))
                    return undefined;
                throw error;
            });
            if (!page)
                return false;
            if (op.url !== undefined && page.urlMatches !== true)
                return false;
            if (op.text !== undefined && page.textFound !== true)
                return false;
            if (op.load !== undefined && !loadReached(page.readyState, op.load))
                return false;
        }
        if (!op.target)
            return true;
        const state = await callAtLocator(this.state, op.target, {
            kind: 'state',
            state: op.state ?? 'visible',
        }).catch((error) => {
            if (isRetryablePageError(error))
                return undefined;
            throw error;
        });
        if (state?.error === 'invalid') {
            throw new BrowserProgramError('LOCATOR_INVALID', state.message ?? 'The locator of this wait is invalid.');
        }
        return state?.met === true;
    }
    async waitForResponse(urlIncludes, afterSequence, timeoutMs) {
        const result = await this.host.waitFor({
            kind: 'network',
            filter: urlIncludes,
            timeout: timeoutMs,
            ...(afterSequence === undefined ? {} : { afterSequence }),
        });
        if (!isRecord(result))
            throw new BrowserProgramError('BROWSER_OP_FAILED', 'wait returned nothing.');
        if (result.success === false) {
            return result.code === 'ACTION_TIMEOUT' ? { ...result, code: 'TIMEOUT' } : result;
        }
        return { success: true, value: result.entry ?? {} };
    }
    async consoleMessages(op) {
        await awaitMainFrameCommit(this.state, Date.now() + (op.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS));
        const page = await this.host.query({
            kind: 'console',
            ...(op.levels ? { levels: op.levels } : {}),
            ...(op.filter === undefined ? {} : { filter: op.filter }),
            limit: op.limit ?? 50,
        });
        if (!isRecord(page))
            throw new BrowserProgramError('BROWSER_OP_FAILED', 'consoleMessages returned nothing.');
        if (page.success === false)
            return page;
        const entries = Array.isArray(page.entries)
            ? page.entries.filter(isRecord).map((entry) => ({
                sequence: entry.sequence,
                level: asString(entry.level),
                source: asString(entry.source),
                message: asString(entry.message),
                ...(typeof entry.url === 'string' && entry.url ? { url: entry.url } : {}),
                ...(typeof entry.lineNumber === 'number' ? { lineNumber: entry.lineNumber } : {}),
            }))
            : [];
        return {
            success: true,
            url: page.url,
            value: entries,
        };
    }
    async networkRequests(op) {
        await awaitMainFrameCommit(this.state, Date.now() + (op.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS));
        const page = await this.host.query({
            kind: 'network',
            ...(op.status ? { status: op.status } : {}),
            ...(op.resourceTypes ? { resourceTypes: op.resourceTypes } : {}),
            ...(op.filter === undefined ? {} : { filter: op.filter }),
            ...(op.afterSequence === undefined ? {} : { afterSequence: op.afterSequence }),
            limit: op.limit ?? 50,
        });
        if (!isRecord(page))
            throw new BrowserProgramError('BROWSER_OP_FAILED', 'networkRequests returned nothing.');
        if (page.success === false)
            return page;
        const entries = Array.isArray(page.entries)
            ? page.entries.filter(isRecord).map((entry) => ({
                sequence: entry.sequence,
                method: asString(entry.method),
                url: asString(entry.url),
                resourceType: asString(entry.resourceType),
                outcome: asString(entry.outcome),
                ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
                ...(typeof entry.failureReason === 'string' && entry.failureReason
                    ? { failureReason: entry.failureReason }
                    : {}),
                ...(typeof entry.durationMs === 'number' ? { durationMs: entry.durationMs } : {}),
                ...(entry.interrupted === true ? { interrupted: true } : {}),
            }))
            : [];
        return {
            success: true,
            url: page.url,
            value: {
                entries,
                lastSequence: typeof page.lastSequence === 'number' ? page.lastSequence : 0,
                ...(page.truncated === true ? { truncated: true } : {}),
                ...(typeof page.notice === 'string' && page.notice ? { notice: page.notice } : {}),
            },
        };
    }
    async observe(mode) {
        const page = await this.host.inspect({ limit: MAX_OBSERVE_ELEMENTS });
        if (!isRecord(page))
            throw new BrowserProgramError('BROWSER_OP_FAILED', 'observe read nothing.');
        const elements = Array.isArray(page.elements) ? page.elements.filter(isRecord) : [];
        const compact = elements.map((element) => {
            const attributes = isRecord(element.attributes) ? element.attributes : {};
            const name = asString(element.text) || asString(attributes['aria-label']);
            return {
                ref: asString(element.ref),
                role: asString(element.role),
                ...(name ? { name } : {}),
                ...(typeof element.value === 'string' ? { value: element.value } : {}),
                ...(typeof element.checked === 'boolean' ? { checked: element.checked } : {}),
            };
        });
        const semanticTree = isRecord(page.semanticTree) ? page.semanticTree : undefined;
        return {
            success: true,
            url: page.url,
            title: page.title,
            value: {
                url: page.url,
                title: page.title,
                elements: compact,
                ...(page.truncated === true ? { truncated: true } : {}),
                ...(mode === 'outline' && Array.isArray(semanticTree?.roots)
                    ? { outline: renderOutline(semanticTree.roots) }
                    : {}),
            },
        };
    }
    /**
     * page.url() and page.title() answer even while a new document is still
     * loading (as Playwright's do): after waiting for the commit within the op
     * timeout, a load still pending gets the committed entry from the browser's
     * history, which needs no renderer, and the step says the page shown is the
     * one from before that load. Bench: 23 programs failed on page.url() after
     * a forum submit whose next page took 40 s.
     */
    async pageFact(fact, timeoutMs) {
        const load = this.state.mainFrameLoad;
        if (load?.pending)
            await load.waitForCommit(timeoutMs, this.state.commandSignal);
        const pending = load?.pending;
        if (pending) {
            const history = await cdp(this.state, 'Page.getNavigationHistory');
            const entry = history.entries[history.currentIndex];
            return {
                success: true,
                url: entry?.url ?? '',
                value: (fact === 'url' ? entry?.url : entry?.title) ?? '',
                pendingNavigation: pendingNavigationReport(pending),
            };
        }
        const page = await callProgramPage(this.state, { kind: 'page' });
        return { success: true, url: asString(page.url), value: asString(page[fact]) };
    }
    async screenshot(fullPage) {
        const shot = await this.host.screenshot({ scope: fullPage ? 'fullPage' : 'viewport' });
        if (!isRecord(shot))
            throw new BrowserProgramError('BROWSER_OP_FAILED', 'screenshot failed.');
        return shot.success === false ? shot : { ...shot, success: true, value: shot };
    }
}
function unexpectedNavigationResult() {
    return {
        success: false,
        code: 'UNEXPECTED_NAVIGATION',
        error: 'Input changed the active page unexpectedly.',
        effect: { dispatched: true, verified: false },
        navigation: { detected: true },
    };
}
function describeWait(target, state, url, text, load) {
    return [
        ...(target ? [`the element to be ${state ?? 'visible'}`] : []),
        ...(url === undefined ? [] : ['the URL']),
        ...(text === undefined ? [] : ['the text']),
        ...(load ? [`the ${load} state`] : []),
    ].join(', ');
}
/** The semantic tree as indented lines with refs, for a model that looks at the page once. */
function renderOutline(roots) {
    const lines = [];
    const visit = (node, depth) => {
        if (!isRecord(node))
            return;
        const name = asString(node.name) || asString(node.text);
        lines.push(`${'  '.repeat(depth)}- ${asString(node.role)}${name ? ` ${JSON.stringify(name)}` : ''}${asString(node.ref) ? ` [${asString(node.ref)}]` : ''}`);
        if (Array.isArray(node.children))
            for (const child of node.children)
                visit(child, depth + 1);
    };
    for (const root of roots)
        visit(root, 0);
    return lines.join('\n');
}
//# sourceMappingURL=ops.js.map