import { createSiteTable, DEFAULT_SITE_TABLE, UI_RENDER_EVENT, } from '@mavis/shared/plugin-extension';
import { settleInBackground } from '../../../infra/async/settle.js';
import { isExtensionErrorCode } from '../sdk/diagnostics.js';
import { OBSERVE_EVENT_NAMES } from '../sdk/contracts/events.js';
import { breakerKeyOf, HealthLedger, inspectHealth, latestFailure, Ring } from './breaker.js';
import { CallbackDispatch } from './callbacks.js';
import { HOST_LIMITS } from './contracts.js';
import { CLOSED, CRASHED, DEADLINE, dispatchGesture, dispatchRender, LayerAborted, SUPERSEDED, systemClock, } from './dispatcher.js';
import { Invoker } from './invoker.js';
import { emitBatchedInvalidations, emitPublicationInvalidation, HostSiteLru, } from './render/host-site-lru.js';
import { abortedRenderResponse, checkMixedToolGroupHost, claimRenderSite, isEvaluationReusable, isGestureTarget, issuedLayersOf, issuedUses, liveActivationsOf, recordSettledLayers, renderLayerEvent, renderTraceOf, resolveDisabledSite, resolveGestureTarget, sanitizeLayerSiteProps, siteEventSlots, stateDepsChanged, } from './render/site-hooks.js';
import { canStartTheme, ObserveDispatch, SessionStartRounds } from './observe.js';
import { executionKeyOf, realmKeyOf } from './protocol.js';
import { GestureQueues, RenderRegistry, siteKeyOf } from './render/render-registry.js';
import { PerPluginRateLimiter } from '../services/quota.js';
import { RealmLoadError, WorkerSupervisor } from './supervisor.js';
import { dispatchBand, pausedBandRows, prepareRenderTarget } from './render/above-prompt-band.js';
import { handleSites } from './render/handle-sites.js';
import { handleKey, isCoreOnly, siteCore } from './render/tree-guard.js';
import { buildPublishedRenderResponse, IslandRegistry } from './render/island-registry.js';
import { IslandDispatch } from './render/island-dispatch.js';
/**
 * Main-thread ExtensionHost (two.md §0–§2, §4, §7, §11, §12). vm contexts are shared per
 * revision across sessions; activations, state, handles and evaluations are per session.
 */
