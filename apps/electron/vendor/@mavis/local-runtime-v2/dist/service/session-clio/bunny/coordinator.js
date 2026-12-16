import { KeyedOperationLane } from '@mavis/shared/keyed-operation-lane';
import { applySessionClioEvent, createSessionClioState, EvalQueryTrigger, EvalStepType, EvalTurnStatus, isSessionClioSealed, SESSION_CLIO_INACTIVITY_MS, SESSION_CLIO_INPUT_VERSION, sessionClioDeadlineMs, } from '@mavis/shared/session-clio';
import { attributeBunnyMainTurn, findPreCreateWindowTurns, isBunnyHumanSource, } from './attribution.js';
import { formatBunnySpaceSessionId, isBunnySpaceSessionId, parseBunnySpaceSessionId, } from './space-id.js';
/**
 * Open spaces evaluated per tick. The scan is no longer limited to spaces past their 72h
 * deadline, so this bounds a per-minute sweep of every open space. A tick that fills the
 * page hands the next tick a cursor, so the sweep rotates through all of them: spaces that
 * keep waiting cost one page instead of starving every space behind them.
 */
const BUNNY_DUE_SCAN_LIMIT = 256;
const MAX_EPOCH_PROBE = 10_000;
/** Re-states an unchanged wait at most this often, so a long wait stays visible in logs. */
const WAIT_LOG_HEARTBEAT_MS = 30 * 60_000;
/** Bounds the wait bookkeeping; the oldest entry is dropped above it. */
const MAX_WAIT_LOG_ENTRIES = 512;
/**
 * Coordinates Bunny's dual-source (main conversation + task sessions) Session Clio
 * reporting over the existing `SessionClioStore` and outbox tables.
 */
