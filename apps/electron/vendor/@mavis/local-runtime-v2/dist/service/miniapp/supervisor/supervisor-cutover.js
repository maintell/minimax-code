import * as cleanup from './cleanup-settlement.js';
import * as errors from '../errors.js';
import { MiniAppCleanupUnprovenError, MiniAppError } from '../errors.js';
import { publishedView } from './supervisor-generation.js';
import { persistExplicitStartFence } from './supervisor-transition.js';
export class SupervisorCutoverCoordinator {
    options;
    /** Cutovers before their point of no return: each can still fail because its backend is gone. */
    undecided = new Map();
    constructor(options) {
        this.options = options;
    }
    async prepare(input) {
        if (input.generation.retirementPromise) {
            await input.generation.retirementPromise;
            this.options.assertCurrentPreparation(input.pluginId, input.preparation);
            return;
        }
        const runtime = input.generation.runtime;
        if (!runtime)
            return;
        const assertCurrent = () => this.assertGenerationCurrent(input.pluginId, input.generation, runtime);
        return prepareDestructiveCutover({
            runtime,
            generation: input.generation,
            deadlineMs: input.deadlineMs,
            signal: input.preparation.controller.signal,
            beginQuiescing: () => this.options.quiescing.set(input.pluginId, input.preparation),
            endQuiescing: () => this.endQuiescing(input.pluginId, input.preparation),
            restorePrePonr: (accepting) => this.restorePrePonr(input, runtime, accepting),
            validate: input.validate,
            assertCurrent,
            onPonr: input.onPonr,
            abandonStart: input.abandonStart,
            watchOwnership: () => this.watchOwnership(input.pluginId, assertCurrent, input.abandonStart),
            persistExplicitStartFence: () => persistExplicitStartFence(this.options.stateStore, input.pluginId, this.options.nowMs()),
            markExplicitlyStopped: () => this.options.explicitlyStopped.add(input.pluginId),
            markCold: () => this.markCold(input.generation, runtime),
            quarantine: (error) => this.options.quarantineCleanupFailure(input.pluginId, error),
        });
    }
    /** Call after a generation lost its runtime or its owner, before anyone is told. */
    ownershipChanged(pluginId) {
        for (const recheck of this.undecided.get(pluginId) ?? [])
            recheck();
    }
    watchOwnership(pluginId, assertCurrent, abandonStart) {
        const recheck = () => {
            try {
                assertCurrent();
            }
            catch {
                // The cutover itself raises this failure at its next check.
                abandonStart();
            }
        };
        const rechecks = this.undecided.get(pluginId) ?? new Set();
        this.undecided.set(pluginId, rechecks.add(recheck));
        return () => {
            rechecks.delete(recheck);
            if (rechecks.size === 0)
                this.undecided.delete(pluginId);
        };
    }
    runtimeOwners(pluginId) {
        const active = this.options.active.get(pluginId);
        const generations = [
            ...(this.options.retiring.get(pluginId) ?? []),
            ...(active ? [active] : []),
        ];
        return generations.filter((generation, index) => Boolean(generation.runtime) && generations.indexOf(generation) === index);
    }
    endQuiescing(pluginId, preparation) {
        if (this.options.quiescing.get(pluginId) === preparation) {
            this.options.quiescing.delete(pluginId);
        }
    }
    restorePrePonr(input, runtime, accepting) {
        if (this.options.active.get(input.pluginId) === input.generation &&
            input.generation.runtime === runtime &&
            !this.options.explicitlyStopped.has(input.pluginId)) {
            input.generation.accepting = accepting;
        }
    }
    assertGenerationCurrent(pluginId, generation, runtime) {
        const owned = this.options.active.get(pluginId) === generation ||
            (this.options.retiring.get(pluginId) ?? []).includes(generation);
        if (owned && generation.runtime === runtime && !this.options.isClosed())
            return;
        throw new MiniAppError('SUPERSEDED', 'Mini App changed before destructive cutover');
    }
    markCold(generation, runtime) {
        generation.accepting = false;
        if (generation.runtime !== runtime)
            return;
        generation.runtime = undefined;
        generation.view = publishedView(generation.candidate, generation.view.miniAppGeneration);
    }
}
async function prepareDestructiveCutover(input) {
    const previousAccepting = input.generation.accepting;
    input.generation.accepting = false;
    input.beginQuiescing();
    let connectorAttempt;
    let forced = false;
    const unwatchOwnership = input.watchOwnership();
    try {
        connectorAttempt = input.runtime.hostConnectorSession?.beginQuiesce({
            deadlineMs: input.deadlineMs,
            signal: input.signal,
        });
        const drain = await (connectorAttempt?.result ?? Promise.resolve('drained'));
        // Last chance to withdraw: a cancellation during the drain (the caller's, or the memory
        // coordinator's once a turn took the App) resumes admission instead of crossing the PONR.
        if (input.signal.aborted)
            throw abortReason(input.signal);
        // Polite first, then forced: calls still running at the drain deadline are aborted at commit.
        forced = drain === 'busy';
        input.assertCurrent();
        await input.validate();
        if (input.signal.aborted)
            throw abortReason(input.signal);
        input.assertCurrent();
        input.persistExplicitStartFence();
    }
    catch (error) {
        input.abandonStart();
        failPrePonr(input, connectorAttempt, previousAccepting, error);
    }
    finally {
        unwatchOwnership();
    }
    input.markExplicitlyStopped();
    input.onPonr();
    const connectorCommit = await cleanup.captureOperation(connectorAttempt ? () => connectorAttempt.commit({ force: forced }) : () => undefined);
    // The start cannot happen any more, but the root is still cleaned up.
    abandonIfRejected(connectorCommit, input.abandonStart);
    const rootCleanup = await cleanup.captureOperation(() => cleanup.cleanupRuntime(input.runtime));
    abandonIfRejected(rootCleanup, input.abandonStart);
    input.endQuiescing();
    if (rootCleanup.status === 'rejected' && errors.isMiniAppCleanupUnproven(rootCleanup.reason)) {
        input.quarantine(rootCleanup.reason);
        throw rootCleanup.reason;
    }
    input.markCold();
    if (connectorCommit.status === 'rejected')
        throw connectorCommit.reason;
    if (rootCleanup.status === 'rejected')
        throw rootCleanup.reason;
}
function abandonIfRejected(result, abandonStart) {
    if (result.status === 'rejected')
        abandonStart();
}
function failPrePonr(input, connectorAttempt, previousAccepting, error) {
    if (connectorAttempt?.resume() ?? true) {
        input.restorePrePonr(previousAccepting);
        input.endQuiescing();
        throw error;
    }
    input.onPonr();
    input.markExplicitlyStopped();
    input.endQuiescing();
    const failure = new MiniAppCleanupUnprovenError('Mini App Host Connector admission could not be restored before cutover', { cause: error });
    input.quarantine(failure);
    throw failure;
}
function abortReason(signal) {
    return signal.reason instanceof Error
        ? signal.reason
        : new MiniAppError('SUPERSEDED', 'Mini App cutover was cancelled');
}
//# sourceMappingURL=supervisor-cutover.js.map