import { waitForRelease } from './wait-for-release.js';
import { isHandedBackOnClose, isPreemptingUserSteering, isUserSteeringProducer, noteAbortInitiator, } from '@mavis/harness';
const DEFAULT_ABORT_TIMEOUT_MS = 5_000;
const DEFAULT_RENEWAL_INTERVAL_MS = 10_000;
/** Turns ended by force whose late writes are still dropped; older ones have long stopped. */
const MAX_FORCE_RELEASED_TURNS = 256;
/** The Desktop Turn control surface one accepted lease gets, over the live entries. */
function scopedTurnControl(entries, lease, publishWait, discardSteering) {
    return {
        setBackgroundTaskWaiting: (waiting) => setBackgroundTaskWaiting(matchingEntry(entries, lease), waiting, publishWait),
        setComputerUseAvailable: (available) => {
            const entry = matchingEntry(entries, lease);
            if (entry?.phase === 'running')
                entry.computerUseAvailable ??= available;
        },
        drainSteering: () => drainSteering(entries, lease),
        steeringSignal: () => matchingEntry(entries, lease)?.steeringWake.signal,
        hasPendingUserSteering: () => holdsUserSteering(matchingEntry(entries, lease)),
        hasPreemptingUserSteering: () => holdsPreemptingUserSteering(matchingEntry(entries, lease)),
        ackSteering: (messages) => ackSteering(entries, lease, messages),
        restoreSteering: (messages) => restoreSteering(entries, lease, messages, discardSteering),
        tryBeginClose: (closeOptions) => tryBeginClose(entries, lease, discardSteering, closeOptions),
        cancelClose: () => cancelClose(entries, lease),
        sealAbnormalTerminal: () => sealAbnormalTerminal(entries, lease, discardSteering),
        openToolResultTail: () => openToolResultTail(entries, lease),
        closeAndClaimToolResultTail: (toolCallId) => closeAndClaimToolResultTail(entries, lease, toolCallId),
        ackToolResultTail: (toolCallId) => ackToolResultTail(entries, lease, toolCallId),
    };
}
function publishActiveTurnCount(options, count) {
    try {
        options.onActiveTurnCountChanged?.(count);
    }
    catch {
        // The observer is best-effort and must never change Turn behavior.
    }
}
export function createTurnController(options) {
    const entries = new Map();
    const forceReleased = new ForceReleasedTurns();
    const publishWait = options.onBackgroundTaskWaitChanged;
    const abortTimeoutMs = positiveInteger(options.abortTimeoutMs, DEFAULT_ABORT_TIMEOUT_MS);
    const renewalIntervalMs = positiveInteger(options.renewalIntervalMs, DEFAULT_RENEWAL_INTERVAL_MS);
    let closed = false;
    let draining = false;
    let pendingAdmissionCount = 0;
    let idleDrain;
    const resolveIdleDrain = () => {
        if (entries.size === 0 && pendingAdmissionCount === 0)
            idleDrain?.resolve();
    };
    const releaseEntry = (entry) => release({ options, entries, publishWait, resolveIdleDrain }, entry);
    const beginDrain = () => {
        draining = true;
        idleDrain ??= deferred();
        resolveIdleDrain();
        return {
            activeTurnCount: entries.size,
            pendingAdmissionCount,
            idle: idleDrain.promise,
        };
    };
    let closePromise;
    const discardSteering = (entry, messages, cause, workClosed) => {
        if (messages.length === 0)
            return;
        try {
            options.onSteeringDiscarded?.({
                sessionId: entry.turn.sessionId,
                turnId: entry.turn.turnId,
                messages,
                cause,
                ...(entry.abortReason ? { abortReason: entry.abortReason } : {}),
                ...(workClosed ? { workClosed } : {}),
                turnReleased: entry.released,
            });
        }
        catch {
            // The steering hand-off must never break Turn teardown.
        }
    };
    function register(input) {
        if (closed)
            throw new Error('Turn controller is shutting down');
        if (entries.has(input.sessionId))
            throw new Error(`Turn already active: ${input.sessionId}`);
        const abortController = new AbortController();
        const turn = { ...input, signal: abortController.signal };
        const released = deferred();
        const entry = {
            turn,
            ...(input.provenance ? { provenance: input.provenance } : {}),
            abortController,
            released: released.promise,
            resolveReleased: released.resolve,
            steering: [],
            steeringWake: new AbortController(),
            steeringIdentities: new Set(),
            steeringClaims: new Set(),
            toolResultTail: [],
            toolResultTailClaims: new Map(),
            toolResultTailOpen: 0,
            phase: 'running',
            releaseListeners: [],
            renewalTimer: setInterval(() => scheduleRenewal(entry), renewalIntervalMs),
        };
        entry.renewalTimer.unref?.();
        entries.set(input.sessionId, entry);
        publishActiveTurnCount(options, entries.size);
        clearBackgroundTaskWaitOnAbort(entry, abortController.signal, publishWait);
        const cancellationReason = options.onRegister?.(input.sessionId, input.turnId);
        if (cancellationReason !== undefined)
            abortEntry(entry, cancellationReason, discardSteering);
        return turn;
    }
    async function renew(entry) {
        try {
            const renewed = await options.renew({
                sessionId: entry.turn.sessionId,
                leaseId: entry.turn.leaseId,
            });
            if (entries.get(entry.turn.sessionId) !== entry || entry.phase !== 'running')
                return;
            if (!renewed)
                abortEntry(entry, 'lease-lost', discardSteering);
        }
        catch {
            if (entries.get(entry.turn.sessionId) === entry && entry.phase === 'running') {
                abortEntry(entry, 'lease-renewal-failed', discardSteering);
            }
        }
        finally {
            entry.renewalTask = undefined;
        }
    }
    function scheduleRenewal(entry) {
        if (entry.renewalTask || entry.phase !== 'running')
            return;
        entry.renewalTask = renew(entry);
    }
    function scope(lease) {
        return scopedTurnControl(entries, lease, publishWait, discardSteering);
    }
    return {
        tryEnterAdmission: () => {
            if (closed || draining)
                return undefined;
            pendingAdmissionCount += 1;
            let released = false;
            return {
                release: () => {
                    if (released)
                        return;
                    released = true;
                    pendingAdmissionCount -= 1;
                    resolveIdleDrain();
                },
            };
        },
        counts: () => ({
            activeTurnCount: entries.size,
            pendingAdmissionCount,
        }),
        beginDrain,
        tryBeginDrainIfIdle: () => {
            if (entries.size > 0 || pendingAdmissionCount > 0) {
                return { acquired: false, activeTurnCount: entries.size, pendingAdmissionCount };
            }
            return { acquired: true, drain: beginDrain() };
        },
        register,
        scope,
        backgroundTaskWait: (sessionId) => entries.get(sessionId)?.backgroundTaskWait,
        abort: async ({ sessionId, turnId, reason, initiator, onAccepted, onReleased }) => {
            const entry = entries.get(sessionId);
            if (!entry)
                return { status: 'not-running' };
            if (turnId && entry.turn.turnId !== turnId)
                return { status: 'turn-mismatch' };
            // Attached before `onAccepted` can yield: the Turn may release while that
            // hook is still running, and the release moment must not be missed.
            watchRelease(entry, onReleased);
            if (entry.phase === 'closing') {
                entry.closeAbortRequested = true;
                await onAccepted?.();
                const released = await waitForRelease(entry.released, abortTimeoutMs);
                return released
                    ? { status: 'released', turnId: entry.turn.turnId }
                    : { status: 'abort-timeout', turnId: entry.turn.turnId };
            }
            if (!entry.turn.signal.aborted)
                abortEntry(entry, reason, discardSteering, initiator);
            await onAccepted?.();
            const released = await waitForRelease(entry.released, abortTimeoutMs);
            return released
                ? { status: 'aborted', turnId: entry.turn.turnId }
                : { status: 'abort-timeout', turnId: entry.turn.turnId };
        },
        steerActiveTurn: (input) => steer(entries, input, 'ordinary', options.onSteeringAdmitted),
        steerToolResultTail: (input) => steer(entries, input, 'tool-result-tail'),
        hasPendingUserSteering: (sessionId) => holdsUserSteering(entries.get(sessionId)),
        beginClose: (lease) => tryBeginClose(entries, lease, discardSteering),
        complete: (turn) => {
            const entry = matchingEntry(entries, turn);
            if (entry)
                releaseEntry(entry);
        },
        forceRelease: (sessionId, turnId) => {
            const entry = entries.get(sessionId);
            if (!entry || entry.turn.turnId !== turnId || !awaitsStop(entry))
                return undefined;
            forceReleased.add(sessionId, turnId);
            releaseEntry(entry);
            return entry.turn;
        },
        isForceReleased: (sessionId, turnId) => forceReleased.has(sessionId, turnId),
        activeTurnId: (sessionId) => entries.get(sessionId)?.turn.turnId,
        activeTurnProvenance: (sessionId) => entries.get(sessionId)?.provenance,
        close: () => {
            if (closePromise)
                return closePromise;
            closed = true;
            const active = [...entries.values()];
            const shutdownAborts = active.filter((entry) => !entry.turn.signal.aborted);
            logRuntimeShutdown(options, active, shutdownAborts);
            for (const entry of shutdownAborts) {
                abortEntry(entry, 'runtime-shutdown', discardSteering);
            }
            closePromise = drainActiveTurns(active, abortTimeoutMs);
            return closePromise;
        },
    };
}
/** Ends the Turn's ownership: completed, or ended by force. */
function release(context, entry) {
    setBackgroundTaskWaiting(entry, false, context.publishWait);
    clearInterval(entry.renewalTimer);
    context.entries.delete(entry.turn.sessionId);
    clearControl(entry);
    // Synchronously, right after `entries.delete`: nothing can register the
    // next Turn in between, so a listener sees the exact release moment.
    notifyReleased(context.options, entry);
    entry.resolveReleased();
    context.resolveIdleDrain();
    publishActiveTurnCount(context.options, context.entries.size);
}
/** A Turn a stop was accepted for: aborted, or asked to stop while closing. */
function awaitsStop(entry) {
    return (entry.phase === 'aborted' || (entry.phase === 'closing' && entry.closeAbortRequested === true));
}
/** The Turns ended by force, newest kept; their late writes are dropped (context reset spec 3.2). */
class ForceReleasedTurns {
    keys = new Set();
    add(sessionId, turnId) {
        this.keys.add(forceReleaseKey(sessionId, turnId));
        if (this.keys.size <= MAX_FORCE_RELEASED_TURNS)
            return;
        const oldest = this.keys.values().next().value;
        if (oldest !== undefined)
            this.keys.delete(oldest);
    }
    has(sessionId, turnId) {
        return this.keys.has(forceReleaseKey(sessionId, turnId));
    }
}
function forceReleaseKey(sessionId, turnId) {
    return `${sessionId}\u0000${turnId}`;
}
function logRuntimeShutdown(options, active, shutdownAborts) {
    try {
        const shutdownAbortEntries = new Set(shutdownAborts);
        options.logger?.info({
            reason: 'runtime-shutdown',
            active_turn_count: active.length,
            shutdown_abort_count: shutdownAborts.length,
            active_turns: active.map((entry) => ({
                session_id: entry.turn.sessionId,
                turn_id: entry.turn.turnId,
                busy_reason: entry.turn.busyReason,
                phase: entry.phase,
                ...(entry.abortReason ? { abort_reason: entry.abortReason } : {}),
                shutdown_abort: shutdownAbortEntries.has(entry),
            })),
        }, '[local-runtime-v2] Turn controller shutdown');
    }
    catch {
        // Diagnostics must never change shutdown behavior.
    }
}
function watchRelease(entry, listener) {
    if (listener)
        entry.releaseListeners.push(listener);
}
/**
 * Runs each accepted abort's `onReleased` exactly once. A failing listener is
 * logged and never reaches the caller settling the Turn: releasing ownership
 * must not depend on a stop's follow-up, nor may one listener starve the next.
 */
