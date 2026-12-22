import { setImmediate as nextTick } from 'node:timers/promises';
import { settleInBackground } from '../../../../infra/async/settle.js';
import { isHostOnlySite, isUiRenderSite, parseOwnedSiteKey, sameRowListPair, siteMatchFieldsOf, UI_RENDER_EVENT, } from '@mavis/shared/plugin-extension';
import { ExtensionServiceError } from '../../errors.js';
import { activationIdOf, HostInvocationTable } from '../../host/invocation-table.js';
import { ExtensionCommandService } from '../../services/command.service.js';
import { parseAgentSpawnSpec } from '../../sdk/agent-request.js';
import { readHttpFetchRequest } from '../../sdk/http-request.js';
import { validate } from '../../sdk/model-request.js';
import { nonNegativeCount } from '../../sdk/model-usage.js';
import { validateSuggestionText } from '../../sdk/prompt-suggestion.js';
import { answerFields } from '../../sdk/observe-answer.js';
import { ExtensionHost } from '../../host/host.js';
import { normalizeMatcher } from '../../host/realm/realm.js';
import { planThemeSet } from '../../sdk/theme-set.js';
import { fixFor } from '../fixes.js';
import { inThreadWorkerFactory } from './in-thread-worker.js';
import { IslandRunner } from './island-runner.js';
const SESSION = 'extension-test';
const MOD_SPECIFIER = 'mcode-test:mod/';
/** A mod has no validate record, so it may make every `ctx` call. */
const MOD_CALLS = [
    'agent.spawn',
    'agent.list',
    'model.complete',
    'mcp.call',
    'http.fetch',
    'store.get',
    'store.set',
    'store.delete',
    'store.keys',
    'store.onDidChange',
    'state.get',
    'state.set',
    'state.update',
    'clock.after',
    'clock.every',
    'clock.now',
    'ui.toast',
    'ui.invalidate',
    'ui.open',
    'ui.close',
    'theme.set',
    'theme.clear',
    'prompt.fill',
    'prompt.suggest',
    'prompt.read',
    'session.usage',
    'command.register',
    'command.list',
].map((name) => {
    const [domain = '', method = ''] = name.split('.');
    return { domain, method };
});
const QUIET_TICKS = 3;
const DEFAULT_SYNC_TIMEOUT_MS = 2_000;
const SYSTEM_ISLAND_TIMERS = {
    setInterval: (callback, ms) => setInterval(callback, ms),
    clear: (handle) => clearInterval(handle),
};
const TURN_STATUS_OF = {
    answer: 'completed',
    aborted: 'aborted',
    refusal: 'error',
    error: 'error',
};
const DEFAULT_SPAWN_RECEIPT = { agentId: 'agent-1', model: 'test/model' };
/** A session nothing was measured in yet. */
const DEFAULT_USAGE = { startedAt: 0, context: { window: 200_000 }, rateLimits: [] };
/**
 * `/testing` driver: one real ExtensionHost per mounted site, its realms in the test Worker's own
 * thread, `ctx` services replaced by in-memory fakes and the injected `mcp` and `http`, and a fake
 * clock by default.
 */
