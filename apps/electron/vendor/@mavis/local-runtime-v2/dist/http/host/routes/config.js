import { getConfig, resolveBetaFeature, resolveEffectivePtc } from '@mavis/config';
import { json, readFirstString, readJsonBody, sanitizeConfig, sanitizeProviderConfig, splitModelId, } from '../../../infra/transport/host-http.js';
import { ACCOUNT_ON_HOLD_PERMISSION_MODE_CODE, ACCOUNT_ON_HOLD_PERMISSION_MODE_MESSAGE, buildPermissionModeOptionsResponse, emitPermissionModeChangeMetric, isLocalPermissionModeString, normalizePermissionModeConfigBody, readLocalPermissionMode, } from '../../../service/permission/index.js';
import { listLocalRuntimeModels } from '../host-support.js';
import { isPeekEnabled } from '../../../service/turn-system/index.js';
/**
 * Entry point — handles every URL under `/config/**` plus the
 * `/external/llm-provider-discovery` GET. Returns `undefined` when the
 * (method, parts) tuple isn't a config-route, so the host's outer
 * dispatcher can keep walking the prefix table.
 */
export async function routeLocalConfigApi(deps, request, method, parts) {
    if (parts[0] === 'config')
        return routeConfigMethods(deps, request, method, parts);
    if (parts.join('/') === 'external/llm-provider-discovery' && method === 'GET') {
        return json({ providers: sanitizeProviderConfig(deps.configGetter().provider ?? {}) });
    }
    return undefined;
}
async function routeConfigMethods(deps, request, method, parts) {
    if (parts.length === 1) {
        if (method === 'GET')
            return handleLocalConfigGet(deps);
        if (method === 'PUT')
            return handleLocalConfigPut(deps, request);
    }
    if (method === 'GET' && parts[1] === 'api-key-status') {
        return json(buildLocalApiKeyStatus({ configGetter: deps.configGetter }));
    }
    if (method === 'GET' && parts[1] === 'permission-mode-options') {
        return json({ options: buildPermissionModeOptionsResponse() });
    }
    if (method === 'POST')
        return routeConfigPost(deps, request, parts[1]);
    return undefined;
}
async function routeConfigPost(deps, request, part) {
    if (part === 'ptc-remote-apply')
        return handlePtcRemoteApply(deps, request);
    if (part === 'api-key') {
        return routeLocalApiKeySave({
            body: await readJsonBody(request),
            configGetter: deps.configGetter,
            configUpdater: deps.configUpdater,
        });
    }
    return undefined;
}
/**
 * GET /config — returns the sanitized runtime config + beta overlay + the
 * resolved model list. The beta overlay mirrors `packages/daemon/src/api/config.ts`:
 * the runtime's resolved beta values win over the inline config so UI
 * surfaces gated on `=== true` don't receive an empty object. Thread Goal
 * also honors the live runtime config's explicit opt-out.
 */
function handleLocalConfigGet(deps) {
    return json(localConfigBody(deps, deps.configGetter()));
}
/** The body GET and PUT share. `beta.ptc` is the effective value, the one new Sessions take. */
function localConfigBody(deps, config) {
    const { explicitPtc, ptcSurfaceDefault, ...publicConfig } = config;
    void explicitPtc;
    void ptcSurfaceDefault;
    const ptc = resolveEffectivePtc(config);
    return {
        ...sanitizeConfig(publicConfig),
        beta: { ...resolvedLocalConfigBeta(config), ptc: ptc.mode === 'ptc' },
        ptcSource: ptc.source,
        ptcUserCohort: deps.ptcDefault?.cohort() ?? 'unknown',
        ptcRemoteApplied: deps.ptcDefault?.applied() ?? false,
        models: listLocalRuntimeModels(deps.configGetter()),
    };
}
/**
 * POST /config/ptc-remote-apply — the renderer's single Apollo answer for this device. The runtime
 * writes `beta.ptc` when the account is inside the rollout and then marks the device, so every
 * later read is local. Never fails the caller: an apply that could not land leaves the device
 * undecided and the next launch looks again.
 */
async function handlePtcRemoteApply(deps, request) {
    try {
        const body = await readJsonBody(request);
        const apply = await deps.ptcDefault?.applyRemoteDefault({
            configured: body.configured === true,
            ...(typeof body.value === 'boolean' ? { value: body.value } : {}),
            ...(typeof body.hit === 'boolean' ? { hit: body.hit } : {}),
            ...(typeof body.version === 'string' ? { version: body.version } : {}),
            readExplicitPtc: () => deps.configGetter().explicitPtc,
            writeBetaPtc: async (value) => {
                await deps.configUpdater({ field: 'beta.ptc', set: value });
            },
        });
        return json({ apply: apply ?? 'none' });
    }
    catch {
        // The remote default must never break the login path that calls it.
        return json({ apply: 'failed' });
    }
}
/**
 * PUT /config — applies the request body via configUpdater, then (when the
 * body may have switched the runtime to `acceptEdits`) runs the optional
 * permissionSeedRunner so the rule store catches up synchronously.
 *
 * Best-effort: seed-runner errors are swallowed because the next
 * `checkPermission` will surface any persistent store failure that
 * actually matters.
 */