export function createBunnySessionClioCoordinator(options) {
    const lane = new KeyedOperationLane();
    const lastWaitLog = new Map();
    /** Last row of the previous open-space page; `undefined` restarts from the oldest anchor. */
    let scanCursor;
    /** Reports a wait when its reason changes, and re-states it on a slow heartbeat. */
    function noteWait(input) {
        const now = options.nowMs();
        const previous = lastWaitLog.get(input.sessionId);
        if (previous?.reason === input.reason && now - previous.atMs < WAIT_LOG_HEARTBEAT_MS)
            return;
        if (!previous && lastWaitLog.size >= MAX_WAIT_LOG_ENTRIES) {
            const oldest = lastWaitLog.keys().next().value;
            if (oldest !== undefined)
                lastWaitLog.delete(oldest);
        }
        lastWaitLog.set(input.sessionId, { reason: input.reason, atMs: now });
        diagnose(options, {
            event: 'bunny_space_waiting',
            spaceId: input.spaceId,
            sessionId: input.sessionId,
            reason: input.reason,
            detail: input.detail,
        });
    }
    async function recordSpaceTurn(input) {
        if (!options.enabled())
            return;
        const identity = input.identity ?? options.identity.current();
        if (!identity)
            return;
        const trimmedText = input.userText.trim();
        if (trimmedText.length === 0)
            return;
        await lane.run(spaceLaneKey(identity.identityKey, input.spaceId), async () => {
            const now = options.nowMs();
            const active = resolveActiveEpoch(options, identity, input.spaceId);
            const { epochSessionId, state } = await resolveWritableEpoch({
                options,
                identity,
                spaceId: input.spaceId,
                active,
                occurredAtMs: input.occurredAtMs,
                nowMs: now,
            });
            const scopedTurnId = `${input.source}:${input.originSessionId}:${input.turnId}`;
            if (state.turns.some((t) => t.turn_id === scopedTurnId))
                return;
            const queries = collectScopedQueries(input, trimmedText);
            const steps = [];
            let nextState = state;
            for (const q of queries) {
                const qRes = applySessionClioEvent(nextState, {
                    kind: 'query',
                    query_id: q.scopedQueryId,
                    text: q.text,
                    occurred_at_ms: q.occurredAtMs,
                    trigger: input.trigger ?? EvalQueryTrigger.Manual,
                });
                nextState = qRes.state;
                steps.push(...qRes.steps);
            }
            const tRes = applySessionClioEvent(nextState, {
                kind: 'turn',
                turn_id: scopedTurnId,
                query_ids: queries.map((q) => q.scopedQueryId),
                occurred_at_ms: input.occurredAtMs,
            });
            nextState = tRes.state;
            steps.push(...tRes.steps);
            const termRes = applySessionClioEvent(nextState, buildTerminalEvent(scopedTurnId, input));
            nextState = termRes.state;
            steps.push(...termRes.steps);
            if (steps.length > 0) {
                options.store.commit({
                    identity,
                    sessionId: epochSessionId,
                    trajectoryId: epochSessionId,
                    captureOrigin: options.captureOrigin,
                    state: nextState,
                    steps,
                    nowMs: now,
                });
            }
        });
    }
    return {
        recordTaskSessionTurn: async (input) => {
            try {
                await recordSpaceTurn({ ...input, source: 'task_session' });
            }
            catch (error) {
                report(options, input.spaceId, error);
            }
        },
        recordMainTurn: async (input) => {
            if (!options.enabled() || !isBunnyHumanSource(input.turn.source))
                return undefined;
            try {
                const result = attributeBunnyMainTurn({
                    turn: input.turn,
                    lookup: input.lookup,
                    history: input.history,
                    askUserTurnSpaces: input.askUserTurnSpaces,
                });
                await backfillPreCreateTurns(recordSpaceTurn, input, result.createdSpaceIds);
                await writeMainTurnToSpaces(recordSpaceTurn, input, result.spaceIds);
                return result;
            }
            catch (error) {
                report(options, input.originSessionId, error);
                return undefined;
            }
        },
        tick: async () => {
            if (!options.enabled())
                return;
            try {
                const windowMs = quietWindowMs(options);
                const now = options.nowMs();
                // Every open space is evaluated, not only those past `deadline_ms`: the quiet window
                // is configurable and on a test build is minutes, so the shared 72h boundary would
                // hide spaces that already qualify. Each space is judged on its own state.
                const candidates = options.store.listDue(now, BUNNY_DUE_SCAN_LIMIT, {
                    filter: 'space-scoped',
                    ignoreDeadline: true,
                    ...(scanCursor ? { after: scanCursor } : {}),
                });
                // A full page may hide more open spaces behind it, so the next tick continues after its
                // last row; a short page means the sweep reached the end and starts over. Every open
                // space is therefore judged within a few ticks, however many of them keep waiting.
                const lastCandidate = candidates[candidates.length - 1];
                scanCursor =
                    lastCandidate && candidates.length >= BUNNY_DUE_SCAN_LIMIT
                        ? { deadlineMs: lastCandidate.deadlineMs, sessionId: lastCandidate.sessionId }
                        : undefined;
                for (const candidate of candidates) {
                    if (!isBunnySpaceSessionId(candidate.sessionId))
                        continue;
                    const parsed = parseBunnySpaceSessionId(candidate.sessionId);
                    if (!parsed)
                        continue;
                    await lane.run(spaceLaneKey(candidate.identityKey, parsed.spaceId), async () => {
                        const row = options.store.read(candidate.identityKey, candidate.sessionId);
                        if (!row || row.eligibility !== 'enrolled' || !row.state)
                            return;
                        if (isSessionClioSealed(row.state))
                            return;
                        const anchorMs = computeStateAnchorMs(row.state);
                        if (anchorMs === null)
                            return;
                        const activity = await options.spaceActivity.getSpaceActivity(parsed.spaceId);
                        const currentNow = options.nowMs();
                        const lastActivityMs = Math.max(anchorMs, activity.lastTaskActiveAtMs ?? 0);
                        const quietMs = currentNow - lastActivityMs;
                        if (activity.hasPendingTasks) {
                            noteWait({
                                spaceId: parsed.spaceId,
                                sessionId: candidate.sessionId,
                                reason: 'pending-tasks',
                                detail: {
                                    quietMs,
                                    windowMs,
                                    queries: row.state.queries.length,
                                    turns: row.state.turns.length,
                                },
                            });
                            return;
                        }
                        if (quietMs < windowMs) {
                            noteWait({
                                spaceId: parsed.spaceId,
                                sessionId: candidate.sessionId,
                                reason: 'quiet-window-not-elapsed',
                                detail: {
                                    quietMs,
                                    windowMs,
                                    remainingMs: windowMs - quietMs,
                                    queries: row.state.queries.length,
                                    turns: row.state.turns.length,
                                },
                            });
                            return;
                        }
                        sealEpochState({
                            options,
                            identity: {
                                identityKey: candidate.identityKey,
                                userId: row.state.scope.user_id,
                                bizId: candidate.bizId,
                            },
                            sessionId: candidate.sessionId,
                            state: row.state,
                            nowMs: currentNow,
                        });
                        lastWaitLog.delete(candidate.sessionId);
                        diagnose(options, {
                            event: 'bunny_space_sealed',
                            spaceId: parsed.spaceId,
                            sessionId: candidate.sessionId,
                            detail: {
                                quietMs,
                                windowMs,
                                queries: row.state.queries.length,
                                turns: row.state.turns.length,
                            },
                        });
                    });
                }
            }
            catch (error) {
                report(options, 'bunny-tick', error);
            }
        },
    };
}
function quietWindowMs(options) {
    const resolved = options.quietWindowMs?.() ?? SESSION_CLIO_INACTIVITY_MS;
    return Number.isFinite(resolved) && resolved > 0 ? resolved : SESSION_CLIO_INACTIVITY_MS;
}
function diagnose(options, input) {
    try {
        options.diagnose?.(input);
    }
    catch {
        // Diagnostics must never throw.
    }
}
function buildTerminalEvent(scopedTurnId, input) {
    const hasVisibleResponse = Boolean(input.finalResponse && input.finalResponse.trim().length > 0);
    const effectiveStatus = input.status === EvalTurnStatus.Completed && !hasVisibleResponse
        ? EvalTurnStatus.Unfinished
        : input.status;
    return {
        kind: 'terminal',
        turn_id: scopedTurnId,
        turn_status: effectiveStatus,
        occurred_at_ms: input.occurredAtMs,
        ...(hasVisibleResponse && input.finalResponse ? { final_response: input.finalResponse } : {}),
        ...(input.finalMessageIds && input.finalMessageIds.length > 0
            ? { final_message_ids: [...input.finalMessageIds] }
            : {}),
    };
}
function computeStateAnchorMs(state) {
    if (state.first_query_at_ms === null)
        return null;
    return state.last_manual_query_at_ms === null
        ? state.first_query_at_ms
        : Math.max(state.first_query_at_ms, state.last_manual_query_at_ms);
}
/** Every Query this turn consumed, scoped to its origin so two sources never collide. */
function collectScopedQueries(input, primaryText) {
    const result = [
        {
            scopedQueryId: `${input.source}:${input.originSessionId}:${input.queryId}`,
            text: primaryText,
            occurredAtMs: input.occurredAtMs,
        },
    ];
    for (const extra of input.additionalQueries ?? []) {
        const text = extra.userText.trim();
        if (!text)
            continue;
        const scopedQueryId = `${input.source}:${input.originSessionId}:${extra.queryId}`;
        if (result.some((q) => q.scopedQueryId === scopedQueryId))
            continue;
        result.push({ scopedQueryId, text, occurredAtMs: extra.occurredAtMs });
    }
    return result;
}
async function resolveWritableEpoch(input) {
    const { options, identity, spaceId, active, occurredAtMs, nowMs } = input;
    const anchorMs = computeStateAnchorMs(active.state);
    if (anchorMs === null)
        return { epochSessionId: active.sessionId, state: active.state };
    const windowMs = quietWindowMs(options);
    // Cheap gate first: a turn that lands inside the quiet window can never roll the epoch, so
    // the space activity lookup stays off the common path.
    if (occurredAtMs - anchorMs >= windowMs) {
        const activity = await options.spaceActivity.getSpaceActivity(spaceId);
        const lastActivityMs = Math.max(anchorMs, activity.lastTaskActiveAtMs ?? 0);
        if (!activity.hasPendingTasks && occurredAtMs - lastActivityMs >= windowMs) {
            // The space already sat out its window without the tick noticing — usually because the
            // app was closed. Close it out now and continue in the next epoch.
            sealEpochState({
                options,
                identity,
                sessionId: active.sessionId,
                state: active.state,
                nowMs,
            });
            const nextEpoch = active.epoch + 1;
            const nextSessionId = formatBunnySpaceSessionId(spaceId, nextEpoch);
            return {
                epochSessionId: nextSessionId,
                state: createBunnyEpochState(identity, nextSessionId, options.captureOrigin),
            };
        }
    }
    return keepEpochOpen({ active, occurredAtMs });
}
/**
 * Keeps the active epoch writable for a turn that arrives before the space is due to seal.
 *
 * The shared reducer freezes a state at its own 72h boundary, so an epoch that is still open
 * past that boundary gets its anchor nudged forward; the turn that follows re-anchors the
 * epoch at its own submission time, which is the value the seal is computed from.
 */