export function createTestingDriver(input) {
    return {
        mount: (spec) => mountSite(input, spec),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    };
}
function resolveMount(module, sites, spec) {
    const site = sites.get(spec.slot);
    if (!site)
        throw new Error(`${spec.slot} is not a site; use one of ${drawnSlots(sites)}`);
    if (isHostOnlySite(site)) {
        throw new Error(`${spec.slot} is answered by the host; no plugin draws it`);
    }
    if (!isUiRenderSite(site))
        return { site, spec };
    return { site, spec: resolveUiRenderMount(module, site, sites, spec) };
}
function resolveUiRenderMount(module, site, sites, spec) {
    const ownerKind = site.ownerKind ?? (site.drawnBy === UI_RENDER_EVENT ? 'plugin' : 'singleton');
    if (ownerKind === 'host') {
        const key = spec.key || `${site.slot}-1`;
        const match = { ...siteMatchFieldsOf(site.slot, spec.props, sites), ...spec.match };
        return { ...spec, key, match };
    }
    if (ownerKind === 'singleton')
        return { ...spec, key: site.slot };
    const owned = parseOwnedSiteKey(spec.key);
    const id = spec.id ?? (owned?.pluginId === module.pluginId ? owned.id : undefined);
    if (!id) {
        throw new Error(`mount({ site: '${site.slot}' }) requires id, or key '<pluginId>/<id>'`);
    }
    return { ...spec, key: `${module.pluginId}/${id}` };
}
/** The sites a plugin can mount: every site but the host-only ones the host answers itself. */
function drawnSlots(sites) {
    return sites.slots
        .filter((slot) => {
        const site = sites.get(slot);
        return site !== undefined && !isHostOnlySite(site);
    })
        .join(', ');
}
function activateLayers(host, commands, layers) {
    for (const { pluginId, artifact } of layers) {
        const identity = { pluginId, source: 'LOCAL_TEST', tier: 'installed' };
        const ready = commands.startActivation({
            activationId: activationIdOf(SESSION, { ...identity, artifactDigest: artifact.digest }),
            pluginId,
            sessionId: SESSION,
            // A mod has no scan; the validator's literal rule applies when it becomes a plugin.
            declares: () => true,
        });
        host.activate({ ...identity, sessionId: SESSION, artifact }, ready);
    }
}
async function mountSite(input, mountSpec) {
    const { module, sites, syncTimeoutMs = DEFAULT_SYNC_TIMEOUT_MS, isTestIsland } = input;
    const { site, spec } = resolveMount(module, sites, mountSpec);
    if (spec.register !== module.token) {
        throw new Error("mount({ register }) takes the package module: import { register } from './register'");
    }
    const modules = new Map();
    const layers = spec.mods.map((register, index) => {
        modules.set(`${MOD_SPECIFIER}${index}`, Object.freeze({ register }));
        return {
            pluginId: `mod-${index + 1}`,
            artifact: {
                digest: `mod-${index + 1}`,
                code: `module.exports = require(${JSON.stringify(`${MOD_SPECIFIER}${index}`)});`,
                hooks: collectHooks(register),
                calls: MOD_CALLS,
            },
        };
    });
    layers.push({ pluginId: module.pluginId, artifact: module.artifact });
    const clock = spec.clock === 'fake' ? new TestClock() : undefined;
    const fakes = new FakeServices(module.pluginId, spec, () => host);
    const activity = { inFlight: 0 };
    const testModIslands = new Map(layers.flatMap(({ pluginId }) => isTestIsland && pluginId !== module.pluginId ? [[pluginId, isTestIsland]] : []));
    const host = new ExtensionHost({
        services: fakes.port,
        workerFactory: inThreadWorkerFactory({ modules, testModIslands, ...(clock ? { timers: clock } : {}) }, activity),
        sites: sites.slots.flatMap((slot) => sites.get(slot) ?? []),
        limits: { heartbeatIntervalMs: 2 ** 30 },
        ...(clock ? { clock } : {}),
    });
    activateLayers(host, fakes.commands, layers);
    const viewLease = host.issueViewLease(SESSION);
    const siteRef = { sessionId: SESSION, slot: spec.slot, key: spec.key };
    const localDiagnostics = [];
    let current;
    let dirty = false;
    let rendering;
    const islands = new IslandRunner(host, siteRef, clock ?? SYSTEM_ISLAND_TIMERS, {
        syncTimeoutMs,
        pump: async () => {
            if (rendering)
                await rendering;
            const worked = await islands.flush();
            if (rendering)
                await rendering;
            if (!worked)
                await nextTick();
        },
    });
    const renderOnce = async () => {
        const response = await host.render({
            ...siteRef,
            props: spec.props,
            propsVersion: 1,
            viewLease,
            match: spec.match,
        });
        if (response.kind === 'error') {
            if (response.code !== 'EXTENSION_RENDER_SUPERSEDED') {
                localDiagnostics.push(diagnostic(response.code, response.message));
                islands.reconcile(undefined);
            }
            return;
        }
        current = response;
        host.applied({
            ...siteRef,
            renderSeq: response.renderSeq,
        });
        islands.reconcile(response);
    };
    const scheduleRender = () => {
        dirty = true;
        rendering ??= (async () => {
            while (dirty) {
                dirty = false;
                await renderOnce();
            }
            rendering = undefined;
        })();
    };
    fakes.onInvalidate = (slot, key) => {
        const bandPair = slot !== undefined && slot !== spec.slot && sameRowListPair(spec.slot, slot);
        if (bandPair ||
            ((slot === undefined || slot === spec.slot) && (key === undefined || key === spec.key))) {
            scheduleRender();
        }
    };
    const settle = async () => {
        for (let quiet = 0; quiet < QUIET_TICKS;) {
            await nextTick();
            if (rendering) {
                await rendering;
                quiet = 0;
            }
            else if ((await islands.flush()) || activity.inFlight > 0 || rendering) {
                quiet = 0;
            }
            else {
                quiet += 1;
            }
        }
    };
    const answer = (response) => {
        if ('ok' in response)
            return;
        if ('stale' in response) {
            throw new TestHostError('EXTENSION_HANDLE_STALE', 'the element was re-rendered');
        }
        throw new TestHostError(response.code, response.message);
    };
    scheduleRender();
    await settle();
    return {
        site,
        key: spec.key,
        islands,
        current: () => current,
        gesture: async ({ kind, renderSeq, plugin, handle, value }) => {
            const request = {
                ...siteRef,
                renderSeq,
                plugin,
                handle,
                ...(value === undefined ? {} : { value }),
            };
            answer(await host[kind](request));
            await settle();
        },
        completeAgent: async (completion) => {
            const { agentId, reason = 'answer' } = completion;
            const status = TURN_STATUS_OF[reason];
            settleInBackground(host.observe({
                sessionId: SESSION,
                event: 'turn.complete',
                payload: {
                    sessionId: SESSION,
                    turnId: `turn-of-${agentId}`,
                    agentId,
                    status,
                    durationMs: 0,
                },
                match: {},
                spawner: {
                    pluginId: module.pluginId,
                    fields: answerFields({ pluginId: module.pluginId, answer: completion.answer, reason }, status),
                },
            }));
            await settle();
        },
        command: {
            list: async () => fakes.commands.snapshot(SESSION),
            run: async (name, args = '') => {
                try {
                    return await fakes.commands.run(SESSION, name, args);
                }
                finally {
                    await settle();
                }
            },
        },
        settle,
        advance: async (ms) => {
            if (clock)
                await clock.advance(ms, settle);
            else
                await new Promise((resolve) => setTimeout(resolve, ms));
            await settle();
        },
        state: () => fakes.stateOf(module.pluginId),
        diagnostics: () => [
            ...host
                .inspect({ sessionId: SESSION })
                .diagnostics.map((entry) => diagnostic(entry.code, entry.message, entry.pluginId)),
            ...localDiagnostics,
        ],
        effects: () => [...fakes.effects],
        unmount: async () => {
            islands.close();
            host.releaseViewLease(viewLease);
            await host.close();
            clock?.clearAll();
        },
    };
}
class TestHostError extends Error {
    code;
    constructor(code, message) {
        super(`${code}: ${message}`);
        this.code = code;
        this.name = 'TestHostError';
    }
}
function diagnostic(code, message, plugin) {
    const fix = fixFor(code);
    return {
        code,
        message,
        ...(fix ? { fix } : {}),
        ...(plugin ? { plugin } : {}),
    };
}
/** A mod has no validate record: its `on()` calls are collected once, the realm re-checks them. */
function collectHooks(register) {
    const hooks = [];
    const on = (...args) => {
        const [slot] = args;
        if (typeof slot !== 'string')
            throw new TypeError('on() needs a slot name');
        const matcher = args.length > 2 ? normalizeMatcher(slot, args[1]) : undefined;
        hooks.push(matcher ? { slot, matcher } : { slot });
    };
    register(on, {});
    return hooks;
}
/** In-memory `ctx` services; effects are recorded instead of reaching a renderer. */
class FakeServices {
    modulePluginId;
    spec;
    effects = [];
    /** `ctx.command` goes to the production service; it resolves call ids through `invocations`. */
    commands;
    invocations = new HostInvocationTable();
    onInvalidate = () => undefined;
    defaults = new Map();
    buckets = new Map();
    stores = new Map();
    listeners = new Map();
    version = 0;
    constructor(modulePluginId, spec, host) {
        this.modulePluginId = modulePluginId;
        this.spec = spec;
        this.commands = new ExtensionCommandService({
            // Tests keep no audit; the call still has to belong to a live Invocation.
            boundary: {
                run: (call, body) => body(this.invocationOf(call.callId), {}),
                runSync: (call, body) => body(this.invocationOf(call.callId)),
            },
            host: { runHook: (request) => host().runHook(request) },
            skillsOf: () => [],
            displayNameOf: () => undefined,
            emit: () => undefined,
            diagnose: (entry) => host().diagnose(entry),
        });
        for (const [key, value] of Object.entries(spec.state ?? {}))
            this.write(modulePluginId, key, value);
    }
    port = {
        sessionFacts: async () => ({ cwd: '/workspace', model: 'test/model' }),
        state: {
            declare: (pluginId, _digest, defaults) => {
                this.defaults.set(pluginId, defaults);
            },
            snapshot: ({ pluginId }) => this.snapshot(pluginId),
            set: (identity, key, value) => this.write(identity.pluginId, key, value),
        },
        call: async (identity, method, args) => {
            if (method.startsWith('command.'))
                return this.commandCall(identity, method, args);
            return this.call(identity.pluginId, method, args);
        },
        subscribeStore: (identity, listener) => {
            const set = this.listeners.get(identity.pluginId) ?? new Set();
            this.listeners.set(identity.pluginId, set);
            set.add(listener);
            return () => set.delete(listener);
        },
        emit: (event) => {
            if (event.type === 'invalidate' && event.sessionId === SESSION) {
                this.onInvalidate(event.slot, event.key);
            }
            else if (event.type === 'entries-changed') {
                this.onInvalidate();
            }
        },
    };
    invocationOf(callId) {
        const found = this.invocations.lookup(callId);
        if (found.status === 'active')
            return found.invocation;
        throw new ExtensionServiceError('INVOCATION_UNKNOWN', 'unknown call id');
    }
    async commandCall(identity, method, [spec]) {
        const callId = this.invocations.track(identity);
        if (method === 'command.register')
            return this.commands.register(callId, spec ?? null);
        return JSON.parse(JSON.stringify(await this.commands.list(callId)));
    }
    stateOf(pluginId) {
        return this.snapshot(pluginId).values;
    }
    snapshot(pluginId) {
        const values = { ...this.defaults.get(pluginId) };
        const versions = {};
        for (const key of Object.keys(values))
            versions[key] = 0;
        for (const [key, entry] of this.bucket(pluginId)) {
            values[key] = entry.value;
            versions[key] = entry.version;
        }
        return { values, versions };
    }
    bucket(pluginId) {
        let bucket = this.buckets.get(pluginId);
        if (!bucket) {
            bucket = new Map();
            this.buckets.set(pluginId, bucket);
        }
        return bucket;
    }
    write(pluginId, key, value) {
        this.version += 1;
        this.bucket(pluginId).set(key, { value, version: this.version });
    }
    async agentCall(pluginId, method, spec) {
        if (method === 'agent.spawn')
            return this.spawnAgent(pluginId, spec);
        return JSON.parse(JSON.stringify((await this.spec.agent?.list?.()) ?? []));
    }
    async call(pluginId, method, args) {
        const [first, second] = args;
        if (method.startsWith('agent.'))
            return this.agentCall(pluginId, method, first);
        const answer = this.handled(method, args);
        if (answer)
            return answer;
        const read = this.read(method);
        if (read !== undefined)
            return read;
        if (method === 'prompt.suggest') {
            const text = validateSuggestionText(first);
            return this.spec.composer?.suggest?.(text) ?? { isShown: true };
        }
        if (method.startsWith('store.'))
            return this.storeCall(pluginId, method, first, second);
        const effect = effectOf(pluginId, method, first);
        if (!effect)
            throw new Error(`ctx method ${method} is not available in tests`);
        if (effect.type === 'prompt.fill')
            return this.fill(effect);
        this.effects.push(effect);
        return undefined;
    }
    /** The calls `mount`'s `model`, `mcp` and `http` answer; `undefined` for any other method. */
    handled(method, args) {
        const [first, second, third] = args;
        if (method === 'model.complete')
            return this.model(first);
        if (method === 'mcp.call')
            return this.mcp(String(first), String(second), third);
        if (method === 'http.fetch')
            return this.http(first, second);
        return undefined;
    }
    /** Like the renderer: a `replace` over a non-empty stand-in draft writes nothing. */
    fill(effect) {
        if (effect.mode === 'replace' && (this.spec.composer?.draft ?? '') !== '') {
            return { written: false, reason: 'draft' };
        }
        this.effects.push(effect);
        return { written: true };
    }
    storeCall(pluginId, method, key, value) {
        const store = this.stores.get(pluginId) ?? new Map();
        this.stores.set(pluginId, store);
        if (method === 'store.keys')
            return [...store.keys()];
        const name = String(key);
        if (method === 'store.get')
            return store.get(name);
        if (method === 'store.set')
            store.set(name, value ?? null);
        else
            store.delete(name);
        this.notify(pluginId, name, method === 'store.set' ? (value ?? null) : undefined);
        return undefined;
    }
    async mcp(server, tool, args) {
        const handler = this.spec.mcp;
        if (!handler)
            throw new Error(`ctx.mcp.call(${server}, ${tool}): pass mount({ mcp }) to answer it`);
        return JSON.parse(JSON.stringify(await handler(server, tool, args ?? undefined)));
    }
    /** Never sends: the same argument check as the host's service, then the test's own answer. */
    async http(url, init) {
        const { host, ...request } = readHttpFetchRequest(url, init);
        const handler = this.spec.http;
        if (!handler)
            throw new Error(`ctx.http.fetch(${host}): pass mount({ http }) to answer it`);
        const { status = 200, headers = {}, text = '' } = await handler(request);
        const response = {
            status,
            ok: status >= 200 && status < 300,
            headers: lowerCaseNames(headers),
            text,
        };
        return JSON.parse(JSON.stringify(response));
    }
    async spawnAgent(pluginId, raw) {
        parseAgentSpawnSpec(raw ?? null);
        const spec = JSON.parse(JSON.stringify(raw));
        this.effects.push({ type: 'agent.spawn', plugin: pluginId, spec });
        const receipt = (await this.spec.agent?.spawn?.(spec)) ?? DEFAULT_SPAWN_RECEIPT;
        return JSON.parse(JSON.stringify(receipt));
    }
    /** Answers of the read-only calls; `undefined` for any other method. */
    read(method) {
        if (method === 'prompt.read')
            return { text: this.spec.composer?.draft ?? '' };
        if (method === 'session.usage')
            return JSON.parse(JSON.stringify(this.spec.usage ?? DEFAULT_USAGE));
        return undefined;
    }
    async model(request) {
        const validated = validate(request ?? null);
        const reply = this.spec.model
            ? await this.spec.model({
                model: `${validated.provider}/${validated.modelId}`,
                prompt: validated.prompt,
                ...(validated.system === undefined ? {} : { system: validated.system }),
                ...(validated.maxTokens === undefined ? {} : { maxTokens: validated.maxTokens }),
                ...(validated.timeoutMs === undefined ? {} : { timeoutMs: validated.timeoutMs }),
            })
            : { isAnswered: false, reason: 'model-unavailable' };
        const normalized = reply.usage
            ? {
                ...reply,
                usage: {
                    inputTokens: nonNegativeCount(reply.usage.inputTokens),
                    outputTokens: nonNegativeCount(reply.usage.outputTokens),
                    cacheReadTokens: nonNegativeCount(reply.usage.cacheReadTokens),
                    cacheWriteTokens: nonNegativeCount(reply.usage.cacheWriteTokens),
                },
            }
            : reply;
        return JSON.parse(JSON.stringify(normalized));
    }
    notify(pluginId, key, value) {
        for (const listener of this.listeners.get(pluginId) ?? [])
            listener({ key, value });
    }
}
function effectOf(pluginId, method, arg) {
    if (method === 'ui.toast')
        return { type: 'ui.toast', plugin: pluginId, text: String(arg) };
    if (method === 'ui.open')
        return uiOpenEffect(pluginId, arg);
    if (method === 'ui.close')
        return { type: 'ui.close', plugin: pluginId, id: String(arg) };
    if (method === 'theme.set')
        return themeSetEffect(pluginId, arg);
    if (method === 'theme.clear')
        return { type: 'theme.clear', plugin: pluginId };
    if (method === 'prompt.fill') {
        return {
            type: 'prompt.fill',
            plugin: pluginId,
            text: String(argField(arg, 'text')),
            mode: argField(arg, 'mode') === 'append' ? 'append' : 'replace',
        };
    }
    return undefined;
}
/** `ui.open` recorded as an effect: the id and title it named, plus an explicit `focus`. */
function uiOpenEffect(pluginId, arg) {
    const focus = argField(arg, 'focus');
    return {
        type: 'ui.open',
        plugin: pluginId,
        id: String(argField(arg, 'id')),
        title: String(argField(arg, 'title')),
        ...(typeof focus === 'boolean' ? { focus } : {}),
    };
}
/**
 * `theme.set` recorded as an effect, read the way the host reads it: the same argument check (an
 * invalid shape or anchor throws `ARGUMENT_INVALID`), the same palette floor (a pair below 3:1
 * throws `THEME_PALETTE_REJECTED`) and the same normalization.
 */
