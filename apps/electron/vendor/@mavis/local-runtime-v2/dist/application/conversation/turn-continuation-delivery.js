import { normalizeAbortSource } from '@mavis/agent-core/pi-turn-runner';
import { writeQueryCollapseView, } from '../../service/session-system/index.js';
import {} from '../../service/turn-system/index.js';
import { taskChildConcurrencyRejectionFor, taskChildResumeRejection, taskChildResumeRequestedTurnId, } from './task-child-resume-port.js';
const continuationObservations = new WeakSet();
export class TurnContinuationDeliveryService {
    options;
    constructor(options) {
        this.options = options;
    }
    async open(sessionId, options) {
        if (options?.signal?.aborted) {
            return { accepted: false, reason: 'unavailable' };
        }
        const reservation = this.options.stream.reserve(sessionId);
        let binding;
        try {
            const resume = await this.options.taskChildResume?.prepare({ childSessionId: sessionId });
            if (resume?.kind === 'rejected') {
                reservation.discardIfEmpty();
                return taskChildResumeRejection(resume);
            }
            binding = resume?.kind === 'resume' ? resume.binding : undefined;
            const result = await this.options.turns.continueTurn({
                sessionId,
                ...taskChildResumeRequestedTurnId(binding, undefined),
                ...(options?.remoteControl ? { remoteControl: true } : {}),
                ...(options?.unattended ? { unattended: true } : {}),
                ...(options?.signal ? { signal: options.signal } : {}),
                onAccepted: async ({ turnId }) => {
                    // Before the reservation binds: a row that cannot be persisted must
                    // reject the admission instead of leaving an unbound Turn behind.
                    await binding?.accept(turnId);
                    reservation.bindTurn(turnId);
                    await startContinuationQuery(this.options, sessionId, turnId);
                },
            });
            if (!result.accepted) {
                // Read before the claim is released: an admission rejection carries no
                // occupancy of its own, and the cap is what the user has to act on.
                const concurrency = await taskChildConcurrencyRejectionFor(this.options.taskChildResume, sessionId, result.reason);
                await binding?.fail(new Error(`Turn continuation was rejected: ${result.reason}`));
                reservation.discardIfEmpty();
                return concurrency ?? result;
            }
            binding?.registerCompletion({ turnId: result.turnId, completion: result.completion });
            continuationObservations.add(completeAfterSettlement(result.completion, reservation.complete));
            return {
                accepted: true,
                turnId: result.turnId,
                completion: result.completion,
                frames: reservation.source,
            };
        }
        catch (error) {
            await binding?.fail(error);
            reservation.discardIfEmpty();
            throw error;
        }
    }
}
async function startContinuationQuery(options, sessionId, turnId) {
    try {
        const queryKey = await options.queryCollapse.resolve(sessionId, turnId);
        const state = await options.queryCollapse.start({
            sessionId,
            queryKey,
            currentTurnId: turnId,
        });
        writeQueryCollapseView(options.stream, state);
    }
    catch {
        // Query collapse is an optional display sidecar and cannot reject continuation admission.
    }
}
async function completeAfterSettlement(completion, complete) {
    try {
        await completion;
    }
    finally {
        complete();
    }
}
export function prepareAbortSession(req) {
    const preflightInitiator = req.reason === 'model_switch' || req.reason === 'turn_continuation' ? req.reason : undefined;
    const effectiveReason = req.reason ?? 'user';
    return {
        preflightInitiator,
        effectiveReason,
        abortSource: normalizeAbortSource(effectiveReason),
    };
}
export function buildSessionAbortInput(input) {
    const { req, prepared, onAcceptedGoalPause } = input;
    const initiator = prepared.preflightInitiator;
    const pausesGoal = prepared.abortSource === 'user_stop' || prepared.abortSource === 'session_leave';
    return {
        sessionId: req.id,
        ...(req.turnId ? { turnId: req.turnId } : {}),
        reason: prepared.effectiveReason,
        ...(initiator ? { initiator } : {}),
        // Leaving a conversation pauses its Goal exactly like an explicit
        // stop; only `user_stop` additionally cascades into background work.
        ...(pausesGoal ? { onAccepted: onAcceptedGoalPause } : {}),
    };
}
//# sourceMappingURL=turn-continuation-delivery.js.map