import { withMiniAppLaunchpadRequestParseErrorPolicy } from './routing/miniapp-launchpad-request-policy.js';
import { Hono } from 'hono';
import { createControllers } from './controllers/create.js';
import { requestContextMiddleware } from './middleware/request-context.mw.js';
import { accessLogMiddleware } from './middleware/access-log.mw.js';
import { cancelDiscardedBody, errorBoundaryMiddleware } from './middleware/error-boundary.mw.js';
import { mountBindings } from './routing/adapter.js';
import { filterBindings, migratedMethodsForHost, } from './routing/allowlist.js';
import { makeBindings } from './routing/bindings.gen.js';
import { withMcpRequestParseErrorPolicy } from './routing/mcp-request-policy.js';
import { withModelProviderResponsePolicy } from './routing/model-provider-response-policy.js';
import { withPluginExtensionRequestParseErrorPolicy } from './routing/plugin-extension-request-policy.js';
import { withPreferenceRequestParseErrorPolicy } from './routing/preference-request-policy.js';
import { mountProviderAuthRoutes } from './routing/provider-auth.js';
import { abortAllComputerUse, snapshotComputerUseState, } from '../service/computer-use/index.js';
import { mountWorkspaceHtmlPreviewRoutes } from './routing/workspace-html-preview.js';
import { mountBrowserTurnContextRoutes } from './routing/browser-turn-context.js';
import { mountQuotaAutoResumeWakeRoute, } from './routing/quota-auto-resume-wake.js';
import { mountStorageSmartCleanupRoutes } from './routing/storage-smart-cleanup.js';
import { mountChannelCompatRoutes } from './routing/channel-compat.js';
import { mountSidebarSectionsRoutes } from './routing/sidebar-sections.js';
import { mountCompactionModelRoutes, } from './routing/compaction-model.js';
import { mountBunnyMemoryDebugRoutes } from './routing/bunny-memory-debug.js';
import { mountBunnyDebugRoutes } from './routing/bunny-debug.js';
import { mountBunnyVariantRoutes } from './routing/bunny-variant.js';
import { mountBunnyShadowRoutes } from './routing/bunny-shadow.js';
import { mountBunnyFirstStepRoutes } from './routing/bunny-first-step.js';
import { canvasFailureDetails } from '@mavis/shared/canvas-agent';
import { isRemoteControlRequest } from '../infra/transport/remote-control-request.js';
export { createV2AgentRuntimeManagementPort } from './controllers/agent-runtime-port.js';
export { createLocalRuntimeHost } from './host/initialize.js';
export { cleanupFailedV1Startup, createV1RuntimeCompatibility, withAgentStorageScope, } from './host/composition.js';
const CRON_UNAVAILABLE_ERROR = {
    code: 'CRON_UNAVAILABLE',
    message: 'Cron is not available on this runtime host',
};
class CronUnavailableError extends Error {
    code = CRON_UNAVAILABLE_ERROR.code;
    constructor() {
        super(CRON_UNAVAILABLE_ERROR.message);
        this.name = 'CronUnavailableError';
    }
}
const CRON_UNAVAILABLE_SERVICE = new Proxy({}, {
    get() {
        return () => {
            throw new CronUnavailableError();
        };
    },
});
/** 创建完整的 v2 HTTP 前门，并只消费已经 ready 的业务 service。 */
export function createLocalRuntimeV2FrontDoor(deps) {
    const modelProvider = deps.services?.modelSystem && deps.services.modelProviderApplication
        ? {
            application: deps.services.modelProviderApplication,
            providers: deps.services.modelSystem.providers,
            listProviderPresets: deps.services.modelSystem.listProviderPresets,
        }
        : undefined;
    const controllers = createControllers({
        ...(deps.services ?? {}),
        ...(modelProvider ? { modelProvider } : {}),
        cron: deps.services?.cron ?? CRON_UNAVAILABLE_SERVICE,
    });
    const ownerCapabilities = deps.ownerCapabilities ?? inferOwnerCapabilities(deps.services);
    const handleRequest = buildApp(createFrontDoorAppDeps(deps, controllers, ownerCapabilities));
    return { handleRequest };
}
function createFrontDoorAppDeps(deps, controllers, ownerCapabilities) {
    return {
        bindings: filterBindings(withPluginExtensionRequestParseErrorPolicy(withPreferenceRequestParseErrorPolicy(withModelProviderResponsePolicy(withMcpRequestParseErrorPolicy(withMiniAppLaunchpadRequestParseErrorPolicy(makeBindings(controllers)))))), migratedMethodsForHost(ownerCapabilities)),
        logger: deps.logger,
        metrics: deps.metrics,
        forceLegacy: () => false,
        legacyHandleRequest: deps.legacyHandleRequest,
        rejectLegacyCronWrites: ownerCapabilities.cron === true,
        workspaceHtmlPreview: deps.services?.workspace?.htmlPreview,
        browserUse: deps.services?.browserUse,
        bunnyMemory: deps.services?.bunnyMemory,
        bunnyDebug: deps.services?.bunnyDebug,
        bunnyVariant: deps.services?.bunnyVariant,
        bunnyShadow: deps.services?.bunnyShadow,
        bunnyFirstStep: deps.services?.bunnyFirstStep,
        bunnyShadowGate: deps.services?.bunnyShadowGate,
        storageSmartCleanup: deps.services?.storageSmartCleanup,
        ...optionalFrontDoorAppDeps(deps),
    };
}
/** The optional surfaces a composed front door carries only when its owner has them. */
function optionalFrontDoorAppDeps(deps) {
    return {
        ...optionalServiceAppDeps(deps.services),
        ...(deps.onLegacyFallback ? { onLegacyFallback: deps.onLegacyFallback } : {}),
        ...(deps.computerUseClient ? { computerUseClient: deps.computerUseClient } : {}),
        ...(deps.computerUsePreferences ? { computerUsePreferences: deps.computerUsePreferences } : {}),
    };
}
/** The optional surfaces that come from the assembled service set. */
function optionalServiceAppDeps(services) {
    return {
        ...(services?.modelSystem?.oauth ? { codexOAuth: services.modelSystem.oauth } : {}),
        ...(services?.agentFavorites ? { agentFavorites: services.agentFavorites } : {}),
        ...(services?.sidebarTools ? { sidebarTools: services.sidebarTools } : {}),
        ...(services?.compactionModel ? { compactionModel: services.compactionModel } : {}),
        ...(services?.uiRequestBroker ? { uiRequests: services.uiRequestBroker } : {}),
        ...(services?.quotaAutoResume ? { quotaAutoResume: services.quotaAutoResume } : {}),
        ...(services?.channelSystem ? { channelLegacyHttp: services.channelSystem.legacyHttp } : {}),
    };
}
/** Projects the assembled service surface into explicit HTTP owner capabilities. */
export function ownerCapabilitiesForServices(services) {
    return {
        agent: Boolean(services?.agent),
        canvas: Boolean(services?.canvas),
        globalEvents: Boolean(services?.globalEvents),
        cron: Boolean(services?.cron),
        // Plugin Marketplace, local MCP registry, and standalone Skill management
        // are claimed by every composed owner, exactly as before the Agent cutover.
        // Keyed on the owner itself rather than on `services.plugin`: v1 has no
        // plugin-system, so an unbound plugin service must still fail closed in v2
        // instead of falling through to v1.
        plugin: Boolean(services),
        session: Boolean(services?.applications || services?.conversation || services?.cronDelivery),
        workspaceGit: Boolean(services?.workspace?.git),
        workspaceFile: Boolean(services?.workspace?.file),
        workspaceLocalActions: Boolean(services?.workspace?.localActions),
        interaction: Boolean(services?.application?.questionnaires && services.application.permissions),
        workspaceIndexing: Boolean(services?.workspace?.indexing),
        modelProvider: Boolean(services?.modelSystem && services.modelProviderApplication),
        modelAccess: Boolean(services?.modelAccessApplication),
        sessionApplications: Boolean(services?.applications),
        // Mount the Inspector only where it was actually composed; other hosts keep
        // falling through to the v1 fail-closed stubs.
        llmContextInspector: Boolean(services?.llmContextInspector),
        systemPromptOverride: Boolean(services?.systemPromptOverride),
        preference: Boolean(services?.composerSendBehavior),
        agentShell: Boolean(services?.agentShell),
        mergeRequest: Boolean(services?.mergeRequest),
        sandbox: Boolean(services?.sandbox),
        globalInstructions: Boolean(services?.globalInstructions),
        // Channel routes mount only where the channel owner is really assembled
        // (Electron). The same services key also drives the legacy REST compat
        // mount, so both entry views switch together (proposal §7.1).
        channel: Boolean(services?.channelSystem),
        // Memory V2 管理面只在 memory.v2 分支装配出 application 时接管；
        // 其余宿主回落 v1 的 memory-v2-disabled 降级实现。
        memoryV2: Boolean(services?.memoryV2),
        goal: Boolean(services?.goal),
        share: Boolean(services?.share),
        bunny: [
            services?.bunny,
            services?.assignments,
            services?.workingState,
            services?.bunnyTrace,
            services?.bunnyTaskTelemetry,
            services?.bunnyMessageReactions,
            services?.bunnyReadStates,
        ].some(Boolean),
        assignmentExecutor: Boolean(services?.assignmentExecutor),
        sessionActivity: Boolean(services?.sessionActivity),
        genUi: Boolean(services?.genUi),
    };
}
function inferOwnerCapabilities(services) {
    return ownerCapabilitiesForServices(services);
}
/**
 * Marker on the quiet-onError placeholder. Lives in statusText, NOT a header:
 * Hono's `set res` merges the OLD response's headers into any replacement
 * (context.js res setter), so a header marker would leak into errorBoundary's
 * structured JSON response; statusText is never merged, so it is only visible
 * when NOTHING replaced the placeholder (the blind-spot escape path).
 */