function keepEpochOpen(input) {
    const { active, occurredAtMs } = input;
    const deadlineMs = sessionClioDeadlineMs(active.state);
    if (deadlineMs === null || occurredAtMs <= deadlineMs) {
        return { epochSessionId: active.sessionId, state: active.state };
    }
    return {
        epochSessionId: active.sessionId,
        state: {
            ...active.state,
            last_manual_query_at_ms: Math.max(active.state.last_manual_query_at_ms ?? 0, occurredAtMs - 1),
        },
    };
}
async function backfillPreCreateTurns(recordSpaceTurn, input, createdSpaceIds) {
    if (createdSpaceIds.length === 0 || !input.priorTurns?.length)
        return;
    const backfillTurnIds = findPreCreateWindowTurns({
        priorTurns: input.priorTurns,
        createTurnTimestampMs: input.turn.timestampMs,
    });
    if (backfillTurnIds.length === 0)
        return;
    const priorById = new Map(input.priorTurns.map((t) => [t.turnId, t]));
    const items = backfillTurnIds
        .map((id) => priorById.get(id))
        .filter((item) => item !== undefined);
    for (const spaceId of createdSpaceIds) {
        for (const prior of items) {
            await recordSpaceTurn({
                spaceId,
                originSessionId: input.originSessionId,
                source: 'main',
                turnId: prior.turnId,
                queryId: prior.queryId,
                userText: prior.userText,
                ...(prior.finalResponse ? { finalResponse: prior.finalResponse } : {}),
                ...(prior.finalMessageIds ? { finalMessageIds: prior.finalMessageIds } : {}),
                occurredAtMs: prior.timestampMs,
                status: prior.status,
                ...(input.identity ? { identity: input.identity } : {}),
            });
        }
    }
}
async function writeMainTurnToSpaces(recordSpaceTurn, input, spaceIds) {
    for (const spaceId of spaceIds) {
        await recordSpaceTurn({
            spaceId,
            originSessionId: input.originSessionId,
            source: 'main',
            turnId: input.turn.turnId,
            queryId: input.turn.messageId,
            userText: input.turn.userText,
            ...(input.finalResponse ? { finalResponse: input.finalResponse } : {}),
            ...(input.additionalQueries ? { additionalQueries: input.additionalQueries } : {}),
            ...(input.finalMessageIds ? { finalMessageIds: input.finalMessageIds } : {}),
            occurredAtMs: input.turn.timestampMs,
            status: input.status,
            ...(input.identity ? { identity: input.identity } : {}),
        });
    }
}
/**
 * Seals an epoch with the exact server hard formula:
 * `sealed_at_ms = max(first_query_at, last_manual_query_at) + 72h + 1`,
 * keeping `input_version = 1`.
 *
 * The server recomputes that boundary from the stored records and rejects any other value as
 * a manifest conflict, so a shorter quiet window only changes *when* the seal is emitted —
 * never the timestamp it carries. On a test build the seal is therefore dated at the 72h
 * boundary while it is sent minutes after the space went quiet; the server accepts it, freezes
 * the epoch and schedules it for tagging. A space that becomes active again continues in the
 * next epoch (`_e2`), so nothing is lost by closing out early.
 */