function notifyReleased(options, entry) {
    for (const listener of entry.releaseListeners.splice(0)) {
        try {
            listener();
        }
        catch (error) {
            logReleaseListenerFailure(options, entry, error);
        }
    }
}
function logReleaseListenerFailure(options, entry, error) {
    try {
        options.logger?.info({
            event: 'turn_release_listener_failed',
            session_id: entry.turn.sessionId,
            turn_id: entry.turn.turnId,
            error: error instanceof Error ? error.message : String(error),
        }, '[local-runtime-v2] Turn release listener failed');
    }
    catch {
        // Diagnostics must never change release behavior.
    }
}
async function drainActiveTurns(entries, timeoutMs) {
    const drained = await Promise.all(entries.map((entry) => waitForRelease(entryDrain(entry), timeoutMs)));
    const timedOut = entries.filter((_entry, index) => !drained[index]);
    if (timedOut.length === 0)
        return;
    throw new Error(`Turn controller shutdown timed out: ${timedOut.map(({ turn }) => turn.turnId).join(',')}`);
}
async function entryDrain(entry) {
    await Promise.all([entry.released, entry.renewalTask ?? Promise.resolve()]);
}
function steer(entries, input, lane, onAdmitted) {
    const entry = entries.get(input.sessionId);
    if (!entry)
        return Promise.resolve({ status: 'not-running' });
    if (entry.turn.turnId !== input.turnId) {
        return Promise.resolve({ status: 'turn-mismatch' });
    }
    if (entry.turn.busyReason !== 'turn') {
        return Promise.resolve({ status: 'unsupported-delivery' });
    }
    if (isClosedToSteer(entry, input.message, lane))
        return Promise.resolve({ status: 'closing' });
    if (lane === 'tool-result-tail' && entry.toolResultTailOpen === 0) {
        return Promise.resolve({ status: 'delivery-closed' });
    }
    const identity = steeringIdentity(input.message);
    if (entry.steeringIdentities.has(identity)) {
        promoteForegroundSteer(entry.turn, lane, input.foreground);
        return Promise.resolve({ status: 'accepted', turnId: input.turnId });
    }
    // A first Computer Use request cannot join a catalog frozen without the native tools.
    // Unknown means preparation is still running; leave it queued rather than race the snapshot.
    if (requiresComputerUseTurn(entry, input.message, lane)) {
        return Promise.resolve({ status: 'computer-use-requires-new-turn' });
    }
    promoteForegroundSteer(entry.turn, lane, input.foreground);
    const target = lane === 'ordinary' ? entry.steering : entry.toolResultTail;
    target.push(input.message);
    entry.steeringIdentities.add(identity);
    notifySteeringAdmitted(onAdmitted, input);
    wakeOrdinarySteering(entry, lane);
    return Promise.resolve({ status: 'accepted', turnId: input.turnId });
}
function notifySteeringAdmitted(onAdmitted, input) {
    if (!onAdmitted)
        return;
    try {
        onAdmitted({ sessionId: input.sessionId, turnId: input.turnId, message: input.message });
    }
    catch {
        // Observation never changes whether a steer is accepted.
    }
}
/**
 * A closing Turn takes no steering. After a Stop continuation reopened it, user
 * steering still waits: the close already requeued earlier user input, which
 * newer input must not overtake. Machine delivery joins the continuation.
 */