function themeSetEffect(pluginId, arg) {
    const plan = planThemeSet(arg);
    const anchors = plan.colors?.anchors;
    return {
        type: 'theme.set',
        plugin: pluginId,
        scene: plan.backdrop.scene,
        ...(anchors === undefined ? {} : { colors: anchors }),
    };
}
function argField(value, name) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value[name]
        : undefined;
}
/**
 * As `Headers` and the host's `responseHeaders`: lower-case names; values of one name joined in order,
 * `set-cookie` with `\n`, any other with `, `.
 */
function lowerCaseNames(headers) {
    const read = new Map();
    for (const [name, value] of Object.entries(headers)) {
        const key = name.toLowerCase();
        const earlier = read.get(key);
        const sep = key === 'set-cookie' ? '\n' : ', ';
        read.set(key, earlier === undefined ? value : `${earlier}${sep}${value}`);
    }
    return Object.fromEntries(read);
}
/** Fake time shared by the host (deadlines, handle TTL) and the realm's `ctx.clock` timers. */
class TestClock {
    time = 0;
    seq = 0;
    timers = new Map();
    now() {
        return this.time;
    }
    setTimeout(callback, ms) {
        return this.add(callback, ms);
    }
    setInterval(callback, ms) {
        return this.add(callback, ms, Math.max(1, ms));
    }
    clearTimeout(handle) {
        this.timers.delete(handle);
    }
    clear(handle) {
        this.timers.delete(handle);
    }
    clearAll() {
        this.timers.clear();
    }
    /** Fires due timers in time order, letting the host settle after each one. */
    async advance(ms, settle) {
        const target = this.time + ms;
        for (;;) {
            const [next] = [...this.timers]
                .filter(([, timer]) => timer.at <= target)
                .sort(([, a], [, b]) => a.at - b.at);
            if (!next)
                break;
            const [id, timer] = next;
            this.time = Math.max(this.time, timer.at);
            if (timer.every === undefined)
                this.timers.delete(id);
            else
                timer.at += timer.every;
            timer.callback();
            await settle();
        }
        this.time = target;
    }
    add(callback, ms, every) {
        this.seq += 1;
        this.timers.set(this.seq, {
            at: this.time + Math.max(0, ms),
            ...(every === undefined ? {} : { every }),
            callback,
        });
        return this.seq;
    }
}
//# sourceMappingURL=driver.js.map