function sealEpochState(input) {
    const { options, identity, sessionId, state, nowMs } = input;
    const anchorMs = computeStateAnchorMs(state);
    if (anchorMs === null || isSessionClioSealed(state))
        return;
    const sealedAtMs = anchorMs + SESSION_CLIO_INACTIVITY_MS + 1;
    const confirmedAtMs = Math.max(sealedAtMs, nowMs);
    const seal = {
        sealed_at_ms: sealedAtMs,
        confirmed_at_ms: confirmedAtMs,
        query_count: state.queries.length,
        turn_count: state.turns.length,
    };
    const step = {
        seq: state.next_seq,
        step_type: EvalStepType.SessionSeal,
        client_produced_ts: sealedAtMs,
        clio_payload: {
            session_seal: {
                sealed_at_ms: seal.sealed_at_ms,
                confirmed_at_ms: seal.confirmed_at_ms,
                query_count: seal.query_count,
                turn_count: seal.turn_count,
                input_version: SESSION_CLIO_INPUT_VERSION,
            },
        },
    };
    const nextState = {
        ...state,
        next_seq: state.next_seq + 1,
        seal,
    };
    options.store.commit({
        identity,
        sessionId,
        trajectoryId: sessionId,
        captureOrigin: options.captureOrigin,
        state: nextState,
        steps: [step],
        nowMs,
    });
}
function resolveActiveEpoch(options, identity, spaceId) {
    for (let epoch = 1; epoch <= MAX_EPOCH_PROBE; epoch += 1) {
        const sessionId = formatBunnySpaceSessionId(spaceId, epoch);
        const existing = options.store.read(identity.identityKey, sessionId);
        if (!existing) {
            return {
                epoch,
                sessionId,
                state: createBunnyEpochState(identity, sessionId, options.captureOrigin),
            };
        }
        if (existing.eligibility === 'enrolled' &&
            existing.state &&
            !isSessionClioSealed(existing.state)) {
            return { epoch, sessionId, state: existing.state };
        }
    }
    throw new Error(`Exceeded max Bunny Clio epoch count for space ${spaceId}`);
}
function createBunnyEpochState(identity, sessionId, captureOrigin) {
    return createSessionClioState({
        user_id: identity.userId,
        biz_id: identity.bizId,
        capture_origin: captureOrigin,
        trajectory_id: sessionId,
    });
}
function spaceLaneKey(identityKey, spaceId) {
    return `${identityKey}\u0000bunny_space:${spaceId}`;
}
function report(options, sessionId, error) {
    try {
        const detail = error instanceof Error ? error.message : String(error);
        options.reportFailure?.(sessionId, `bunny_session_clio_failed:${detail}`);
    }
    catch {
        // Diagnostics must never throw.
    }
}
//# sourceMappingURL=coordinator.js.map