function isClosedToSteer(entry, message, lane) {
    if (entry.phase !== 'running')
        return true;
    return (lane === 'ordinary' &&
        entry.reopenedAfterClose === true &&
        isUserSteeringProducer(message.producerId));
}
function requiresComputerUseTurn(entry, message, lane) {
    if (lane !== 'ordinary' || entry.computerUseAvailable === true)
        return false;
    return (message.message.computerUse?.enable === true ||
        message.batchMembers?.some((member) => member.message.computerUse?.enable === true) === true);
}
function promoteForegroundSteer(turn, lane, foreground) {
    if (lane === 'ordinary' && foreground)
        turn.foreground = true;
}
function wakeOrdinarySteering(entry, lane) {
    if (lane !== 'ordinary')
        return;
    const wake = entry.steeringWake;
    entry.steeringWake = new AbortController();
    wake.abort();
}
/** The wake fires for every ordinary producer; only user producers count as user steering. */
function holdsUserSteering(entry) {
    return entry?.steering.some((message) => isUserSteeringProducer(message.producerId)) ?? false;
}
function holdsPreemptingUserSteering(entry) {
    return entry?.steering.some(isPreemptingUserSteering) ?? false;
}
function drainSteering(entries, lease) {
    const entry = matchingEntry(entries, lease);
    if (!entry || entry.phase === 'aborted')
        return [];
    const claimed = entry.steering.splice(0);
    claimed.forEach((message) => entry.steeringClaims.add(steeringIdentity(message)));
    return claimed;
}
function ackSteering(entries, lease, messages) {
    const entry = matchingEntry(entries, lease);
    messages.forEach((message) => entry?.steeringClaims.delete(steeringIdentity(message)));
}
function restoreSteering(entries, lease, messages, onDiscarded) {
    const entry = matchingEntry(entries, lease);
    if (!entry)
        return;
    const restored = messages.filter((message) => {
        const identity = steeringIdentity(message);
        if (!entry.steeringClaims.has(identity))
            return false;
        entry.steeringClaims.delete(identity);
        return true;
    });
    if (entry.phase === 'aborted') {
        onDiscarded(entry, restored, 'abort');
        return;
    }
    entry.steering.unshift(...restored);
}
function openToolResultTail(entries, lease) {
    const entry = matchingEntry(entries, lease);
    if (!entry || entry.phase !== 'running')
        return false;
    entry.toolResultTailOpen += 1;
    return true;
}
function closeAndClaimToolResultTail(entries, lease, toolCallId) {
    const entry = matchingEntry(entries, lease);
    if (!entry || entry.phase === 'aborted')
        return [];
    entry.toolResultTailOpen = Math.max(0, entry.toolResultTailOpen - 1);
    const replay = entry.toolResultTailClaims.get(toolCallId);
    if (replay)
        return replay;
    const claimed = entry.toolResultTail.splice(0);
    if (claimed.length > 0)
        entry.toolResultTailClaims.set(toolCallId, claimed);
    return claimed;
}
function ackToolResultTail(entries, lease, toolCallId) {
    matchingEntry(entries, lease)?.toolResultTailClaims.delete(toolCallId);
}
function tryBeginClose(entries, lease, onDiscarded, options) {
    const workClosed = options?.workClosed === true;
    const final = options?.final === true;
    const entry = matchingEntry(entries, lease);
    if (!entry)
        return { closed: false, reason: 'stale-lease' };
    if (entry.phase === 'aborted') {
        return {
            closed: false,
            reason: 'aborted',
            ...(entry.abortReason ? { abortReason: entry.abortReason } : {}),
        };
    }
    // A final close comes after the runner's last poll, when no request is left
    // to consume anything: holding it would only let `complete` drop the user
    // steering the close hands back below.
    if (!final && hasInFlightConsumption(entry))
        return { closed: false, reason: 'steer-pending' };
    // Acknowledged non-user steering (cron, communication, task appends) has no
    // requeue lane: hold the close so the runner polls again and consumes it,
    // matching the pre-exit-boundary contract. Losing delivered machine input
    // outweighs finishing the answer one step earlier.
    if (!final &&
        entry.steering.some((message) => !isHandedBackOnClose(message.producerId, workClosed))) {
        return { closed: false, reason: 'steer-pending' };
    }
    // Exit-boundary rule: user steering that was not consumed by the final step
    // never extends the finished answer. The batch goes to the discard callback
    // (user producers are requeued as plain queries) and the close proceeds.
    if (entry.steering.length > 0) {
        onDiscarded(entry, entry.steering.splice(0), 'exit-close', workClosed);
    }
    entry.phase = 'closing';
    return { closed: true };
}
/**
 * Reverts a won close when the Turn keeps running after all (a Stop hook asked
 * the Agent to continue). Refused once the Turn was aborted, or a stop arrived
 * while it was closing: that stop already promised the user the Turn ends.
 */