const HANDLE_STALE = 'EXTENSION_HANDLE_STALE';
const silentLog = { info: () => undefined, warn: () => undefined };
function errorResponse(code, message) {
    return { kind: 'error', code, message };
}
function gestureCode(failure) {
    return isExtensionErrorCode(failure.code) ? failure.code : 'EXTENSION_HOOK_FAILED';
}
export class ExtensionHost {
    limits;
    clock;
    services;
    log;
    sites;
    supervisor;
    ledger;
    registry;
    gestures;
    observers;
    callbacks;
    diagnostics;
    traces;
    invoker;
    islands;
    islandEvents;
    activations = new Map();
    realmSessions = new Map();
    /** Realms loaded by `prepare` that no session runs yet. */
    prepared = new Set();
    inflight = new Map();
    consoleQuota;
    hostSites;
    /** Per-session `session.start` rounds whose hooks may still decide the session's theme. */
    themeStarts;
    lifetime = new AbortController();
    background = new WeakSet();
    activationSeq = 0;
    constructor(options) {
        this.limits = { ...HOST_LIMITS, ...options.limits };
        this.clock = options.clock ?? systemClock;
        this.themeStarts = new SessionStartRounds(this.clock, this.limits.themeStartHoldMs);
        this.consoleQuota = new PerPluginRateLimiter(this.limits.consolePerMinute, () => this.clock.now());
        this.services = options.services;
        this.log = options.log ?? silentLog;
        this.sites = createSiteTable(options.sites ?? DEFAULT_SITE_TABLE);
        this.ledger = new HealthLedger(this.limits, this.clock);
        this.registry = new RenderRegistry(this.limits.handleTtlMs, this.clock, (record, seq) => this.releaseHandles(record, seq));
        this.hostSites = new HostSiteLru(this.limits.maxHostInstancesPerSession, {
            evictEvaluation: (siteKey) => this.registry.evictSite(siteKey),
            hasIslands: (target) => this.islands.hasSite(target),
            retireSite: (target) => this.islands.retireSite(target),
        }, this.limits.maxEvictedHostTombstonesPerSession);
        this.gestures = new GestureQueues(this.limits.gestureQueueCapacity);
        this.islands = new IslandRegistry(this.clock);
        this.observers = new ObserveDispatch({
            capacity: this.limits.observeQueueCapacity,
            gestures: this.gestures,
            ledger: this.ledger,
            records: (sessionId) => this.liveRecords(sessionId),
            run: (job) => this.runAction(job),
            diagnose: (entry) => this.diagnose(entry),
        });
        this.callbacks = new CallbackDispatch({
            ledger: this.ledger,
            subscribeStore: (identity, listener) => this.services.subscribeStore(identity, listener),
            activation: (sessionId, pluginId) => this.liveActivation(sessionId, pluginId),
            run: (job) => this.runAction(job),
            retired: (realmKey, sessionId) => this.supervisor.slotHosting(realmKey)?.dropSession(realmKey, sessionId),
            background: (task) => this.background.add(task),
            diagnose: (entry) => this.diagnose(entry),
        });
        this.diagnostics = new Ring(this.limits.diagnosticsCapacity);
        this.traces = new Ring(this.limits.tracesCapacity);
        this.supervisor = this.createSupervisor(options);
        this.islandEvents = new IslandDispatch({
            islands: this.islands,
            sites: this.sites,
            ledger: this.ledger,
            activation: (sessionId, pluginId) => this.liveActivation(sessionId, pluginId),
            run: (job) => this.runAction(job),
            observe: (request) => this.observers.dispatch(request),
            publicationSeq: (sessionId, siteKey) => this.registry.evaluation(siteKey)?.renderSeq ??
                this.hostSites.evictedPublicationSeq(sessionId, siteKey),
            invalidatePublication: (sessionId, siteKey, seq) => emitPublicationInvalidation(this.registry.forget((e) => e.siteKey === siteKey && e.renderSeq === seq)[0], this.hostSites.takeEvictedPublication(sessionId, siteKey, seq), (event) => this.services.emit(event)),
            diagnose: (entry) => this.diagnose(entry),
            closed: () => this.lifetime.signal.aborted,
        });
        this.invoker = new Invoker({
            supervisor: this.supervisor,
            services: this.services,
            ledger: this.ledger,
            events: {
                stateWritten: (identity, key) => this.onStateWritten(identity.pluginId, identity.sessionId, key),
                invalidated: (invocation) => this.onInvalidated(invocation),
                callViolation: (invocation, name) => this.recordFailure({ plugin: invocation.identity.pluginId, breakerKey: invocation.breakerKey }, { code: 'CALL_NOT_DECLARED', message: name }, invocation.identity),
                storeSubscribed: (invocation, callbackId) => this.callbacks.subscribe(invocation, callbackId),
                realmRejected: (activation, error) => this.rejectRealm(activation, error),
            },
        });
    }
    createSupervisor(options) {
        return new WorkerSupervisor({
            factory: options.workerFactory,
            limits: this.limits,
            clock: this.clock,
            slots: [UI_RENDER_EVENT, ...siteEventSlots(this.sites), ...OBSERVE_EVENT_NAMES],
            isolation: 'shared',
            events: {
                onDeath: (death) => this.onWorkerDeath(death),
                onFire: (_slotKey, message) => this.callbacks.fire(message),
                onConsole: (realmKey, level, text) => this.onConsole(realmKey, level, text),
                onOrphanNotify: (slot, method, args) => this.callbacks.orphanNotify(slot, method, args),
            },
        });
    }
    /** A drawing's own `invalidate` would re-run it forever, so only other Invocations redraw. */
    onInvalidated({ identity, activation }) {
        this.invalidateWhere((evaluation) => evaluation.sessionId === identity.sessionId &&
            evaluation.realmKeys.has(activation.realmKey));
    }
    onStateWritten(pluginId, sessionId, key) {
        this.invalidateWhere((evaluation) => evaluation.sessionId === sessionId &&
            evaluation.deps.some((dep) => dep.pluginId === pluginId && dep.key === key));
    }
    rejectRealm(activation, error) {
        const { input, realmKey } = activation;
        this.ledger.disableRealm(realmKey);
        this.diagnose({
            code: error.code,
            message: error.message,
            pluginId: input.pluginId,
            sessionId: input.sessionId,
        });
        this.services.emit({ type: 'entries-changed', pluginId: input.pluginId });
    }
    async prepare(input) {
        if (this.lifetime.signal.aborted) {
            return { ok: false, code: 'EXTENSION_HOST_CLOSED', message: 'host closed' };
        }
        const realmKey = realmKeyOf(input.pluginId, executionKeyOf(input.artifact));
        const breakerKey = breakerKeyOf({
            pluginId: input.pluginId,
            slot: 'register',
            entry: '*',
            tier: input.tier,
            artifactDigest: input.artifact.digest,
            sessionId: input.sessionId,
        });
        if (this.ledger.isHookDisabled(breakerKey)) {
            return {
                ok: false,
                code: 'EXTENSION_DISABLED',
                message: `${realmKey} is not loaded again after repeated register failures`,
            };
        }
        try {
            await this.invoker.load(input);
        }
        catch (error) {
            return this.prepareFailed(input, breakerKey, error);
        }
        this.ledger.recordSuccess(breakerKey);
        this.parkPrepared(input.pluginId, realmKey);
        return { ok: true };
    }
    prepareFailed(input, breakerKey, error) {
        const where = {
            pluginId: input.pluginId,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        };
        let failure;
        if (error instanceof RealmLoadError) {
            failure = error.wire;
        }
        else if (error instanceof LayerAborted) {
            failure =
                error.reason === CLOSED
                    ? { code: 'EXTENSION_HOST_CLOSED', message: 'host closed' }
                    : { code: 'EXTENSION_WORKER_CRASHED', message: 'extension worker restarted' };
        }
        else {
            throw error;
        }
        this.diagnose({ code: failure.code, message: failure.message, ...where });
        if (error instanceof RealmLoadError && this.ledger.recordFailure(breakerKey)) {
            this.diagnose({
                code: 'EXTENSION_DISABLED',
                message: `hook ${breakerKey} disabled after repeated failures`,
                ...where,
            });
        }
        return { ok: false, code: failure.code, message: failure.message };
    }
    /** A prepared realm no session runs yet replaces the plugin's earlier unused one. */
    parkPrepared(pluginId, realmKey) {
        for (const key of [...this.prepared]) {
            if (key === realmKey || !key.startsWith(`${pluginId}@`))
                continue;
            this.prepared.delete(key);
            if (!this.realmSessions.has(key))
                this.supervisor.slotHosting(key)?.unload(key);
        }
        if (!this.realmSessions.has(realmKey))
            this.prepared.add(realmKey);
    }
    activate(input, ready) {
        const existing = this.activations.get(input.sessionId)?.get(input.pluginId);
        if (existing)
            this.deactivate(input.sessionId, input.pluginId, true);
        this.activationSeq += 1;
        const record = {
            input,
            realmKey: realmKeyOf(input.pluginId, executionKeyOf(input.artifact)),
            seq: this.activationSeq,
        };
        this.prepared.delete(record.realmKey);
        let session = this.activations.get(input.sessionId);
        if (!session) {
            session = new Map();
            this.activations.set(input.sessionId, session);
        }
        session.set(input.pluginId, record);
        let sessions = this.realmSessions.get(record.realmKey);
        if (!sessions) {
            sessions = new Set();
            this.realmSessions.set(record.realmKey, sessions);
        }
        sessions.add(input.sessionId);
        this.invalidateWhere((evaluation) => evaluation.sessionId === input.sessionId);
        // A backstop: `session.start` may never wait for it, and a rejection is the caller's to report.
        if (ready)
            settleInBackground(ready);
        this.startSession(record, ready);
    }
    /**
     * `session.start`, once per activation: a record is created only when the plugin begins to serve
     * the session (the session's first sync, or an install, preview or reload mid-session), so a new
     * record gets its own and a replaced one never a second. Queued now, ahead of any later event of
     * the plugin; when its turn comes it waits for `ready`, what the caller prepares for the
     * activation, and reads `cwd` from the same session facts as `ctx.session.cwd`.
     */
    startSession(record, ready) {
        if (this.lifetime.signal.aborted)
            return;
        const { sessionId } = record.input;
        const delivery = this.observers.dispatchTo(record, 'session.start', async () => {
            await ready;
            return { cwd: (await this.services.sessionFacts(sessionId)).cwd };
        });
        this.background.add(delivery);
        if (canStartTheme(record.input)) {
            this.themeStarts.track(sessionId, record.input.pluginId, delivery);
        }
    }
    themeStarting(sessionId) {
        return this.themeStarts.pending(sessionId);
    }
    themeDecided(sessionId, pluginId) {
        this.themeStarts.decided(sessionId, pluginId);
    }
    deactivate(sessionId, pluginId, replacing = false) {
        const session = this.activations.get(sessionId);
        const record = session?.get(pluginId);
        if (!session || !record)
            return;
        session.delete(pluginId);
        if (session.size === 0)
            this.activations.delete(sessionId);
        this.islands.retireWhere((island) => island.activationId === record.seq);
        if (!replacing)
            this.islands.dropBundles(sessionId, pluginId);
        this.invoker.retire(record);
        this.retireRealmInSession(record.realmKey, sessionId);
    }
    deleteSession(sessionId) {
        for (const pluginId of [...(this.activations.get(sessionId)?.keys() ?? [])]) {
            this.deactivate(sessionId, pluginId);
        }
        for (const [siteKey, controller] of [...this.inflight]) {
            if (siteKey.startsWith(`${sessionId}\u0000`))
                controller.abort(SUPERSEDED);
        }
        this.registry.dropSession(sessionId);
        this.islands.dropSession(sessionId);
        this.islandEvents.dropSession(sessionId);
        this.gestures.dropSession(sessionId);
        this.observers.dropSession(sessionId);
        this.themeStarts.finish(sessionId);
        this.ledger.forgetSession(sessionId);
        this.hostSites.deleteSession(sessionId);
    }
    retireRealmInSession(realmKey, sessionId) {
        this.registry.expireWhere((record) => record.sessionId === sessionId && issuedUses(record, realmKey));
        this.invalidateWhere((evaluation) => evaluation.sessionId === sessionId && evaluation.realmKeys.has(realmKey));
        this.callbacks.drop((sub) => sub.realmKey === realmKey && sub.sessionId === sessionId);
        const slot = this.supervisor.slotHosting(realmKey);
        slot?.dropSession(realmKey, sessionId);
        const sessions = this.realmSessions.get(realmKey);
        sessions?.delete(sessionId);
        if (sessions && sessions.size > 0)
            return;
        this.realmSessions.delete(realmKey);
        slot?.unload(realmKey);
    }
    liveActivation(sessionId, pluginId) {
        return this.activations.get(sessionId)?.get(pluginId);
    }
    isLive(record) {
        return this.liveActivation(record.input.sessionId, record.input.pluginId) === record;
    }
    // -------------------------------------------------------------------------------------------
    // Leases, applied, invalidate
    issueViewLease(sessionId) {
        return this.registry.issueLease(sessionId);
    }
    releaseViewLease(lease) {
        this.registry.releaseLease(lease);
    }
    issueRenderSeq() {
        return this.registry.nextSeq();
    }
    applied(request) {
        this.registry.applied(siteKeyOf(request.sessionId, request.slot, request.key), request.renderSeq);
    }
    resetHookBreaker(sessionId, target) {
        const record = this.liveActivation(sessionId, target.pluginId);
        if (!record ||
            record.realmKey !== target.realmKey ||
            record.input.artifact.digest !== target.artifactDigest ||
            record.input.tier !== target.tier) {
            return undefined;
        }
        const { pluginId, breakerKey } = target;
        const realmDisabled = this.ledger.isRealmDisabled(record.realmKey);
        const affectedSessions = realmDisabled
            ? [...new Set([sessionId, ...(this.realmSessions.get(record.realmKey) ?? [])])]
            : [sessionId];
        this.ledger.resetHook(breakerKey, realmDisabled ? [record.realmKey] : []);
        this.diagnose({
            code: 'EXTENSION_BREAKER_RESET',
            message: 'the user retried a paused plugin in this session',
            pluginId,
            sessionId,
        });
        for (const targetSessionId of affectedSessions) {
            this.services.emit({ type: 'entries-changed', pluginId, sessionId: targetSessionId });
        }
        const affected = new Set(affectedSessions);
        this.invalidateWhere((evaluation) => affected.has(evaluation.sessionId) &&
            [...evaluation.realmKeys].some((key) => key.startsWith(`${pluginId}@`)));
        return {
            pluginId,
            source: record.input.source,
            artifactDigest: record.input.artifact.digest,
        };
    }
    retrySite(site) {
        const siteKey = siteKeyOf(site.sessionId, site.slot, site.key);
        const targets = this.hostSites.takePausedForRetry(site.sessionId, siteKey);
        const seen = new Set();
        const retried = [];
        for (const target of targets) {
            const reset = this.resetHookBreaker(site.sessionId, target);
            if (reset && !seen.has(reset.pluginId)) {
                seen.add(reset.pluginId);
                retried.push(reset);
            }
        }
        if (retried.length > 0) {
            this.services.emit({
                type: 'invalidate',
                sessionId: site.sessionId,
                slot: site.slot,
                key: site.key,
            });
        }
        return retried;
    }
    invalidateWhere(match) {
        emitBatchedInvalidations([...this.registry.forget(match), ...this.hostSites.takeEvictedInvalidations(match)], this.limits.maxDirectInvalidationsPerBatch, (event) => this.services.emit(event));
    }
    async render(request) {
        const claimed = claimRenderSite({
            closed: this.lifetime.signal.aborted,
            sites: this.sites,
            registry: this.registry,
            request,
        });
        if ('kind' in claimed)
            return claimed;
        const { site, target, siteKey, claimId } = claimed;
        const activations = [...(this.activations.get(request.sessionId)?.values() ?? [])];
        const prepared = prepareRenderTarget({
            site,
            sites: this.sites,
            props: request.props,
            claim: target,
            activations,
            ledger: this.ledger,
        });
        const disabled = this.disabledSite(request, prepared.sites, siteKey, {
            ...target,
            site,
            claimId,
            layers: prepared.layers,
            activations,
        });
        if (disabled)
            return disabled;
        this.hostSites.clearPaused(request.sessionId, siteKey);
        const cached = this.registry.evaluation(siteKey);
        if (cached &&
            isEvaluationReusable(cached, request, prepared.composite, (pluginId) => this.stateVersions(cached.sessionId, pluginId))) {
            this.cancelInflight(siteKey);
            this.registry.commitClaim(siteKey, claimId);
            this.hostSites.touch(request.sessionId, site, siteKey, request.key);
            return cached.response;
        }
        return this.evaluate({
            request,
            site,
            siteKey,
            claimId,
            layers: prepared.layers,
            composite: prepared.composite,
            ...(prepared.band ? { band: prepared.band } : {}),
        });
    }
    disabledSite(request, sites, siteKey, target) {
        const ownerGone = target.owner !== undefined && !this.liveActivation(request.sessionId, target.owner);
        const result = resolveDisabledSite({ sites, target, ownerGone, ledger: this.ledger });
        if (!result)
            return undefined;
        this.cancelInflight(siteKey);
        this.registry.commitClaim(siteKey, target.claimId);
        this.hostSites.touch(request.sessionId, target.site, siteKey, request.key);
        this.clearSiteFrame(siteKey, request);
        if (result.kind === 'paused') {
            this.hostSites.setPaused(request.sessionId, siteKey, result.layers);
            return errorResponse('EXTENSION_DISABLED', latestFailure(this.diagnostics, request.sessionId, [
                ...new Set(result.layers.map((entry) => entry.pluginId)),
            ]));
        }
        // A pane outlives a reload of its plugin and draws again once re-activated. A withdrawal drops
        // it from the roster, so this answers only until the renderer has removed the tab.
        return errorResponse('EXTENSION_DISABLED', `${result.owner} is not active in this session`);
    }
    stateVersions(sessionId, pluginId) {
        const activation = this.liveActivation(sessionId, pluginId);
        return activation ? this.services.state.snapshot(activation.input).versions : undefined;
    }
    liveRecords(sessionId) {
        return liveActivationsOf(this.activations.get(sessionId)?.values() ?? [], this.ledger);
    }
    cancelInflight(siteKey) {
        this.inflight.get(siteKey)?.abort(SUPERSEDED);
        this.inflight.delete(siteKey);
    }
    async evaluate(job) {
        this.cancelInflight(job.siteKey);
        const controller = new AbortController();
        this.inflight.set(job.siteKey, controller);
        const deadline = this.clock.setTimeout(() => controller.abort(DEADLINE), this.limits.renderDeadlineMs);
        try {
            for (let attempt = 0;; attempt += 1) {
                const pass = job.band
                    ? await this.bandPass(job.request, job.band, controller.signal)
                    : await this.renderPass(job.request, job.site, job.layers, controller.signal);
                if (pass.result.abortReason || controller.signal.aborted) {
                    return this.aborted(job, pass, pass.result.abortReason ??
                        (typeof controller.signal.reason === 'string' ? controller.signal.reason : undefined));
                }
                if (attempt < this.limits.maxDirtyReruns &&
                    stateDepsChanged(pass.deps, (pluginId) => this.stateVersions(job.request.sessionId, pluginId))) {
                    this.discard(pass, job.layers);
                    continue;
                }
                return this.publish(job, pass);
            }
        }
        finally {
            this.clock.clearTimeout(deadline);
            if (this.inflight.get(job.siteKey) === controller)
                this.inflight.delete(job.siteKey);
            this.registry.clearPendingClaim(job.siteKey, job.claimId);
        }
    }
    async renderPass(request, site, layers, signal) {
        const renderSeq = this.registry.nextSeq();
        const deps = [];
        const result = await dispatchRender({
            ...this.passOptions(request, signal),
            layers,
            core: siteCore(site),
            run: (input) => this.runRenderLayer(input, { renderSeq, site, deps }),
            sanitizeNextProps: (layer, currentProps, candidateProps) => sanitizeLayerSiteProps({
                request,
                pluginId: layer.plugin,
                currentProps,
                candidateProps,
                diagnose: this.diagnose.bind(this),
            }),
        });
        recordSettledLayers(result.layers, layers, (layer) => this.ledger.recordSuccess(layer.breakerKey));
        return { renderSeq, result, deps };
    }
    async bandPass(request, band, signal) {
        const renderSeq = this.registry.nextSeq();
        const deps = [];
        const { result, handles } = await dispatchBand({
            ...band,
            ...this.passOptions(request, signal),
            run: (input, site) => this.runRenderLayer(input, { renderSeq, site, deps }),
            onSuccess: (layer) => this.ledger.recordSuccess(layer.breakerKey),
        });
        return { renderSeq, result, deps, handles };
    }
    passOptions(request, signal) {
        return {
            event: {
                slot: request.slot,
                key: request.key,
                surface: request.surface ?? 'desktop',
                props: request.props,
            },
            signal,
            budgetMs: this.limits.ownTimeBudgetMs,
            clock: this.clock,
            onFailure: (layer, failure) => this.recordFailure(layer, failure, request),
            onUncountedFailure: (layer, failure) => this.recordFailure(layer, failure, request, false),
        };
    }
    async runRenderLayer(input, pass) {
        const { layer } = input;
        const { site } = pass;
        const result = await this.invoker.invoke({
            activation: layer.activation,
            kind: 'render',
            target: { type: 'expected', hook: layer.hook },
            breakerKey: layer.breakerKey,
            writable: false,
            signal: input.signal,
            budget: input.budget,
            site: { slot: input.event.slot, key: input.event.key },
            event: renderLayerEvent(layer, site, input.event),
            render: { renderSeq: pass.renderSeq, spec: site },
            onNext: (event) => input.next(event),
        });
        pass.deps.push(...result.deps);
        return {
            tree: result.invocation.tree ?? siteCore(site),
            own: result.invocation.own ?? [],
            ...(result.invocation.ownIslands ? { ownIslands: result.invocation.ownIslands } : {}),
            ...(result.invocation.limitExceeded
                ? { limitExceeded: result.invocation.limitExceeded }
                : {}),
        };
    }
    aborted(job, pass, reason) {
        this.discard(pass, job.layers);
        if (reason === DEADLINE) {
            this.pushTrace(job.request, job.composite, pass);
            if (this.registry.holdsPending(job.siteKey, job.claimId)) {
                this.clearSiteFrame(job.siteKey, job.request);
            }
        }
        return abortedRenderResponse(reason, pass.renderSeq, job.request.props);
    }
    /** Frees handles a discarded pass bound in its realms. */
    discard(pass, layers) {
        for (const layer of layers) {
            this.supervisor
                .slotHosting(layer.activation.realmKey)
                ?.release(layer.activation.realmKey, [pass.renderSeq]);
        }
    }
    publish(job, pass) {
        const { request } = job;
        const tree = pass.result.tree;
        const coreOnly = isCoreOnly(tree, siteCore(job.site));
        const pausedRows = pausedBandRows(job.band, coreOnly);
        if (pausedRows) {
            this.discard(pass, job.layers);
            this.pushTrace(request, job.composite, pass);
            if (this.registry.commitClaim(job.siteKey, job.claimId)) {
                this.hostSites.touch(request.sessionId, job.site, job.siteKey, request.key);
                this.hostSites.setPaused(request.sessionId, job.siteKey, pausedRows);
                this.clearSiteFrame(job.siteKey, request);
            }
            return errorResponse('EXTENSION_DISABLED', latestFailure(this.diagnostics, request.sessionId, [
                ...new Set(pausedRows.map((entry) => entry.pluginId)),
            ]));
        }
        const missingMixedHost = checkMixedToolGroupHost(request, tree, this.diagnose.bind(this));
        if (!this.registry.commitClaim(job.siteKey, job.claimId)) {
            this.discard(pass, job.layers);
            this.pushTrace(request, job.composite, pass);
            return { kind: 'hostDefault', renderSeq: pass.renderSeq, coreProps: request.props };
        }
        if (missingMixedHost)
            this.discard(pass, job.layers);
        // Handles and row anchors compare the tree with what the layers drew: they are read before the
        // host adds its own `incarnation` to the Islands.
        const handles = missingMixedHost ? new Map() : handleSites(tree, pass.handles);
        const response = buildPublishedRenderResponse({
            islands: this.islands,
            request,
            renderSeq: pass.renderSeq,
            tree,
            layers: job.layers,
            coreOnly: coreOnly || missingMixedHost,
            hasCore: pass.result.core !== undefined,
            coreProps: missingMixedHost
                ? request.props
                : this.coreProps(request, pass.result.core?.props),
            isLive: (record) => this.isLive(record),
            diagnose: this.diagnose.bind(this),
        });
        this.registry.publish(pass.renderSeq, {
            sessionId: request.sessionId,
            slot: request.slot,
            key: request.key,
            siteKey: job.siteKey,
            handles,
            layers: issuedLayersOf(job.layers),
        });
        this.registry.remember({
            sessionId: request.sessionId,
            siteKey: job.siteKey,
            slot: request.slot,
            key: request.key,
            renderSeq: pass.renderSeq,
            propsVersion: request.propsVersion,
            composite: job.composite,
            deps: pass.deps,
            realmKeys: new Set(job.layers.map((layer) => layer.activation.realmKey)),
            response,
        });
        this.hostSites.touch(request.sessionId, job.site, job.siteKey, request.key);
        this.pushTrace(request, job.composite, pass);
        return response;
    }
    pushTrace(request, composite, pass) {
        this.traces.push(renderTraceOf(request, composite, pass.renderSeq, pass.result.layers));
    }
    coreProps(request, props) {
        if (!props || props === request.props)
            return request.props;
        return sanitizeLayerSiteProps({
            request,
            currentProps: request.props,
            candidateProps: props,
            diagnose: this.diagnose.bind(this),
        });
    }
    press(request) {
        return this.gesture('press', request);
    }
    input(request) {
        return this.gesture('input', request);
    }
    select(request) {
        return this.gesture('select', request);
    }
    async gesture(kind, request) {
        const target = resolveGestureTarget(this.registry, request);
        if (!isGestureTarget(target))
            return target;
        const layer = target.record.layers.get(request.plugin);
        const activation = this.liveActivation(request.sessionId, request.plugin);
        if (!layer || !activation || activation.realmKey !== layer.realmKey) {
            return errorResponse('ACTIVATION_RETIRED', 'the plugin revision that drew this was retired');
        }
        // The hook that issued the handle: a plugin may draw a band row and arrange the band's rows.
        const breakerKey = target.record.handles.get(handleKey(request.plugin, target.handle))?.breakerKey ??
            layer.breakerKey;
        if (this.ledger.isRealmDisabled(layer.realmKey) || this.ledger.isHookDisabled(breakerKey)) {
            return errorResponse('EXTENSION_DISABLED', 'the plugin hook is disabled');
        }
        return this.gestures.enqueue(request.sessionId, request.plugin, () => this.runGesture(kind, request, activation, breakerKey));
    }
    /**
     * Finds the target again when its turn comes: a render may have replaced the drawing while the
     * gesture waited. A handle the realm let go between the check and the call is looked up once
     * more; nothing ran for it.
     */
    async runGesture(kind, request, activation, breakerKey) {
        let tried;
        for (;;) {
            const target = resolveGestureTarget(this.registry, request);
            if (!isGestureTarget(target) || !this.drawnBy(target, activation))
                return { stale: true };
            if (tried?.renderSeq === target.renderSeq && tried.handle === target.handle) {
                return { stale: true };
            }
            const response = await this.runAction({
                activation,
                kind,
                breakerKey,
                target: { type: 'handle', renderSeq: target.renderSeq, handle: target.handle },
                site: { slot: request.slot, key: request.key },
                args: request.value === undefined ? [] : [request.value],
            });
            if (!('stale' in response) || tried)
                return response;
            tried = target;
        }
    }
    /** Queued behind a swap, the handle belonged to the retired revision, never to the new one. */
    drawnBy(target, activation) {
        const layer = target.record.layers.get(activation.input.pluginId);
        return this.isLive(activation) && layer?.realmKey === activation.realmKey;
    }
    /** Non-UI family: no fallback, failures count and go back to the caller. */
    async runAction(job) {
        if (!this.isLive(job.activation)) {
            return errorResponse('ACTIVATION_RETIRED', 'the plugin revision was replaced before this ran');
        }
        const layer = {
            plugin: job.activation.input.pluginId,
            tier: job.activation.input.tier,
            breakerKey: job.breakerKey,
        };
        let value;
        let message;
        try {
            const failure = await dispatchGesture({
                layer,
                signal: this.lifetime.signal,
                budgetMs: this.limits.ownTimeBudgetMs,
                clock: this.clock,
                run: async ({ signal, budget }) => {
                    const done = await this.invoker.invoke({ ...job, writable: true, signal, budget });
                    value = done.invocation.value;
                    message = done.invocation.message;
                },
                onFailure: (failed, info) => {
                    if (info.code !== HANDLE_STALE)
                        this.recordFailure(failed, info, job.activation.input);
                },
            });
            if (!failure) {
                this.ledger.recordSuccess(job.breakerKey);
                return {
                    ok: true,
                    ...(value === undefined ? {} : { value }),
                    ...(message === undefined ? {} : { message }),
                };
            }
            if (failure.code === HANDLE_STALE)
                return { stale: true };
            return errorResponse(gestureCode(failure), failure.message);
        }
        catch (error) {
            const reason = error instanceof LayerAborted ? error.reason : CRASHED;
            if (reason === CLOSED)
                return errorResponse('EXTENSION_HOST_CLOSED', 'host closed');
            return errorResponse('EXTENSION_WORKER_CRASHED', 'extension worker restarted');
        }
    }
    // -------------------------------------------------------------------------------------------
    // Islands: bundles, `ui.message` and `ui.fault` of the live incarnations
    islandBundle(sessionId, pluginId, hash) {
        return this.islands.bundle(sessionId, pluginId, hash);
    }
    clearSiteFrame(siteKey, site) {
        this.registry.dropSiteFrame(siteKey);
        this.islands.retireSite(site);
    }
    retireIslands(site) {
        const siteKey = siteKeyOf(site.sessionId, site.slot, site.key);
        this.cancelInflight(siteKey);
        this.hostSites.deleteSite(site.sessionId, siteKey);
        this.registry.evictSite(siteKey, true);
        this.islands.retireSite(site);
    }
    islandMessage(request) {
        return this.islandEvents.message(request);
    }
    islandFault(request) {
        return this.islandEvents.fault(request);
    }
    /**
     * Observe events (two.md §1.2): queued per (session, plugin) before this returns; the turn
     * never awaits them. The promise only lets a self-pacing caller (`session.measure`) wait.
     */
    observe(request) {
        if (this.lifetime.signal.aborted)
            return Promise.resolve();
        return this.observers.dispatch(request);
    }
    runHook(request) {
        if (this.lifetime.signal.aborted) {
            return Promise.resolve({ answered: false, reason: 'failed' });
        }
        return this.observers.runHook(request);
    }
    recordFailure(layer, failure, where, 
    /** False: reported only, not counted toward the breaker. */
    counted = true) {
        const disabled = counted && this.ledger.recordFailure(layer.breakerKey);
        this.diagnose({
            code: failure.code,
            message: failure.message,
            pluginId: layer.plugin,
            ...(where.sessionId ? { sessionId: where.sessionId } : {}),
            ...(where.slot ? { slot: where.slot } : {}),
            ...(where.key ? { key: where.key } : {}),
        });
        if (!disabled)
            return;
        this.diagnose({
            code: 'EXTENSION_DISABLED',
            message: `hook ${layer.breakerKey} disabled after repeated failures`,
            pluginId: layer.plugin,
            ...(where.sessionId ? { sessionId: where.sessionId } : {}),
        });
        this.services.emit({
            type: 'entries-changed',
            pluginId: layer.plugin,
            ...(where.sessionId ? { sessionId: where.sessionId } : {}),
        });
    }
    onWorkerDeath(death) {
        const verdict = this.ledger.applyCrash(death.attribution);
        this.diagnose({
            code: 'EXTENSION_WORKER_CRASHED',
            message: `${death.slotKey} ${death.cause}: ${JSON.stringify(death.attribution)}`,
        });
        this.log.warn({ slot: death.slotKey, cause: death.cause, attribution: death.attribution }, 'extension worker died');
        for (const realmKey of verdict.disabled) {
            this.services.emit({
                type: 'entries-changed',
                pluginId: realmKey.slice(0, realmKey.lastIndexOf('@')),
            });
        }
        if (verdict.switchIsolation && this.supervisor.mode === 'shared') {
            this.supervisor.switchMode('per-plugin');
            this.log.info({ mode: 'per-plugin' }, 'extension isolation switched after repeated unattributed crashes');
        }
        const lost = new Set(death.realmKeys);
        this.islands.retireWhere((island) => lost.has(island.realmKey));
        this.callbacks.drop((subscription) => lost.has(subscription.realmKey));
        this.registry.expireWhere((record) => [...record.layers.values()].some((layer) => lost.has(layer.realmKey)));
        this.invalidateWhere((evaluation) => [...evaluation.realmKeys].some((key) => lost.has(key)));
    }
    onConsole(realmKey, level, text) {
        const pluginId = realmKey ? realmKey.slice(0, realmKey.lastIndexOf('@')) : undefined;
        const verdict = this.consoleQuota.take(pluginId ?? '');
        if (verdict !== 'allowed') {
            if (verdict === 'first-drop') {
                this.diagnose({
                    code: 'console.dropped',
                    message: 'console quota exceeded; dropping until the window rolls',
                    ...(pluginId ? { pluginId } : {}),
                });
            }
            return;
        }
        this.diagnose({ code: `console.${level}`, message: text, ...(pluginId ? { pluginId } : {}) });
    }
    diagnose(entry) {
        this.diagnostics.push({ at: this.clock.now(), ...entry });
    }
    releaseHandles(record, renderSeq) {
        for (const layer of record.layers.values()) {
            this.supervisor.slotHosting(layer.realmKey)?.release(layer.realmKey, [renderSeq]);
        }
    }
    inspect(filter = {}) {
        return {
            isolation: this.supervisor.mode,
            ...inspectHealth(this.ledger, this.traces, this.diagnostics, filter),
        };
    }
    async close() {
        this.lifetime.abort(CLOSED);
        this.themeStarts.finishAll();
        for (const controller of this.inflight.values())
            controller.abort(CLOSED);
        this.inflight.clear();
        this.callbacks.drop(() => true);
        this.hostSites.clear();
        this.registry.close();
        this.islands.close();
        await this.supervisor.close();
    }
}
//# sourceMappingURL=host.js.map