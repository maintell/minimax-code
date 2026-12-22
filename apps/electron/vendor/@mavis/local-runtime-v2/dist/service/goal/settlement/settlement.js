import {} from '@mavis/goal';
import { firstGoalBlocker } from '../admission/blockers.js';
import { effectiveGoalBudgetLimits } from './settlement-gates.js';
import { goalFailureTransition, settlementTransitionDecision, } from './settlement-transitions.js';
import { sanitizeUsageCounter, threadGoalTurnToolActivity } from './turn-work-signals.js';
import { normalizeVerificationResult, ThreadGoalVerificationSettlement, } from '../verification/verification-settlement.js';
import { publishThreadGoalEvent } from '../observability/wiring.js';
import { emitThreadGoalWorkerProposalDecision, threadGoalWorkerProposalInput, } from './worker-proposal.js';
const NO_BUDGET_DECISION = { tokens: null, mainTurns: null, activeSeconds: null };
/** Owns bound usage accounting and the ten-stage terminal Goal decision pipeline. */
export class GoalSettlement {
    deps;
    verification;
    constructor(deps) {
        this.deps = deps;
        this.verification = new ThreadGoalVerificationSettlement({
            store: deps.store(),
            nowMs: deps.runtime.nowMs,
            configGetter: deps.runtime.configGetter,
            publishGlobalEvent: deps.runtime.publishGlobalEvent,
            reportFailure: deps.runtime.reportFailure,
            formatError: deps.runtime.formatError,
            emitRuntimeEvent: deps.runtime.emitRuntimeEvent,
            emitStateTransition: deps.runtime.emitStateTransition,
            loadObjectiveImages: deps.runtime.loadObjectiveImages,
        });
    }
    bindVerifier(verifier, transcriptWindowReader) {
        this.verification.bind(verifier, transcriptWindowReader);
    }
    abortVerification(sessionId, reason) {
        this.verification.abortSession(sessionId, reason);
    }
    async recordTurnAccounting(sessionId, turnId) {
        const attempt = await this.attemptTurnAccounting(sessionId, turnId);
        return attempt.kind === 'ok' ? attempt.accounting : undefined;
    }
    boundTurnActiveSeconds(timing, goal) {
        if (!timing)
            return 0;
        return goal
            ? this.deps.timeAccounting.elapsedSeconds(timing, goal)
            : this.deps.turnTimingReader.elapsedSeconds(timing);
    }
    emitBudgetDecision(result) {
        if (!result.transitioned || !result.goal)
            return;
        this.deps.runtime.emitRuntimeEvent({
            type: 'goal.budget_decided',
            at: this.deps.runtime.nowMs(),
            payload: {
                goalId: result.goal.goalId,
                sessionId: result.goal.sessionId,
                decision: 'limited',
                dimension: result.transitioned,
                tokensUsed: result.goal.tokensUsed,
                turnsUsed: result.goal.turnsUsed,
                activeSeconds: result.goal.timeUsedSeconds,
            },
        });
        this.deps.runtime.emitStateTransition('active', result.goal);
    }
    async attemptTurnAccounting(sessionId, turnId, decideBudget = true) {
        if (!this.deps.runtime.isEnabled())
            return { kind: 'not_a_goal_turn' };
        const cached = this.deps.turnContext.getAccounting(turnId);
        if (cached)
            return { kind: 'ok', accounting: cached };
        const boundTurn = this.deps.turnContext.getBinding(turnId);
        if (!boundTurn)
            return { kind: 'not_a_goal_turn' };
        const timing = this.deps.turnTimingReader.getByTurn(sessionId, turnId);
        let accountingCompleted = false;
        try {
            const goal = await this.deps.store().getById(boundTurn.binding.goalId);
            if (goal?.kickoffState === 'enqueued') {
                await this.deps.continuation.consumeDeliveredInitial(goal);
            }
            const activeSeconds = this.boundTurnActiveSeconds(timing, goal);
            // Tokens were charged request by request and the request budget is
            // decided after the Turn's result (`limitAtWorkBudget`); the Turn end
            // charges only its active time. A Turn whose own result decides the
            // Goal's state (failed, retracted) is charged without a budget stop, so
            // a real failure is not recorded as a budget end (spec §5.3).
            const result = await this.deps.store().bumpBoundUsage(boundTurn.binding, { tokens: 0, activeSeconds, mainTurns: 0 }, decideBudget
                ? {
                    ...effectiveGoalBudgetLimits(goal, this.deps.runtime.configGetter),
                    mainTurns: null,
                }
                : NO_BUDGET_DECISION);
            const accounting = { boundTurn, activeSeconds, result };
            accountingCompleted = true;
            this.deps.turnContext.setAccounting(turnId, accounting);
            if (result.goal) {
                publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, {
                    type: 'updated',
                    goal: result.goal,
                });
            }
            this.emitBudgetDecision(result);
            return { kind: 'ok', accounting };
        }
        catch (error) {
            this.deps.runtime.reportFailure(sessionId, `thread_goal_accounting_failed:${this.deps.runtime.formatError(error)}`);
            return { kind: 'accounting_failed', error, boundTurn };
        }
        finally {
            if (accountingCompleted && timing)
                this.deps.timeAccounting.finish(timing);
        }
    }
    async settleInjectedTurn(input) {
        const decision = await this.runDecisionPipeline(input);
        // An out-of-band decision epoch advance — a user PATCH, or the breaker
        // reset this very Turn committed when it is an explicit user Turn — left
        // the Goal without a runner: the pipeline above stopped at the stale stage
        // and the Queue item bound to the old epoch was cancelled. Rebuild the
        // follow-up from durable state; the stages that already enqueued one
        // drained the marker, so this can never double-submit.
        await this.deps.continuation.drainContinuationRearm(input);
        return decision;
    }
    async runDecisionPipeline(input) {
        const accounted = await this.stage1Account(input);
        if ('stage' in accounted)
            return accounted;
        const classified = this.stage2ClassifyStale(input, accounted.accounting);
        if ('stage' in classified)
            return classified;
        const terminal = await this.stage3ClassifyTerminal(classified.context);
        if (terminal)
            return terminal;
        const budget = await this.stage4FinalizeBudget(classified.context);
        if (budget)
            return budget;
        const dependency = await this.stage5CheckDependencies(classified.context);
        if (dependency)
            return dependency;
        await this.verification.applyPolicy(classified.context);
        const verification = await this.verification.accountAndRecord(classified.context);
        const charged = await this.verification.chargeVerifierUsage(classified.context);
        if (verification)
            return verification;
        if (charged)
            return charged;
        const breaker = await this.stage8ApplyBreaker(classified.context);
        if (breaker)
            return breaker;
        const finalDecision = await this.stage9CommitDecision(classified.context);
        if (finalDecision)
            return finalDecision;
        return this.stage10SubmitContinuation(classified.context);
    }
    async stage1Account(input) {
        const attempt = await this.attemptTurnAccounting(input.sessionId, input.turnId, !input.retracted && input.status !== 'failed');
        if (attempt.kind === 'not_a_goal_turn') {
            return { stage: 1, action: 'ignored', reason: 'not_a_goal_turn' };
        }
        if (attempt.kind === 'accounting_failed') {
            return this.pauseAfterAccountingFailure(attempt.boundTurn);
        }
        const { accounting } = attempt;
        this.deps.runtime.emitRuntimeEvent({
            type: 'goal.turn_settled',
            at: this.deps.runtime.nowMs(),
            payload: {
                goalId: accounting.boundTurn.binding.goalId,
                sessionId: input.sessionId,
                turnId: input.turnId,
                status: input.status,
                ...(input.status === 'failed' ? { failureClass: input.failureClass ?? 'unknown' } : {}),
                tokens: sanitizeUsageCounter(input.tokens),
                ...(input.usageIncomplete ? { usageIncomplete: true } : {}),
                activeSeconds: accounting.activeSeconds,
            },
        });
        return { accounting };
    }
    async pauseAfterAccountingFailure(boundTurn) {
        const reason = 'paused(accounting_unavailable)';
        const settled = await this.deps.store().settleBoundTurn({
            goalId: boundTurn.binding.goalId,
            expectedEpoch: boundTurn.binding.admittedGoalUpdatedAt,
            objectiveDigest: boundTurn.binding.objectiveDigest,
            next: { status: 'paused', statusReason: reason },
        });
        if (settled.status === 'stale') {
            return {
                stage: 1,
                action: 'stale',
                reason: settled.staleReason,
                ...(settled.goal ? { goalId: settled.goal.goalId } : {}),
            };
        }
        this.deps.runtime.emitStateTransition('active', settled.goal);
        publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, {
            type: 'updated',
            goal: settled.goal,
        });
        return {
            stage: 1,
            action: 'settled',
            reason,
            goalId: settled.goal.goalId,
            decisionEpoch: settled.decisionEpoch,
        };
    }
    stage2ClassifyStale(input, accounting) {
        const goal = accounting.result.goal;
        if (accounting.result.staleReason || !goal || accounting.result.decisionEpoch === undefined) {
            return {
                stage: 2,
                action: 'stale',
                reason: accounting.result.staleReason ?? 'missing_goal',
                goalId: accounting.boundTurn.binding.goalId,
                ...(accounting.result.decisionEpoch !== undefined
                    ? { decisionEpoch: accounting.result.decisionEpoch }
                    : {}),
            };
        }
        const signal = this.deps.turnContext.getSignal(input.turnId);
        return { context: { input, accounting, goal, ...(signal ? { signal } : {}) } };
    }
    async stage3ClassifyTerminal(context) {
        if (context.input.retracted) {
            const next = { status: 'paused', statusReason: 'paused(retracted)' };
            return settlementTransitionDecision(3, next.statusReason, await this.settleBoundStatus(context.accounting, next));
        }
        if (context.input.status === 'failed') {
            // The recovery time is read here, at the moment the stop is decided, so
            // it is committed by the same guarded write. Reading it later would risk
            // attaching a schedule to a Goal that has already moved on.
            const failureClass = context.input.failureClass ?? 'unknown';
            const recoverAtMs = await this.deps.runtime.readUsageRecoveryHint?.(context.input.turnId, {
                sessionId: context.input.sessionId,
                failureClass,
                ...(context.input.workerModelKey ? { workerModelKey: context.input.workerModelKey } : {}),
            });
            const next = goalFailureTransition(failureClass, recoverAtMs);
            return settlementTransitionDecision(3, next.statusReason, await this.settleBoundStatus(context.accounting, next));
        }
        if (context.input.status === 'aborted') {
            return {
                stage: 3,
                action: 'stopped',
                reason: 'turn_aborted',
                goalId: context.goal.goalId,
                decisionEpoch: context.goal.updatedAt,
            };
        }
        return undefined;
    }
    async stage4FinalizeBudget(context) {
        if (context.goal.status !== 'budget_limited')
            return undefined;
        // The Turn already wrapped up in place (see GoalRequestAccounting); no
        // separate summary Turn follows a budget stop.
        return {
            stage: 4,
            action: 'budget_limited',
            reason: context.goal.statusReason ?? 'budget_limited',
            goalId: context.goal.goalId,
            decisionEpoch: context.goal.updatedAt,
        };
    }
    async stage5CheckDependencies(context) {
        // The same ordered blocker list admission uses; the settlement gates carry
        // no Plan check, so a Plan never defers a settling Turn.
        const dependency = await firstGoalBlocker(this.deps.gates, context.goal);
        if (!dependency) {
            // A rejected ask_user never creates a pending questionnaire. Without this
            // guard, paraphrased requests for the same answer bypass the reply breaker
            // and keep spending requests. Let the current Turn repair the call first;
            // only an unresolved committed failure requires explicit user recovery.
            if (!context.input.questionnaireFailed)
                return undefined;
            const next = { status: 'paused', statusReason: 'paused(questionnaire_failed)' };
            return settlementTransitionDecision(5, next.statusReason, await this.settleBoundStatus(context.accounting, next));
        }
        // This Turn leaves the pipeline before the breaker stage, but its real tool
        // calls still have to interrupt the no-tool streak. Persist that first so
        // the deferred continuation is enqueued against the resulting epoch.
        context.goal = await this.deps.breaker.clearNoToolStreak(context.goal, this.turnToolActivity(context));
        await this.deps.continuation.enqueueActive(context.input);
        return {
            stage: 5,
            action: 'deferred',
            reason: `deferred(${dependency})`,
            goalId: context.goal.goalId,
            decisionEpoch: context.goal.updatedAt,
        };
    }
    async stage8ApplyBreaker(context) {
        if (context.verificationAlreadyRecorded)
            return undefined;
        if (context.verificationOutcome?.type === 'result') {
            const verdict = normalizeVerificationResult(context.verificationOutcome.result).verdict
                .verdict;
            if (verdict !== 'not_met')
                return undefined;
        }
        if (context.proposedTransition && context.proposedTransition.status !== 'complete') {
            return undefined;
        }
        if (context.goal.status !== 'active')
            return undefined;
        // The breaker writes and advances the Goal epoch, so a settlement retry
        // must replay the first decision instead of scoring this Turn again.
        const breaker = this.deps.turnContext.getBreakerDecision(context.input.turnId) ??
            (await this.deps.breaker.apply(context.goal, context.input.finalAssistantText, context.proposedTransition?.status === 'complete', this.turnToolActivity(context)));
        this.deps.turnContext.setBreakerDecision(context.input.turnId, context.input.sessionId, breaker);
        if (breaker.action === 'stop') {
            return {
                stage: 8,
                action: 'stopped',
                reason: breaker.reason ?? 'breaker_stopped',
                goalId: context.goal.goalId,
            };
        }
        context.goal = breaker.goal;
        return undefined;
    }
    /** This Turn's tool activity, with calls that only repeated recent ones marked `repeated` or `rerun`. */
    turnToolActivity(context) {
        return this.deps.breaker.observeToolWork({
            goalId: context.goal.goalId,
            turnId: context.input.turnId,
            activity: threadGoalTurnToolActivity(context),
            calls: context.input.workSignals?.toolCallObservations,
        });
    }
    async stage9CommitDecision(context) {
        if (!context.proposedTransition)
            return undefined;
        const settled = await this.settleBoundStatus(context.accounting, context.proposedTransition, context.goal, threadGoalWorkerProposalInput(context.signal, context.input.turnId));
        emitThreadGoalWorkerProposalDecision({
            signal: context.signal,
            sessionId: context.input.sessionId,
            turnId: context.input.turnId,
            result: settled,
            at: this.deps.runtime.nowMs(),
            emit: this.deps.runtime.emitRuntimeEvent,
        });
        if (context.verificationOutcome?.type === 'failure') {
            this.verification.emitDecision(context, settled.status === 'stale' ? 'stale' : 'unavailable');
        }
        return settlementTransitionDecision(9, context.proposedTransition.statusReason, settled);
    }
    async stage10SubmitContinuation(context) {
        const limited = await this.limitAtWorkBudget(context);
        if (limited)
            return limited;
        await this.deps.continuation.enqueueActive(context.input);
        return {
            stage: 10,
            action: 'continued',
            reason: 'goal_active',
            goalId: context.goal.goalId,
            decisionEpoch: context.goal.updatedAt,
        };
    }
    /**
     * The work request budget is decided here, after the Turn's own result: a
     * completion proposal in the last work request was already verified above
     * (`met` completed the Goal before this stage), so reaching here with the
     * budget used up means there is no next work request to continue with.
     */
    async limitAtWorkBudget(context) {
        const limit = effectiveGoalBudgetLimits(context.goal, this.deps.runtime.configGetter).mainTurns;
        const occupied = context.goal.accounting?.workOccupied;
        if (limit === null || occupied === undefined || occupied < limit)
            return undefined;
        const next = { status: 'budget_limited', statusReason: 'budget_limited(main_turn)' };
        const settled = await this.settleBoundStatus(context.accounting, next, context.goal);
        if (settled.status === 'settled') {
            this.deps.runtime.emitRuntimeEvent({
                type: 'goal.budget_decided',
                at: this.deps.runtime.nowMs(),
                payload: {
                    goalId: settled.goal.goalId,
                    sessionId: settled.goal.sessionId,
                    decision: 'limited',
                    dimension: 'main_turn',
                    tokensUsed: settled.goal.tokensUsed,
                    turnsUsed: settled.goal.turnsUsed,
                    activeSeconds: settled.goal.timeUsedSeconds,
                },
            });
        }
        return settlementTransitionDecision(10, next.statusReason, settled);
    }
    async settleBoundStatus(accounting, next, decisionGoal = accounting.result.goal, workerProposal) {
        if (!decisionGoal)
            return { status: 'stale', staleReason: 'missing_goal' };
        const settled = await this.deps.store().settleBoundTurn({
            goalId: accounting.boundTurn.binding.goalId,
            expectedEpoch: decisionGoal.updatedAt,
            objectiveDigest: accounting.boundTurn.binding.objectiveDigest,
            next,
            ...(workerProposal ? { workerProposal } : {}),
        });
        if (settled.status === 'settled') {
            this.deps.runtime.syncUsageRecovery(settled.goal);
            this.deps.runtime.emitStateTransition(decisionGoal.status, settled.goal);
            publishThreadGoalEvent(this.deps.runtime.publishGlobalEvent, {
                type: 'updated',
                goal: settled.goal,
            });
        }
        return settled;
    }
}
//# sourceMappingURL=settlement.js.map