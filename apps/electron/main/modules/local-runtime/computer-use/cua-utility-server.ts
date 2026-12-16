import { randomUUID } from "node:crypto";
import { createComputerUseClient, ComputerUseError } from "@mavis/computer-use";
import { prepareDesktopShadowHost, prepareDesktopComputerUseComponent } from "./packaged-component";
import { extractPreviewResultFrame, createPreviewTargetPublisher } from "./cua-preview-target";
import { createCuaDisplayReader } from "./cua-displays";
import { createCuaOverlayTargetTracker } from "./cua-overlay-target";
import { createCuaStructuredLogger } from "./cua-logging";
import { shadowDesktopEnabled, isShadowDesktopSize, SHADOW_CONNECT_TIMEOUT_MS, SHADOW_ADMISSION_TIMEOUT_MS, shadowDesktopTitle, CUA_LANGUAGE_ENV } from "./shadow-desktop-policy";
// Existing callers and mapping tests use this entry; execution is shared with TUI.
export { mapRequestToCuaTool, validateClickAction } from "@mavis/computer-use/mapping";

/** Desktop presentation/MessagePort adapter. Native ownership belongs to the shared client. */
export async function startCuaUtilityServer(input) {
    const logger = input.logger ?? createCuaStructuredLogger(undefined, { generation: input.generation });
    let preview;
    let previewOwner;
    let requestPort;
    let stopped = false;
    const overlayTargets = createCuaOverlayTargetTracker();
    const active = new Map();
    input.parentPort.start?.();
    const shadowDesktop = shadowDesktopEnabled();
    const shadowHost = await prepareDesktopShadowHost(input.dataDir, (record) => logger.warn('component_repaired', { component: 'shadow_host', ...record }));
    if (shadowHost.errorCode && (shadowDesktop || shadowHost.errorCode !== 'shadow_host_missing'))
        logger.warn('shadow_desktop', { outcome: 'host_unavailable', errorCode: shadowHost.errorCode });
    const client = createComputerUseClient({
        dataDir: input.dataDir,
        ...(await prepareDesktopComputerUseComponent(input.dataDir, (record) => logger.warn('component_repaired', { component: 'computer_use', ...record }))),
        ownerId: `desktop:${process.pid}:${randomUUID()}`,
        sdkRuntimeDirectory: __dirname,
        logger,
        // The verified host also restores a crashed host's registry override when the flag is off.
        ...(shadowHost.hostExecutable ? { shadowHostExecutable: shadowHost.hostExecutable } : {}),
        // On by default on Windows: drive a background desktop instead of the user's own and fall
        // back to the physical desktop when this machine cannot run one.
        ...(shadowDesktop ? { shadowDesktop: shadowDesktopOptions(input.shadowSize) } : {}),
        onShadowState: input.onShadowState,
        onShadowTelemetry: input.onShadowTelemetry,
        readDisplays: createCuaDisplayReader(input.parentPort, input.generation),
        onActivityChange: input.onActivityChange,
        onOperation: (request) => input.onOperation?.(request, overlayTargets.targetFor(request.requestId)),
        onOperationFinished: input.onOperationFinished,
        onRelease(sessionId, turnId) {
            if ((!sessionId || previewOwner?.sessionId === sessionId) &&
                (!turnId || previewOwner?.turnId === turnId)) {
                preview = undefined;
                previewOwner = undefined;
            }
            input.onRelease?.(sessionId, turnId);
        },
        async onResult({ request, payload, result }) {
            if (stopped)
                return;
            overlayTargets.noteResult(request, payload, result);
            if (process.platform === 'darwin' && input.onPreviewFrame) {
                const frame = extractPreviewResultFrame(request, payload, result);
                if (frame)
                    input.onPreviewFrame(frame);
            }
        },
        async onMapped({ runtime, request, payload, signal }) {
            if (stopped || signal.aborted)
                return;
            overlayTargets.noteMapped(request, payload);
            if (!input.onPreviewTarget)
                return;
            if (process.platform === 'win32') {
                // The shadow desktop is captured by its host, never by this Desktop app or the driver.
                if (client.shadow?.active)
                    input.onPreviewTarget({
                        sessionId: request.sessionId,
                        turnId: request.turnId,
                        kind: 'shadow',
                    });
                return;
            }
            if (process.platform !== 'darwin')
                return;
            if (!preview ||
                previewOwner?.generation !== runtime.generation ||
                previewOwner.sessionId !== request.sessionId ||
                previewOwner.turnId !== request.turnId) {
                const publish = createPreviewTargetPublisher(runtime, (target) => {
                    // Metadata from a released/replaced runtime must not resurrect an old preview.
                    if (!stopped && preview === publish)
                        input.onPreviewTarget?.(target);
                });
                preview = publish;
                previewOwner = {
                    sessionId: request.sessionId,
                    turnId: request.turnId,
                    generation: runtime.generation,
                };
            }
            await preview(request, payload);
        },
    });
    const releaseLease = (sessionId, turnId) => {
        for (const item of active.values()) {
            if ((!sessionId || item.request.sessionId === sessionId) &&
                (!turnId || item.request.turnId === turnId))
                item.controller.abort();
        }
        client.release(sessionId, turnId);
    };
    const shutdown = () => {
        if (stopped)
            return;
        stopped = true;
        releaseLease();
        void client.close().then(() => input.exit?.(0), () => {
            logger.error('utility_exit', { outcome: 'drain_unconfirmed' });
            input.exit?.(1);
        });
    };
    input.parentPort.on('close', shutdown);
    const handle = (port, data) => {
        if (stopped || port !== requestPort || !data || typeof data !== 'object')
            return;
        const message = data;
        if (message.type === 'cua-release' && message.generation === input.generation) {
            releaseLease(message.sessionId, message.turnId);
            return;
        }
        if (message.type === 'cua-cancel' &&
            message.generation === input.generation &&
            typeof message.requestId === 'string') {
            active.get(message.requestId)?.controller.abort();
            return;
        }
        if (message.version !== 1 ||
            typeof message.requestId !== 'string' ||
            typeof message.kind !== 'string' ||
            typeof message.sessionId !== 'string')
            return;
        const request = message;
        const respond = (body) => {
            try {
                port.postMessage({
                    version: 1,
                    requestId: request.requestId,
                    generation: request.generation,
                    ...body,
                });
            }
            catch {
                /* The closed caller cannot receive a late result; never replay. */
            }
        };
        if (request.generation !== input.generation || active.has(request.requestId)) {
            respond({
                ok: false,
                error: {
                    code: 'computer_generation_mismatch',
                    message: 'Stale or duplicate computer request.',
                    completion: 'not_started',
                },
            });
            return;
        }
        const controller = new AbortController();
        active.set(request.requestId, { request, controller });
        void client
            .call(request, controller.signal)
            .then((result) => respond({ ok: true, result }), (error) => {
            const code = error instanceof ComputerUseError ? error.code : 'computer_driver_error';
            if (code === 'computer_permission_required' ||
                code === 'computer_capture_verification_required')
                input.parentPort.postMessage({
                    type: 'cua-permission-required',
                    generation: input.generation,
                });
            respond({
                ok: false,
                error: {
                    code,
                    message: error instanceof Error ? error.message : 'Computer Use failed.',
                    completion: error instanceof ComputerUseError ? error.completion : 'unknown',
                },
            });
        })
            .finally(() => {
            active.delete(request.requestId);
            overlayTargets.forget(request.requestId);
        });
    };
    const answerShadowRequest = async (message) => {
        const requestId = message.requestId;
        if (typeof requestId !== 'string' || message.generation !== input.generation)
            return;
        const reply = (body) => {
            try {
                input.parentPort.postMessage({
                    type: 'cua-shadow-response',
                    generation: input.generation,
                    requestId,
                    ...body,
                });
            }
            catch {
                /* Main closed the control port. */
            }
        };
        const shadow = client.shadow;
        try {
            if (stopped || !shadow)
                return reply({ result: null });
            if (message.action === 'fallback-reason')
                return reply({ result: shadow.fallbackReason ?? null });
            if (message.action === 'rearm')
                return reply({ result: shadow.rearm() });
            // Everything else answers only the session that controls the desktop when it runs.
            const sessionId = message.sessionId;
            if (typeof sessionId !== 'string' || !sessionId)
                return reply({ error: 'bad_request' });
            if (message.action === 'frame') {
                const maxEdge = message.maxEdge;
                if (typeof maxEdge !== 'number' || !Number.isSafeInteger(maxEdge))
                    return reply({ error: 'bad_request' });
                return reply({ result: await shadow.frame(sessionId, maxEdge) });
            }
            if (message.action === 'takeover')
                return reply({ result: await shadow.takeover(sessionId) });
            if (message.action === 'release')
                return reply({ result: await shadow.release(sessionId) });
            if (message.action === 'hold')
                return reply({ result: shadow.hold(sessionId) });
            reply({ error: 'bad_request' });
        }
        catch (error) {
            reply({
                error: error instanceof ComputerUseError ? error.code : 'computer_shadow_request_failed',
            });
        }
    };
    input.parentPort.on('message', ({ data, ports }) => {
        if (!data || typeof data !== 'object')
            return;
        const message = data;
        if (message.type === 'cua-shadow-request') {
            void answerShadowRequest(data);
            return;
        }
        if (message.type === 'cua-shutdown') {
            shutdown();
            return;
        }
        if (message.type === 'cua-release') {
            releaseLease(message.sessionId, message.turnId);
            return;
        }
        if (stopped || message.type !== 'cua-runtime-connect' || !ports?.[0])
            return;
        const old = requestPort;
        requestPort = undefined;
        if (old) {
            releaseLease();
            old.close?.();
        }
        const port = ports[0];
        requestPort = port;
        port.on('message', (event) => handle(port, event.data));
        port.on('close', () => {
            if (requestPort === port) {
                requestPort = undefined;
                releaseLease();
            }
        });
        port.start?.();
        input.parentPort.postMessage({ type: 'cua-runtime-ready', generation: input.generation });
    });
    try {
        await client.ensureReady();
        input.parentPort.postMessage({ type: 'cua-ready', version: 1, generation: input.generation });
        input.onReady?.();
    }
    catch (error) {
        logger.error('utility_exit', {
            outcome: 'startup_failed',
            errorCode: error instanceof ComputerUseError ? error.code : 'computer_driver_error',
        });
        await client.close().catch(() => undefined);
        input.exit?.(1);
    }
    return { releaseLease };
}
/** Development only: `MINIMAX_CU_SHADOW_IDLE_MS` shortens the idle logoff, never below 10 s. */
function shadowDesktopOptions(size) {
    const raw = process.env.MINIMAX_CU_SHADOW_IDLE_MS;
    const value = raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
    return {
        ...(isShadowDesktopSize(size) ? { width: size.width, height: size.height } : {}),
        connectTimeoutMs: SHADOW_CONNECT_TIMEOUT_MS,
        admissionTimeoutMs: SHADOW_ADMISSION_TIMEOUT_MS,
        // Fixed for this utility's lifetime; a language change applies from the next CUA start.
        title: shadowDesktopTitle(process.env[CUA_LANGUAGE_ENV]),
        ...(value && value >= 10000 ? { idleTimeoutMs: value } : {}),
    };
}