const ON_ERROR_PLACEHOLDER_STATUS_TEXT = 'v2-onerror-placeholder';
function buildApp(deps) {
    const app = new Hono();
    const handleLegacyRequest = (request) => {
        deps.onLegacyFallback?.({ method: request.method, url: request.url });
        return deps.legacyHandleRequest(request);
    };
    app.onError(createQuietOnError());
    const nowMs = () => Date.now();
    app.use(requestContextMiddleware({
        logger: deps.logger,
        nowMs,
        newRequestId: () => crypto.randomUUID(),
    }));
    app.use(accessLogMiddleware({ nowMs, metrics: deps.metrics }));
    app.use(errorBoundaryMiddleware());
    if (deps.codexOAuth)
        mountProviderAuthRoutes(app, deps.codexOAuth);
    mountWorkspaceHtmlPreviewRoutes(app, deps.workspaceHtmlPreview);
    mountBrowserTurnContextRoutes(app, deps.browserUse);
    mountBunnyMemoryDebugRoutes(app, deps.bunnyMemory);
    mountBunnyDebugRoutes(app, deps.bunnyDebug);
    mountBunnyVariantRoutes(app, deps.bunnyVariant);
    mountBunnyFirstStepRoutes(app, deps.bunnyFirstStep, deps.bunnyShadowGate);
    mountBunnyShadowRoutes(app, deps.bunnyShadow, deps.bunnyShadowGate);
    if (deps.computerUseClient) {
        mountComputerUseRoutes(app, deps.computerUseClient);
    }
    mountQuotaAutoResumeWakeRoute(app, deps.quotaAutoResume);
    mountStorageSmartCleanupRoutes(app, deps.storageSmartCleanup);
    app.get('/mavis/api/preferences/starred-agents', async (c) => {
        if (!deps.agentFavorites) {
            return c.json({
                code: 503,
                key: 'AGENT_FAVORITES_UNAVAILABLE',
                message: 'Agent favorites are unavailable',
            }, 503);
        }
        return c.json({ agents: await deps.agentFavorites.get() });
    });
    app.put('/mavis/api/preferences/starred-agents', async (c) => {
        if (!deps.agentFavorites) {
            return c.json({
                code: 503,
                key: 'AGENT_FAVORITES_UNAVAILABLE',
                message: 'Agent favorites are unavailable',
            }, 503);
        }
        const body = await readJsonObject(c.req.raw);
        const agents = Array.isArray(body.agents)
            ? body.agents.filter((value) => typeof value === 'string')
            : [];
        return c.json({ agents: await deps.agentFavorites.put(agents) });
    });
    mountSidebarSectionsRoutes(app, {
        ...(deps.sidebarTools ? { sections: deps.sidebarTools.sections } : {}),
    });
    mountCompactionModelRoutes(app, {
        ...(deps.compactionModel ? { compactionModel: deps.compactionModel } : {}),
    });
    // The UI's reply to one `ui.request`. Hand-written like the starred-agents
    // routes above: it is a renderer callback, not a DesktopService method, so
    // it stays out of the IDL. Only the first reply settles the request.
    app.post('/mavis/api/ui-requests/:requestId/reply', async (c) => {
        if (!deps.uiRequests) {
            return c.json({
                code: 503,
                key: 'UI_REQUESTS_UNAVAILABLE',
                message: 'UI requests are unavailable on this runtime host',
            }, 503);
        }
        // Only this machine's own window may answer: the request asks the local UI
        // to do something, and its result goes straight back into an Agent tool
        // result. A Remote Control caller that learned a requestId must not be able
        // to settle it first and decide what the tool reports.
        if (isRemoteControlRequest(c.req.raw.headers)) {
            return c.json({
                code: 403,
                key: 'UI_REQUEST_REPLY_FORBIDDEN',
                message: 'A ui.request can only be answered by the local desktop window',
            }, 403);
        }
        const requestId = c.req.param('requestId');
        const body = await readJsonObject(c.req.raw);
        const acceptance = deps.uiRequests.reply(requestId, toUiRequestReply(body));
        if (acceptance === 'unknown') {
            return c.json({ accepted: false, reason: 'unknown' }, 404);
        }
        return c.json({ accepted: acceptance === 'accepted', reason: acceptance });
    });
    app.all('/mavis/api/preferences/*', (c) => {
        const method = c.req.method.toUpperCase();
        return c.json({
            code: method === 'GET' ? 404 : 501,
            key: method === 'GET' ? 'PREFERENCE_NOT_FOUND' : 'PREFERENCE_RETIRED',
            message: `Preference route is not available: ${new URL(c.req.url).pathname}`,
        }, method === 'GET' ? 404 : 501);
    });
    // Channel legacy REST takeover (MR3): mounted before the generated
    // bindings and the fallthrough so matched channel URLs never reach v1.
    mountChannelCompatRoutes(app, deps.channelLegacyHttp);
    mountBindings(app, deps.bindings);
    // Fallthrough bridge (D5): unmigrated paths get the ORIGINAL Request.
    // v2 ctx + v1 ctx double-construction on fallthrough is accepted by design
    // (D5 unified observability); the body is not consumed by v2 middlewares.
    app.notFound((c) => {
        if (deps.rejectLegacyCronWrites && isRetiredLegacyCronWrite(c.req.raw)) {
            return c.json({
                code: 501,
                key: 'CRON_LEGACY_UNSUPPORTED',
                message: 'Legacy Cron writes are retired; use Cron v2',
            }, 501);
        }
        return handleLegacyRequest(c.req.raw);
    });
    return async function handleRequest(request) {
        if (deps.forceLegacy())
            return handleLegacyRequest(request);
        const res = await app.fetch(request);
        if (res.statusText === ON_ERROR_PLACEHOLDER_STATUS_TEXT) {
            // Blind spot backstop: an error escaped errorBoundary (thrown by an
            // OUTER middleware — requestContext/accessLog — post-next), so nothing
            // replaced the quiet-onError placeholder. Log here (the only observer
            // left; errorBoundary never saw the error so this is not a double log)
            // and return a structured 500 instead of an empty body.
            deps.logger.error({ path: new URL(request.url).pathname }, 'unhandled error escaped the error boundary');
            return new Response(JSON.stringify({ code: 500, key: 'INTERNAL_ERROR', message: 'internal error' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
        }
        return res;
    };
}
function mountComputerUseRoutes(app, client) {
    app.get('/mavis/api/computer-use/state', async (c) => {
        return c.json({
            ok: true,
            ...snapshotComputerUseState(),
        });
    });
    // Read-only host permission status for remote (SSH) Desktop clients. The
    // user grants permissions on the host itself; this route never prompts.
    app.get('/mavis/api/computer-use/status', async (c) => {
        if (!client.getStatus)
            return c.json({ ok: true, supported: false });
        try {
            const status = await client.getStatus();
            return c.json({
                ok: true,
                supported: status.supported,
                ready: status.ready,
                granted: status.granted,
                accessibility: status.accessibility,
                screenRecording: status.screenRecording,
                ...(status.code ? { code: status.code } : {}),
                ...(status.message ? { message: status.message } : {}),
            });
        }
        catch (error) {
            return c.json({
                ok: false,
                error: 'computer_use_status_unavailable',
                message: error instanceof Error ? error.message : String(error),
            }, 503);
        }
    });
    app.put('/mavis/api/computer-use/enabled', (c) => c.json({ ok: false, error: 'computer_use_managed_by_plugin' }, 410));
    app.post('/mavis/api/computer-use/abort', (c) => {
        const aborted = abortAllComputerUse();
        client.release?.();
        return c.json({ ok: true, aborted });
    });
}
/**
 * The UI's reply body. A failure keeps the code the UI reported so the tool
 * can tell `SESSION_NOT_ACTIVE` from a generic execution failure; an
 * unrecognized code is normalized by the broker.
 */
function toUiRequestReply(body) {
    if (body.ok === true) {
        const data = body.data;
        return {
            ok: true,
            ...(data && typeof data === 'object' ? { data: data } : {}),
        };
    }
    return {
        ok: false,
        code: typeof body.code === 'string' ? body.code : 'UI_REQUEST_FAILED',
        ...(body.canvasError ? { canvasError: canvasFailureDetails(body.canvasError) } : {}),
        ...(typeof body.message === 'string' ? { message: body.message } : {}),
    };
}
async function readJsonObject(request) {
    try {
        const value = await request.json();
        return value && typeof value === 'object' && !Array.isArray(value)
            ? value
            : {};
    }
    catch {
        return {};
    }
}
function isRetiredLegacyCronWrite(request) {
    const method = request.method.toUpperCase();
    const path = new URL(request.url).pathname;
    if (method === 'POST' && path === '/mavis/api/cron/self-reminder')
        return true;
    const parts = path.split('/').filter(Boolean);
    if (!isLegacyCronTaskPath(parts))
        return false;
    const tail = parts.slice(5);
    if (tail.length === 1)
        return method === 'POST' || method === 'PATCH' || method === 'DELETE';
    return method === 'POST' && tail.length === 2 && tail[1] === 'trigger';
}
function isLegacyCronTaskPath(parts) {
    return (parts.length >= 6 &&
        parts[0] === 'mavis' &&
        parts[1] === 'api' &&
        parts[2] === 'agent' &&
        parts[4] === 'cron');
}
/**
 * Quiet replacement for Hono's default onError (Task 6 handoff):
 *
 * 1. No console.error — errorBoundary owns error logging/mapping (it runs
 *    after compose assigns our placeholder and reads c.error). For errors
 *    thrown OUTSIDE errorBoundary (requestContext/accessLog post-next), the
 *    placeholder survives untouched; buildApp's handleRequest detects it via
 *    ON_ERROR_PLACEHOLDER_STATUS_TEXT, logs the escape and swaps in a
 *    structured 500 — so no error path is ever fully silent.
 * 2. Cancels the current c.res body if present — when an inner middleware
 *    throws post-next, compose calls onError while c.res still holds the
 *    original (possibly streaming SSE) response; cancelling here is the only
 *    place the orphaned stream's finally can be triggered (compose's res
 *    setter would silently drop it otherwise).
 * 3. Returns a marked bare placeholder; errorBoundary overwrites it with the
 *    structured JSON body (dropping the statusText marker — a header marker
 *    would leak through Hono's res-setter header merge, statusText does not).
 */
function createQuietOnError() {
    return (_err, c) => {
        cancelDiscardedBody(c.res.body);
        return new Response(null, { status: 500, statusText: ON_ERROR_PLACEHOLDER_STATUS_TEXT });
    };
}
//# sourceMappingURL=app.js.map