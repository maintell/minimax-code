import { setImmediate as nextTick } from 'node:timers/promises';
import vm from 'node:vm';
import { checkRenderTreeLimits, createRenderTreeValidator, ELEMENT_CATALOG, ISLAND_INNER_ELEMENTS, ISLAND_INNER_TREE_LIMITS, ISLAND_LIMITS, isElementName, isHeldPlaceholder, isSurfaceToHostMessage, jsonEqual, parseIslandPlainJson, } from '@mavis/shared/plugin-extension';
import { settleInBackground } from '../../../../infra/async/settle.js';
import { createHardenedContext } from '../../host/realm/boundary.js';
import { islandIdentity } from '../../host/render/tree-guard.js';
import { findNodes } from '../../sdk/testing/query.js';
const FALLBACK = Object.freeze({ type: 'host' });
const INITIAL_GRID = { columns: 80, rows: 24 };
const NO_LISTENERS = { pointer: false, key: false };
const MAX_INPUT_RETRIES = 3;
const validate = createRenderTreeValidator({ ...ISLAND_INNER_TREE_LIMITS, maxBytes: Number.MAX_SAFE_INTEGER }, { elements: ISLAND_INNER_ELEMENTS, coreKind: 'none' });
const INSTALL_TRAMPOLINE = new vm.Script(`
  ((receive, take) => {
    delete globalThis.__MCODE_SURFACE_BOOT__;
    delete globalThis.__MCODE_SURFACE_DRIVER__;
    delete globalThis.__mcodeTakeSurfaceMessage;
    Object.defineProperty(globalThis, '__mcodeRunSurfaceTurn', {
      value: () => {
        const message = take();
        if (message !== undefined) receive(message);
      },
    });
  })(globalThis.__MCODE_SURFACE_DRIVER__.receive, globalThis.__mcodeTakeSurfaceMessage);
`, { filename: 'mcode-extension:surface-install' });
const RECEIVE = new vm.Script('__mcodeRunSurfaceTurn()', {
    filename: 'mcode-extension:surface-receive',
});
/** One context and one lazily loaded module table per plugin on this mounted site. */
class SurfaceVm {
    syncTimeoutMs;
    context;
    options;
    inbox = [];
    receiving = false;
    malformed = false;
    message;
    phase = 'load';
    constructor(plugin, code, syncTimeoutMs, onAsync) {
        this.syncTimeoutMs = syncTimeoutMs;
        this.options = { timeout: syncTimeoutMs };
        const { context } = createHardenedContext(`mcode-extension:surface:${plugin}`, {
            __MCODE_SURFACE_BOOT__: {
                limits: ISLAND_LIMITS,
                host: {
                    send: (message) => {
                        const copy = structuredClone(message);
                        if (!isSurfaceToHostMessage(copy)) {
                            this.malformed = true;
                            if (!this.receiving)
                                onAsync(undefined);
                        }
                        else if (this.receiving) {
                            this.inbox.push(copy);
                        }
                        else {
                            onAsync([copy]);
                        }
                    },
                    onMountRender: () => {
                        this.phase = 'render';
                    },
                },
            },
            __mcodeTakeSurfaceMessage: () => {
                const message = this.message;
                this.message = undefined;
                return message;
            },
        }, { microtaskMode: 'afterEvaluate' });
        this.context = context;
        new vm.Script(code, { filename: `${plugin}:surface-bundle` }).runInContext(context, this.options);
        INSTALL_TRAMPOLINE.runInContext(context, this.options);
        this.inbox.length = 0;
    }
    receive(message) {
        if (this.malformed)
            return undefined;
        this.phase = phaseOf(message);
        this.message = message;
        this.receiving = true;
        try {
            RECEIVE.runInContext(this.context, this.options);
            return this.malformed ? undefined : this.inbox.splice(0);
        }
        catch {
            if (this.malformed)
                return undefined;
            // A thrown realm object can have author getters. Inspecting it outside the VM is unsafe.
            return [
                {
                    type: 'fault',
                    id: message.id,
                    phase: this.phase,
                    reason: `Surface VM entry failed or exceeded its ${this.syncTimeoutMs} ms sync timeout`,
                },
            ];
        }
        finally {
            this.receiving = false;
            this.message = undefined;
            this.inbox.length = 0;
        }
    }
}
function phaseOf(message) {
    switch (message.type) {
        case 'mount':
            return 'load';
        case 'resize':
        case 'setProps':
        case 'render':
            return 'render';
        default:
            return 'run';
    }
}
/** Test renderer for the Island part of a real host publication. */
export class IslandRunner {
    host;
    site;
    timers;
    instances = new Map();
    publishedNodes = new WeakMap();
    frames = new Map();
    attempts = new Map();
    faults = [];
    pump;
    syncTimeoutMs;
    flushing;
    asyncDirty = false;
    attemptId = 0;
    callId = 0;
    constructor(host, site, timers, options) {
        this.host = host;
        this.site = site;
        this.timers = timers;
        this.syncTimeoutMs = options.syncTimeoutMs;
        this.pump =
            options.pump ??
                (async () => {
                    if (!(await this.flush()))
                        await nextTick();
                });
    }
    reconcile(render) {
        const live = new Set();
        if (render?.kind === 'tree') {
            for (const { node } of findNodes(render.tree, { type: 'Island' })) {
                if (node.type !== 'Island')
                    continue;
                const id = node.props.incarnation;
                if (typeof id !== 'number')
                    continue;
                live.add(id);
                this.publishedNodes.set(node, id);
                this.update(node, id, render.islandBundles);
            }
        }
        for (const [id, instance] of this.instances) {
            if (live.has(id))
                continue;
            this.retire(instance);
            this.instances.delete(id);
        }
    }
    // Bound by the driver because it is passed directly to the query walker.
    tree = (node) => this.instanceOf(node)?.attempt?.tree ?? FALLBACK;
    dispatch(target, interaction) {
        const { key, plugin } = typeof target === 'string' ? { key: target, plugin: undefined } : target;
        const matches = [...this.instances.values()].filter(({ ref }) => ref.islandKey === key && (plugin === undefined || plugin === ref.pluginId));
        if (matches.length > 1)
            throw new Error(`Island key "${key}" is ambiguous. Pass { plugin, key }.`);
        const instance = matches[0];
        if (!instance)
            throw new Error(`No mounted Island matches "${key}".`);
        const attempt = instance.attempt;
        if (interaction.type === 'resize') {
            const { columns, rows } = interaction;
            if (![columns, rows].every((size) => Number.isSafeInteger(size) && size >= 0)) {
                throw new RangeError('Island size must use non-negative integer columns and rows.');
            }
            const grid = { columns, rows };
            if (jsonEqual(instance.grid, grid))
                return;
            instance.grid = grid;
            if (attempt)
                this.draw(instance, attempt, { type: 'resize', ...grid });
        }
        else if (attempt?.listeners[interaction.type]) {
            this.send(instance, attempt, { ...structuredClone(interaction), id: attempt.id });
        }
    }
    async held(node, gestures) {
        const instance = this.instanceOf(node);
        const attempt = instance?.attempt;
        if (!instance || !attempt)
            throw new Error('The Island is no longer rendered.');
        // An Input sends its edit and submit from one tree, before a scheduled redraw drops either.
        let pending = 0;
        const settled = Promise.all(gestures.map(({ handle, value }) => {
            if (instance.attempt !== attempt)
                return false;
            const callId = ++this.callId;
            return new Promise((resolve) => {
                pending += 1;
                attempt.held.set(callId, (ok) => {
                    pending -= 1;
                    resolve(ok);
                });
                this.send(instance, attempt, {
                    type: 'held',
                    id: attempt.id,
                    callId,
                    handle,
                    ...(value === undefined ? {} : { value }),
                });
            });
        }));
        // An async callback may need a redraw or host reply before it can settle.
        while (pending > 0)
            await this.pump();
        await settled;
    }
    /** Work produced by a surface turn gets drained between clock ticks and before helpers return. */
    async flush() {
        if (this.flushing)
            return this.flushing;
        this.flushing = this.flushOnce();
        try {
            return await this.flushing;
        }
        finally {
            this.flushing = undefined;
        }
    }
    async flushOnce() {
        const dirty = this.asyncDirty;
        this.asyncDirty = false;
        const faults = this.faults.splice(0);
        const dispatchedFaults = faults.length > 0;
        for (const fault of faults) {
            settleInBackground(this.host.islandFault(fault));
        }
        const { drew, dispatchedPosts } = this.flushAttempts();
        // A host hook may be waiting for the same fake clock this flush is driving.
        if (dispatchedFaults || dispatchedPosts)
            await Promise.resolve();
        return dirty || drew || dispatchedFaults || dispatchedPosts || this.asyncDirty;
    }
    flushAttempts() {
        let drew = false;
        let dispatchedPosts = false;
        for (const instance of this.instances.values()) {
            const attempt = instance.attempt;
            if (!attempt)
                continue;
            if (attempt.scheduled) {
                drew = true;
                this.draw(instance, attempt, { type: 'render' });
            }
            if (instance.attempt !== attempt || attempt.post === undefined)
                continue;
            const post = attempt.post;
            attempt.post = undefined;
            dispatchedPosts = true;
            settleInBackground(this.post(instance, attempt, post));
        }
        return { drew, dispatchedPosts };
    }
    close() {
        for (const instance of this.instances.values())
            this.retire(instance);
        this.instances.clear();
        this.frames.clear();
        this.faults.length = 0;
    }
    instanceOf(node) {
        const id = this.publishedNodes.get(node);
        return id === undefined ? undefined : this.instances.get(id);
    }
    update(node, incarnation, bundles) {
        const props = (node.props.props ?? {});
        const current = this.instances.get(incarnation);
        if (current) {
            if (jsonEqual(current.outerProps, props))
                return;
            current.outerProps = props;
            current.props = props;
            if (current.attempt)
                this.draw(current, current.attempt, { type: 'setProps', props });
            else if (current.retries > 0) {
                current.retries -= 1;
                this.mount(current);
            }
            return;
        }
        const identity = islandIdentity(node);
        if (!identity)
            return;
        const { plugin: pluginId, key: islandKey, module: modulePath } = identity;
        const hash = bundles?.[pluginId];
        const instance = {
            ref: { ...this.site, incarnation, pluginId, islandKey, modulePath },
            bundle: hash === undefined
                ? undefined
                : this.host.islandBundle(this.site.sessionId, pluginId, hash),
            props,
            outerProps: props,
            grid: INITIAL_GRID,
            retries: MAX_INPUT_RETRIES,
            attempt: undefined,
        };
        this.instances.set(incarnation, instance);
        this.mount(instance);
    }
    mount(instance) {
        const { bundle, ref } = instance;
        if (!bundle) {
            this.fault(instance, 'load', 'No compiled surface bundle for this plugin');
            return;
        }
        const key = JSON.stringify([ref.pluginId, bundle.hash]);
        let frame = this.frames.get(key);
        if (!frame) {
            try {
                frame = new SurfaceVm(ref.pluginId, bundle.code, this.syncTimeoutMs, (messages) => {
                    this.asyncDirty = true;
                    if (frame)
                        this.deliverFrameMessages(frame, messages);
                });
                this.frames.set(key, frame);
            }
            catch {
                this.fault(instance, 'load', `Surface bundle failed to start within ${this.syncTimeoutMs} ms`);
                return;
            }
        }
        const attempt = {
            id: String(++this.attemptId),
            vm: frame,
            timers: new Map(),
            held: new Map(),
            handles: [],
            listeners: NO_LISTENERS,
            renderId: 0,
            tree: [],
            scheduled: false,
            post: undefined,
        };
        instance.attempt = attempt;
        this.attempts.set(attempt.id, { instance, attempt });
        this.draw(instance, attempt, {
            type: 'mount',
            modulePath: ref.modulePath,
            props: instance.props,
            ...instance.grid,
        });
    }
    draw(instance, attempt, draw) {
        attempt.scheduled = false;
        this.send(instance, attempt, { ...draw, id: attempt.id, renderId: ++attempt.renderId });
    }
    send(instance, attempt, input) {
        if (instance.attempt !== attempt)
            return;
        this.deliverFrameMessages(attempt.vm, attempt.vm.receive(input));
    }
    deliverFrameMessages(frame, messages) {
        if (!messages) {
            this.failFrame(frame);
            return;
        }
        for (const message of messages) {
            if (message.type === 'loaded' || message.type === 'unmount')
                continue;
            const target = this.attempts.get(message.id);
            if (target?.attempt.vm === frame)
                this.accept(target.instance, target.attempt, message);
        }
    }
    accept(instance, attempt, message) {
        switch (message.type) {
            case 'tree':
                if (message.ackRenderId >= attempt.renderId)
                    this.commit(instance, attempt, message);
                break;
            case 'schedule':
                attempt.scheduled = true;
                break;
            case 'listeners':
                attempt.listeners = message.listeners;
                break;
            case 'heldSettled': {
                const settle = attempt.held.get(message.callId);
                attempt.held.delete(message.callId);
                settle?.(message.ok);
                break;
            }
            case 'startTimer':
                attempt.timers.set(message.timerId, this.timers.setInterval(() => {
                    this.send(instance, attempt, {
                        type: 'tick',
                        id: attempt.id,
                        timerId: message.timerId,
                    });
                }, message.ms));
                break;
            case 'stopTimer':
                this.timers.clear(attempt.timers.get(message.timerId));
                attempt.timers.delete(message.timerId);
                break;
            case 'post':
                attempt.post = { dataJson: message.dataJson, outerProps: instance.outerProps };
                break;
            case 'fault':
                this.fault(instance, message.phase, message.reason);
                break;
        }
    }
    commit(instance, attempt, message) {
        let tree = [];
        if (message.treeJson !== null) {
            if (message.treeJson.length > ISLAND_LIMITS.maxTreeChars) {
                this.fault(instance, 'render', 'Island tree JSON exceeds character limit');
                return;
            }
            try {
                tree = JSON.parse(message.treeJson);
            }
            catch {
                this.fault(instance, 'render', 'Island tree JSON is malformed');
                return;
            }
        }
        // Wire handles add the plugin ID to each callback, outside the raw surface tree budget.
        const violation = checkRenderTreeLimits(tree, ISLAND_INNER_TREE_LIMITS);
        if (violation) {
            this.fault(instance, 'render', `Island inner tree invalid: ${violation.kind} limit exceeded`);
            return;
        }
        const active = new Set(message.activeHandles);
        if (!bindHandles(tree, instance.ref.pluginId, active)) {
            this.fault(instance, 'render', 'Island inner tree contains an invalid callback handle');
            return;
        }
        const result = validate.tree(tree);
        if (!result.ok) {
            this.fault(instance, 'render', `Island inner tree invalid: ${result.message}`);
            return;
        }
        const dropped = attempt.handles.filter((handle) => !active.has(handle));
        attempt.handles = message.activeHandles;
        attempt.listeners = message.listeners;
        attempt.tree = result.value;
        instance.retries = MAX_INPUT_RETRIES;
        if (dropped.length > 0)
            this.send(instance, attempt, { type: 'dropHeld', id: attempt.id, handles: dropped });
    }
    async post(instance, attempt, captured) {
        const { maxPostValues, maxPostDepth, maxPostChars } = ISLAND_LIMITS;
        const parsed = parseIslandPlainJson(captured.dataJson, maxPostValues, maxPostDepth, maxPostChars);
        if (!parsed.ok)
            return;
        const reply = await this.host.islandMessage({ ...instance.ref, data: parsed.value });
        if (instance.attempt === attempt &&
            captured.outerProps === instance.outerProps &&
            reply.handled &&
            reply.props &&
            !jsonEqual(instance.props, reply.props)) {
            instance.props = reply.props;
            this.asyncDirty = true;
            this.draw(instance, attempt, { type: 'setProps', props: reply.props });
        }
    }
    fault(instance, phase, reason) {
        this.retire(instance);
        this.faults.push({ ...instance.ref, phase, reason });
    }
    failFrame(frame) {
        for (const [key, candidate] of this.frames) {
            if (candidate !== frame)
                continue;
            this.frames.delete(key);
            for (const { instance, attempt } of this.attempts.values()) {
                if (attempt.vm === frame) {
                    this.fault(instance, 'run', 'Island sandbox sent malformed protocol message');
                }
            }
            return;
        }
    }
    retire(instance) {
        const attempt = instance.attempt;
        if (!attempt)
            return;
        instance.attempt = undefined;
        this.attempts.delete(attempt.id);
        for (const timer of attempt.timers.values())
            this.timers.clear(timer);
        for (const settle of attempt.held.values())
            settle(false);
        attempt.held.clear();
        if (!attempt.vm.receive({ type: 'unmount', id: attempt.id }))
            this.failFrame(attempt.vm);
    }
}
/** Decode genuine local handles in the newly parsed tree before shared catalog validation. */
function bindHandles(tree, plugin, active) {
    const nodes = Array.isArray(tree) ? [...tree] : [tree];
    while (nodes.length > 0) {
        const node = nodes.pop();
        if (typeof node !== 'object' || node === null)
            continue;
        const { type, props, children } = node;
        if (Array.isArray(children)) {
            for (const child of children)
                nodes.push(child);
        }
        if (!bindNodeHandles(type, props, plugin, active))
            return false;
    }
    return true;
}
function bindNodeHandles(type, props, plugin, active) {
    if (!isElementName(type) || typeof props !== 'object' || props === null)
        return true;
    const values = props;
    for (const prop of ELEMENT_CATALOG[type].callbacks) {
        if (!Object.hasOwn(values, prop))
            continue;
        const candidate = values[prop];
        if (!isHeldPlaceholder(candidate) || !active.has(candidate.__held))
            return false;
        values[prop] = { plugin, handle: candidate.__held };
    }
    return true;
}
//# sourceMappingURL=island-runner.js.map