async function handleLocalConfigPut(deps, request) {
    try {
        const body = normalizePermissionModeConfigBody(await readJsonBody(request));
        // 带权限模式的写入整段排队，和 writer 路径按到达顺序生效；
        // 不带 permissionMode 的配置写入不排队，不会被一次等封控复查的写入挡住。
        const apply = () => applyLocalConfigPut(deps, body);
        if (readRequestedPermissionMode(body) !== undefined && deps.serializePermissionModeUpdate) {
            return await deps.serializePermissionModeUpdate(apply);
        }
        return await apply();
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return json({ success: false, error: message }, { status: 400 });
    }
}
/**
 * 封控检查 → 读旧值 → configUpdater → permissionSeedRunner → 指标和事件。
 * 带 permissionMode 时这整段在权限模式队列里执行，避免并发的另一次切换插到中间，
 * 让「先发的请求覆盖后发的」不再发生。响应和直接执行时完全一样。
 */
async function applyLocalConfigPut(deps, body) {
    // 封控期切到智能授权直接报错，配置不变；切到其他模式照常，也不触发复查。
    if (readRequestedPermissionMode(body) === 'auto' && (await deps.accountOnHold?.()) === true) {
        return json({
            success: false,
            error: ACCOUNT_ON_HOLD_PERMISSION_MODE_MESSAGE,
            code: ACCOUNT_ON_HOLD_PERMISSION_MODE_CODE,
        }, { status: 400 });
    }
    const previousConfig = deps.configGetter();
    const previousPermissionMode = previousConfig.permissionMode;
    const { config } = await deps.configUpdater(body);
    if (deps.permissionSeedRunner) {
        try {
            await deps.permissionSeedRunner(body);
        }
        catch {
            // Best-effort.
        }
    }
    const requestedPermissionMode = readRequestedPermissionMode(body);
    if (requestedPermissionMode &&
        requestedPermissionMode !== previousPermissionMode &&
        config.permissionMode === requestedPermissionMode) {
        emitPermissionModeChangeMetric(deps.metricsClient, readLocalPermissionMode(previousPermissionMode), readLocalPermissionMode(requestedPermissionMode));
        deps.publishGlobalEvent?.({
            type: 'config.permission_mode.changed',
            payload: { permissionMode: requestedPermissionMode },
        });
    }
    return json({ success: true, ...localConfigBody(deps, config) });
}
function readRequestedPermissionMode(body) {
    const candidate = body.field === 'permissionMode' && Object.prototype.hasOwnProperty.call(body, 'set')
        ? body.set
        : body.permissionMode;
    return isLocalPermissionModeString(candidate) ? candidate : undefined;
}
function resolvedLocalConfigBeta(config) {
    const parsedBeta = getConfig().beta ?? {};
    return {
        ...parsedBeta,
        ...(config.beta ?? {}),
        threadGoal: resolveBetaFeature('threadGoal', config.beta?.threadGoal, {
            internalBuild: process.env.__MAVIS_BUILD_INTERNAL === 'true',
        }),
        // peek is prodReady:false: force-off in prod regardless of any inline
        // `beta.peek: true` opt-in, while still honouring an explicit dev/test
        // opt-out (`beta.peek: false`).
        peek: isPeekEnabled(() => config),
    };
}
function buildLocalApiKeyStatus(input) {
    const key = readApiKeyForProvider(input.configGetter, resolveApiKeyProviderId(input));
    return {
        valid: Boolean(key),
        currentKeyMasked: key ? maskApiKey(key) : '',
        isInternalBuild: false,
    };
}
async function routeLocalApiKeySave(input) {
    const apiKey = readFirstString(input.body, ['apiKey', 'api_key']);
    if (!apiKey)
        return json({ success: false, error: 'apiKey is required' }, { status: 400 });
    const providerId = resolveApiKeyProviderId({
        configGetter: input.configGetter,
        preferredProviderId: readFirstString(input.body, ['providerId', 'provider_id']),
    });
    if (!providerId) {
        return json({ success: false, error: 'No provider is configured for saving apiKey.' }, { status: 400 });
    }
    try {
        await input.configUpdater({
            field: 'provider',
            put: {
                [providerId]: {
                    options: { apiKey },
                },
            },
        });
        return json({
            success: true,
            message: 'API key saved.',
            providerId,
            currentKeyMasked: maskApiKey(apiKey),
        });
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return json({ success: false, error: message }, { status: 400 });
    }
}
function resolveApiKeyProviderId(input) {
    const provider = input.configGetter().provider ?? {};
    if (input.preferredProviderId && provider[input.preferredProviderId]) {
        return input.preferredProviderId;
    }
    const [defaultProviderId] = splitModelId(input.configGetter().defaultModel ?? '');
    if (defaultProviderId && provider[defaultProviderId])
        return defaultProviderId;
    return Object.keys(provider)[0];
}
function readApiKeyForProvider(configGetter, providerId) {
    if (!providerId)
        return undefined;
    const apiKey = configGetter().provider?.[providerId]?.options?.apiKey;
    return typeof apiKey === 'string' && apiKey.length > 0 ? apiKey : undefined;
}
function maskApiKey(apiKey) {
    if (apiKey.length <= 8)
        return `${apiKey.slice(0, 2)}****`;
    return `${apiKey.slice(0, 4)}****${apiKey.slice(-4)}`;
}
//# sourceMappingURL=config.js.map