import { logger } from '@mavis/shared/local-runtime-logging';
import { sessionClioDeadlineMs } from '@mavis/shared/session-clio';
import { createBunnySessionClioCoordinator, createBunnySessionClioTurnObserver, createBunnySpaceActivityPort, } from './bunny/index.js';
import { resolveBunnyClioQuietWindowMs } from './bunny/quiet-window.js';
import { createSessionClioEligibilityPort, createSessionClioFinalAnswerPort, createSessionClioIdentityPort, DESKTOP_CLIO_CAPTURE_ORIGIN, } from './adapters.js';
import { createSessionClioCapture } from './capture.js';
import { DrizzleSessionClioStore } from './store.js';
import { createSessionClioTransport } from './transport.js';
import { buildLocalTrajectoryId } from './telemetry/payload.js';
const DEFAULT_TICK_INTERVAL_MS = 60_000;
/**
 * Composes Session Clio from the owner's inputs over the runtime's own ports;
 * undefined when the owner supplied none. Trajectories default to the local id.
 */
export function composeOwnerSessionClio(clio, runtime) {
    if (!clio)
        return undefined;
    return composeSessionClio({
        ...runtime,
        authContext: clio.authContext,
        gateway: clio.gateway,
        trajectoryId: clio.trajectoryId ?? buildLocalTrajectoryId,
        enabled: clio.enabled,
        ...(clio.diagnose ? { diagnose: clio.diagnose } : {}),
        ...(clio.bizId ? { bizId: clio.bizId } : {}),
        ...(clio.tickIntervalMs !== undefined ? { tickIntervalMs: clio.tickIntervalMs } : {}),
    });
}
/**
 * Composes the desktop Session Clio capture.
 *
 * The inactivity boundary is checked before every event, so ticks are a liveness
 * optimisation rather than a correctness requirement: they let a Session that
 * simply stopped being used seal on time instead of waiting for a next Query
 * that may never arrive.
 * @internal Exported only for focused tests.
 */
export function composeSessionClio(options) {
    const captureOptions = buildCaptureOptions(options);
    const baseCapture = createSessionClioCapture(captureOptions);
    const capture = options.bunnyDb
        ? wrapCaptureWithBunny({
            baseCapture,
            db: options.db,
            bunnyDb: options.bunnyDb,
            store: captureOptions.store,
            identity: captureOptions.identity,
            finalAnswer: captureOptions.finalAnswer,
            enabled: options.enabled,
            nowMs: captureOptions.nowMs,
            ...(options.diagnose ? { diagnose: options.diagnose } : {}),
            ...(options.reportFailure ? { reportFailure: options.reportFailure } : {}),
        })
        : baseCapture;
    let timer;
    const detachedTicks = new WeakSet();
    return {
        capture,
        start: () => {
            detachedTicks.add(tick());
            if (options.overrides?.disableTimer || timer)
                return;
            timer = setInterval(() => {
                detachedTicks.add(tick());
            }, options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
            timer.unref?.();
        },
        close: () => {
            if (!timer)
                return;
            clearInterval(timer);
            timer = undefined;
        },
    };
    async function tick() {
        try {
            await capture.tick();
        }
        catch (error) {
            reportTickFailure(error);
        }
    }
    function reportTickFailure(error) {
        try {
            const detail = error instanceof Error ? error.message : String(error);
            options.reportFailure?.('tick', `session_clio_capture_failed:${detail}`);
        }
        catch {
            // Diagnostics cannot break the detached capture timer.
        }
    }
}
function buildCaptureOptions(options) {
    const overrides = options.overrides;
    const nowMs = overrides?.nowMs ?? options.nowMs;
    return {
        store: overrides?.store ??
            new DrizzleSessionClioStore({ db: options.db, deadlineMs: sessionClioDeadlineMs }),
        transport: overrides?.transport ?? createSessionClioTransport(options.gateway),
        identity: overrides?.identity ??
            createSessionClioIdentityPort({
                authContext: options.authContext,
                ...(options.bizId ? { bizId: options.bizId } : {}),
            }),
        eligibility: overrides?.eligibility ?? createSessionClioEligibilityPort(options.db),
        finalAnswer: overrides?.finalAnswer ?? createSessionClioFinalAnswerPort({ messages: options.messages }),
        trajectoryId: options.trajectoryId,
        captureOrigin: DESKTOP_CLIO_CAPTURE_ORIGIN,
        enabled: options.enabled,
        nowMs,
        diagnose: options.diagnose ?? logSessionClioDiagnostic,
        ...(options.reportFailure ? { reportFailure: options.reportFailure } : {}),
    };
}
/**
 * Writes a capture/upload decision to the runtime log.
 *
 * Field names deliberately avoid a top-level `session_id`/`sessionId`: those route a line
 * into that Session's own file, and a Bunny space epoch id is not a Session.
 */
function logSessionClioDiagnostic(input) {
    logger.info({
        session_clio_event: input.event,
        ...(input.sessionId ? { clio_session_id: input.sessionId } : {}),
        ...(input.spaceId ? { space_id: input.spaceId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...input.detail,
    }, 'session_clio');
}
function wrapCaptureWithBunny(input) {
    const bunnyCoordinator = createBunnySessionClioCoordinator({
        store: input.store,
        identity: input.identity,
        spaceActivity: createBunnySpaceActivityPort({ db: input.db, bunnyDb: input.bunnyDb }),
        captureOrigin: DESKTOP_CLIO_CAPTURE_ORIGIN,
        enabled: input.enabled,
        nowMs: input.nowMs,
        // Resolved per tick from the running build environment: ten minutes on a test build,
        // the shared 72h inactivity window in production.
        quietWindowMs: resolveBunnyClioQuietWindowMs,
        diagnose: input.diagnose ?? logSessionClioDiagnostic,
        ...(input.reportFailure ? { reportFailure: input.reportFailure } : {}),
    });
    const bunnyObserver = createBunnySessionClioTurnObserver({
        db: input.db,
        bunnyDb: input.bunnyDb,
        finalAnswer: input.finalAnswer,
        coordinator: bunnyCoordinator,
        ...(input.reportFailure ? { reportFailure: input.reportFailure } : {}),
    });
    const sessionIdentities = new Map();
    return {
        admitQuery: async (query) => {
            const current = input.identity.current();
            if (current && !sessionIdentities.has(query.sessionId)) {
                sessionIdentities.set(query.sessionId, current);
            }
            return input.baseCapture.admitQuery(query);
        },
        bindTurn: async (binding) => {
            const current = input.identity.current();
            if (current && !sessionIdentities.has(binding.sessionId)) {
                sessionIdentities.set(binding.sessionId, current);
            }
            return input.baseCapture.bindTurn(binding);
        },
        finalizeTurn: async (term) => {
            await input.baseCapture.finalizeTurn(term);
            const pinned = sessionIdentities.get(term.sessionId);
            const current = input.identity.current();
            if (pinned && current && pinned.identityKey !== current.identityKey) {
                input.reportFailure?.(term.sessionId, 'bunny_session_clio_identity_changed');
                return;
            }
            await bunnyObserver.onTurnSettled({
                ...term,
                ...(pinned ? { identity: pinned } : {}),
            });
        },
        tick: async () => {
            await bunnyCoordinator.tick();
            await input.baseCapture.tick();
        },
        flushOutbox: input.baseCapture.flushOutbox,
    };
}
//# sourceMappingURL=initialize.js.map