function cancelClose(entries, lease) {
    const entry = matchingEntry(entries, lease);
    if (!entry || entry.phase !== 'closing' || entry.closeAbortRequested)
        return false;
    if (entry.turn.signal.aborted)
        return false;
    entry.phase = 'running';
    entry.reopenedAfterClose = true;
    return true;
}
function sealAbnormalTerminal(entries, lease, onDiscarded) {
    const entry = matchingEntry(entries, lease);
    if (!entry) {
        return Promise.reject(new Error(`Stale Turn lease: ${lease.sessionId}/${lease.turnId}`));
    }
    onDiscarded(entry, entry.steering.slice(), 'abnormal-seal');
    clearControl(entry);
    if (entry.phase !== 'aborted')
        entry.phase = 'closing';
    return Promise.resolve();
}
function matchingEntry(entries, turn) {
    const entry = entries.get(turn.sessionId);
    if (!entry)
        return undefined;
    const accepted = entry.turn;
    return accepted.turnId === turn.turnId &&
        accepted.leaseId === turn.leaseId &&
        accepted.acceptedSequence === turn.acceptedSequence &&
        accepted.busyReason === turn.busyReason &&
        accepted.signal === turn.signal
        ? entry
        : undefined;
}
function abortEntry(entry, reason, onDiscarded, initiator) {
    clearInterval(entry.renewalTimer);
    entry.phase = 'aborted';
    entry.abortReason = reason;
    onDiscarded(entry, entry.steering.slice(), 'abort');
    clearControl(entry, true);
    // Noted before the signal fires: whoever reads the reason can read the initiator too.
    if (initiator)
        noteAbortInitiator(entry.turn.signal, initiator);
    entry.abortController.abort(reason);
}
function clearControl(entry, preserveSteeringClaims = false) {
    entry.steering.splice(0);
    if (!preserveSteeringClaims)
        entry.steeringClaims.clear();
    entry.toolResultTail.splice(0);
    entry.toolResultTailClaims.clear();
    entry.toolResultTailOpen = 0;
}
/** Drained or claimed steering whose consumption is still committing. */
function hasInFlightConsumption(entry) {
    return (entry.steeringClaims.size > 0 ||
        entry.toolResultTail.length > 0 ||
        entry.toolResultTailClaims.size > 0);
}
function steeringIdentity(message) {
    return `${message.producerId}\u0000${message.idempotencyKey}`;
}
function deferred() {
    let resolvePromise;
    const promise = new Promise((resolve) => {
        resolvePromise = resolve;
    });
    return { promise, resolve: () => resolvePromise?.() };
}
function positiveInteger(value, fallback) {
    return Math.max(1, Math.floor(value ?? fallback));
}
function setBackgroundTaskWaiting(entry, waiting, publish) {
    if (!entry)
        return;
    const nextWaiting = waiting && entry.phase === 'running';
    if ((entry.backgroundTaskWait?.waiting ?? false) === nextWaiting)
        return;
    const state = {
        turnId: entry.turn.turnId,
        turnSequence: entry.turn.acceptedSequence,
        revision: (entry.backgroundTaskWait?.revision ?? 0) + 1,
        waiting: nextWaiting,
    };
    entry.backgroundTaskWait = state;
    try {
        publish?.({ sessionId: entry.turn.sessionId, ...state });
    }
    catch {
        // Display notification failure cannot interrupt an accepted Turn.
    }
}
function clearBackgroundTaskWaitOnAbort(entry, signal, publish) {
    signal.addEventListener('abort', () => setBackgroundTaskWaiting(entry, false, publish), {
        once: true,
    });
}
//# sourceMappingURL=turn.controller.js.map