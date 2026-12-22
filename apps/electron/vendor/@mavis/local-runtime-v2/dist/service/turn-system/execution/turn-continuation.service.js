function createSessionScopedHistoryReader(sessionId, history) {
    let cached;
    return (targetSessionId) => {
        if (targetSessionId !== sessionId)
            return history.inspectActive(targetSessionId);
        cached ??= history.inspectActive(targetSessionId);
        return cached;
    };
}
function findLatestUserTurnId(snapshot) {
    for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
        const message = snapshot.messages[index];
        if (isUserRoleRecord(message))
            return snapshot.turnIdVector?.[index];
    }
    return undefined;
}
function isUserRoleRecord(value) {
    return value !== null && typeof value === 'object' && Reflect.get(value, 'role') === 'user';
}
export function createTurnContinuationService(options) {
    const decide = async (sessionId, includeProvenance) => {
        if (options.execution.activeTurnId(sessionId)) {
            return { state: 'running', previousTurnFailed: false };
        }
        const readHistory = createSessionScopedHistoryReader(sessionId, options.history);
        const terminal = await options.previousTurn.readTerminal(sessionId);
        const failedTurnId = terminal?.outcome === 'failed' ? terminal.turnId : undefined;
        const inspection = await options.harness.inspectContinuation({
            sessionId,
            history: { inspect: readHistory },
            ...(failedTurnId !== undefined ? { failedTurnId } : {}),
        });
        const previousTurnFailed = failedTurnId !== undefined;
        logWaitDecision(options.logger, { sessionId, terminal, previousTurnFailed, inspection });
        if (!includeProvenance || inspection.state !== 'available') {
            return { state: inspection.state, previousTurnFailed };
        }
        // Keep the source of the input being resumed, never the last IM chat used
        // by this Session. Repeated retries may have no new user message.
        const continuedFromTurnId = findLatestUserTurnId(await readHistory(sessionId));
        return {
            state: inspection.state,
            previousTurnFailed,
            ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
        };
    };
    return {
        inspect: async (sessionId) => ({ state: (await decide(sessionId, false)).state }),
        continueTurn: async (input) => {
            if (input.signal?.aborted)
                return { accepted: false, reason: 'unavailable' };
            const decision = await decide(input.sessionId, true);
            if (input.signal?.aborted)
                return { accepted: false, reason: 'unavailable' };
            if (decision.state === 'running')
                return { accepted: false, reason: 'active-turn' };
            if (decision.state !== 'available') {
                return { accepted: false, reason: decision.state };
            }
            return options.execution.submit(buildContinuationSubmission(input, decision));
        },
    };
}
/**
 * Records only the two decisions a support reader cannot reconstruct from the
 * interface: a tail still holding the Turn for the user, and rule 1 overriding
 * such a tail because the previous Turn failed.
 */
function continuationProvenance(sessionId, continuedFromTurnId, flags) {
    const sourceContext = {
        ...(continuedFromTurnId ? { continuedFromTurnId } : {}),
        ...(flags.remoteControl ? { remoteControl: true } : {}),
        ...(flags.unattended ? { unattended: true } : {}),
    };
    return {
        source: 'turn-continuation',
        routingFingerprint: `turn-continuation:${sessionId}`,
        ...(Object.keys(sourceContext).length > 0 ? { sourceContext } : {}),
    };
}
function buildContinuationSubmission(input, decision) {
    return {
        sessionId: input.sessionId,
        ...(input.requestedTurnId ? { requestedTurnId: input.requestedTurnId } : {}),
        input: { text: '' },
        genuineUserQueryText: '',
        provenance: continuationProvenance(input.sessionId, decision.continuedFromTurnId, input),
        clientIntent: 'turn-continuation',
        admissionPriority: { kind: 'turn-continuation' },
        executionMode: 'continuation',
        // Preflight re-derives the same state after admission cleared the
        // durable failure fact, so the decision travels with the request.
        ...(decision.previousTurnFailed ? { continuationAfterFailedTurn: true } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.onAccepted
            ? {
                preDelivery: {
                    accept: ({ turnId }) => input.onAccepted?.({ turnId }),
                },
            }
            : {}),
    };
}
function logWaitDecision(logger, input) {
    if (!logger)
        return;
    const tail = input.inspection.tailWait;
    const fields = {
        session_id: input.sessionId,
        tail_tool_name: tail?.toolName,
        waiting_for_user: tail?.waitingForUser,
        // The previous Turn's terminal outcome, not the Session status field.
        previous_turn_outcome: input.terminal?.outcome ?? 'unknown',
        tail_turn_id: input.inspection.tailTurnId,
        previous_turn_id: input.terminal?.turnId,
    };
    if (input.inspection.state === 'waiting-for-user') {
        logger.info(fields, 'Turn continuation is waiting for the user');
        return;
    }
    if (input.previousTurnFailed && tail?.waiting === true) {
        logger.info(fields, 'Turn continuation ignored the user wait after a failed Turn');
    }
}
//# sourceMappingURL=turn-continuation.service.js.map