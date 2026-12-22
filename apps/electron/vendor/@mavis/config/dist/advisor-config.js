import { ADVISOR_CALL_TIMEOUT_MS, ADVISOR_MAX_DURATION_MS, ADVISOR_REVIEW_DEFAULT_EVERY_STEPS, ADVISOR_REVIEW_DEFAULT_INTERVAL_MS, ADVISOR_REVIEW_DEFAULT_SCHEDULE, ADVISOR_REVIEW_MAX_EVERY_STEPS, isAdvisorCallTimeoutMs, isAdvisorReviewEverySteps, isAdvisorReviewIntervalMs, isAdvisorReviewSchedule, } from '@mavis/shared/advisor-call';
import { CUSTOM_PROVIDER_ID_PREFIX, MANAGED_MINIMAX_PROVIDER_ID, MINIMAX_API_PROVIDER_ID, listRouteModelIds, } from './model-availability.js';
import { isLegacyManagedMinimaxProvider } from './provider-auth-mode.js';
// The interval and timeout rules live in `@mavis/shared/advisor-call`, which the settings page reads too.
export { ADVISOR_CALL_TIMEOUT_MS, ADVISOR_MAX_DURATION_MS, ADVISOR_REVIEW_DEFAULT_EVERY_STEPS, ADVISOR_REVIEW_DEFAULT_INTERVAL_MS, ADVISOR_REVIEW_DEFAULT_SCHEDULE, ADVISOR_REVIEW_MAX_EVERY_STEPS, ADVISOR_SETTINGS_MAX_SECONDS, isAdvisorCallTimeoutMs, isAdvisorReviewEverySteps, isAdvisorReviewIntervalMs, isAdvisorReviewSchedule, isAdvisorSettingsSeconds, } from '@mavis/shared/advisor-call';
export function parseAdvisorConfigFields(raw) {
    return {
        defaultAdvisor: parseDefaultAdvisorConfig(raw.defaultAdvisor),
        advisor: parseAdvisorConfig(raw.advisor),
    };
}
/**
 * Lenient: each field is kept only when it is valid, so an unset switch stays unset and a bad mode,
 * schedule, interval or timeout falls back on its own without dropping the switch.
 */
function parseAdvisorConfig(raw) {
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
        return {};
    const record = raw;
    return {
        ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
        ...(isAdvisorMode(record.mode) ? { mode: record.mode } : {}),
        ...(isAdvisorReviewSchedule(record.reviewSchedule)
            ? { reviewSchedule: record.reviewSchedule }
            : {}),
        ...(isAdvisorReviewEverySteps(record.reviewEverySteps)
            ? { reviewEverySteps: record.reviewEverySteps }
            : {}),
        ...(isAdvisorReviewIntervalMs(record.reviewIntervalMs)
            ? { reviewIntervalMs: record.reviewIntervalMs }
            : {}),
        ...(isAdvisorCallTimeoutMs(record.timeoutMs) ? { timeoutMs: record.timeoutMs } : {}),
    };
}
export function isAdvisorMode(value) {
    return value === 'tool' || value === 'proactive';
}
/**
 * Accepts the Apollo object (`default_mode`, `default_review_schedule`,
 * `default_review_every_steps`, `default_review_interval_ms`, `default_timeout_ms`, or their
 * camelCase spelling). Missing or invalid fields mean "no override", like the prompt-suggestion
 * policy: a malformed remote value never throws and never blocks the runtime from starting. `warn`
 * hears of each value it drops, so a misconfigured Apollo key can be told apart from an absent one.
 */
export function parseAdvisorRemotePolicy(raw, warn = () => undefined) {
    if (raw === undefined || raw === null)
        return {};
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        warn('agent_config.advisor is not an object; ignoring it');
        return {};
    }
    const record = raw;
    const defaultMode = record.default_mode ?? record.defaultMode;
    const defaultReviewSchedule = record.default_review_schedule ?? record.defaultReviewSchedule;
    const defaultReviewEverySteps = record.default_review_every_steps ?? record.defaultReviewEverySteps;
    const defaultReviewIntervalMs = record.default_review_interval_ms ?? record.defaultReviewIntervalMs;
    const defaultTimeoutMs = record.default_timeout_ms ?? record.defaultTimeoutMs;
    if (defaultMode !== undefined && !isAdvisorMode(defaultMode)) {
        warn(`default_mode ${JSON.stringify(defaultMode)} is not "tool" or "proactive"; ignoring it`);
    }
    if (defaultReviewSchedule !== undefined && !isAdvisorReviewSchedule(defaultReviewSchedule)) {
        warn(`default_review_schedule ${JSON.stringify(defaultReviewSchedule)} is not "steps" or "time"; ignoring it`);
    }
    if (defaultReviewEverySteps !== undefined &&
        !isAdvisorReviewEverySteps(defaultReviewEverySteps)) {
        warn(`default_review_every_steps ${JSON.stringify(defaultReviewEverySteps)} is not an integer from 1 to ${ADVISOR_REVIEW_MAX_EVERY_STEPS}; ignoring it`);
    }
    if (defaultReviewIntervalMs !== undefined &&
        !isAdvisorReviewIntervalMs(defaultReviewIntervalMs)) {
        warn(`default_review_interval_ms ${JSON.stringify(defaultReviewIntervalMs)} is not an integer from 1 to ${ADVISOR_MAX_DURATION_MS}; ignoring it`);
    }
    if (defaultTimeoutMs !== undefined && !isAdvisorCallTimeoutMs(defaultTimeoutMs)) {
        warn(`default_timeout_ms ${JSON.stringify(defaultTimeoutMs)} is not an integer from 1 to ${ADVISOR_MAX_DURATION_MS}; ignoring it`);
    }
    return {
        ...(isAdvisorMode(defaultMode) ? { defaultMode } : {}),
        ...(isAdvisorReviewSchedule(defaultReviewSchedule) ? { defaultReviewSchedule } : {}),
        ...(isAdvisorReviewEverySteps(defaultReviewEverySteps) ? { defaultReviewEverySteps } : {}),
        ...(isAdvisorReviewIntervalMs(defaultReviewIntervalMs) ? { defaultReviewIntervalMs } : {}),
        ...(isAdvisorCallTimeoutMs(defaultTimeoutMs) ? { defaultTimeoutMs } : {}),
    };
}
/**
 * Per field: the user's own valid choice in config.yaml, else the remote default, else the
 * built-in one (`tool`, `steps`, every `ADVISOR_REVIEW_DEFAULT_EVERY_STEPS` steps,
 * `ADVISOR_REVIEW_DEFAULT_INTERVAL_MS`, `ADVISOR_CALL_TIMEOUT_MS`). An explicit `advisor.enabled`
 * is not a choice of mode. Reads any shape, since a runtime config or a policy may reach it unparsed.
 */
export function resolveAdvisorJoin(advisor, remote) {
    const mode = advisor?.mode;
    const schedule = advisor?.reviewSchedule;
    const every = advisor?.reviewEverySteps;
    const intervalMs = advisor?.reviewIntervalMs;
    const timeoutMs = advisor?.timeoutMs;
    const remoteMode = remote?.defaultMode;
    const remoteSchedule = remote?.defaultReviewSchedule;
    const remoteEvery = remote?.defaultReviewEverySteps;
    const remoteIntervalMs = remote?.defaultReviewIntervalMs;
    const remoteTimeoutMs = remote?.defaultTimeoutMs;
    return {
        mode: isAdvisorMode(mode) ? mode : isAdvisorMode(remoteMode) ? remoteMode : 'tool',
        reviewSchedule: isAdvisorReviewSchedule(schedule)
            ? schedule
            : isAdvisorReviewSchedule(remoteSchedule)
                ? remoteSchedule
                : ADVISOR_REVIEW_DEFAULT_SCHEDULE,
        reviewEverySteps: isAdvisorReviewEverySteps(every)
            ? every
            : isAdvisorReviewEverySteps(remoteEvery)
                ? remoteEvery
                : ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
        reviewIntervalMs: isAdvisorReviewIntervalMs(intervalMs)
            ? intervalMs
            : isAdvisorReviewIntervalMs(remoteIntervalMs)
                ? remoteIntervalMs
                : ADVISOR_REVIEW_DEFAULT_INTERVAL_MS,
        timeoutMs: isAdvisorCallTimeoutMs(timeoutMs)
            ? timeoutMs
            : isAdvisorCallTimeoutMs(remoteTimeoutMs)
                ? remoteTimeoutMs
                : ADVISOR_CALL_TIMEOUT_MS,
    };
}
/**
 * The step interval of proactive reviews, or undefined in tool mode or time-scheduled proactive
 * mode. A config read through the host boundary already carries the effective fields
 * (`withEffectiveAdvisor`); any other config resolves with the built-in default.
 */
export function resolveAdvisorReviewEverySteps(config) {
    const join = resolveAdvisorJoin(config.advisor, undefined);
    return join.mode === 'proactive' && join.reviewSchedule === 'steps'
        ? join.reviewEverySteps
        : undefined;
}
/**
 * The wall-clock interval (ms) of proactive reviews, or undefined in tool mode or step-scheduled
 * proactive mode.
 */
export function resolveAdvisorReviewIntervalMs(config) {
    const join = resolveAdvisorJoin(config.advisor, undefined);
    return join.mode === 'proactive' && join.reviewSchedule === 'time'
        ? join.reviewIntervalMs
        : undefined;
}
/** Effective per-consultation timeout in milliseconds (`ADVISOR_CALL_TIMEOUT_MS` by default). */
export function resolveAdvisorTimeoutMs(config) {
    return resolveAdvisorJoin(config.advisor, undefined).timeoutMs;
}
/**
 * The switch's value while the user has not chosen, read from the models this config offers, so
 * it follows the catalog without any stored state. On when a provider of the user's own offers an
 * enabled model (a custom provider with the user's key, a subscription signed in through model
 * access, or a hand-configured provider), or when the official MiniMax catalog marks one of its
 * models `advisorRecommended`. The official MiniMax routes (sign-in, a MiniMax API key, a
 * generated legacy alias) offer the official catalog, which counts only through that mark. That
 * includes `provider.minimax` configured by hand with an API key, which the call routing
 * (`resolveModelCallRoute`) treats as a configured provider: its models are still MiniMax's own.
 */
export function resolveAdvisorDefaultEnabled(config, preset) {
    const ownProviders = [
        ...Object.keys(config.provider ?? {}).filter((id) => id !== MANAGED_MINIMAX_PROVIDER_ID && id !== MINIMAX_API_PROVIDER_ID),
        ...Object.entries(config.custom_provider ?? {})
            .map(([key, provider]) => ({ id: `${CUSTOM_PROVIDER_ID_PREFIX}${key}`, provider }))
            .filter(({ id, provider }) => !isLegacyManagedMinimaxProvider(id, baseUrlOf(provider)))
            .map(({ id }) => id),
    ];
    if (ownProviders.some((id) => listRouteModelIds(config, id, preset).length > 0))
        return true;
    const official = config.provider?.[MANAGED_MINIMAX_PROVIDER_ID]?.models ?? {};
    return listRouteModelIds(config, MANAGED_MINIMAX_PROVIDER_ID, preset).some((modelId) => official[modelId]?.advisorRecommended === true);
}
function baseUrlOf(provider) {
    const baseURL = provider.options?.baseURL;
    return typeof baseURL === 'string' ? baseURL : undefined;
}
/** The user's choice when there is one, else the catalog default; the build gate is the caller's. */
export function resolveAdvisorEnabled(config, preset) {
    const explicit = config.advisor?.enabled;
    return typeof explicit === 'boolean' ? explicit : resolveAdvisorDefaultEnabled(config, preset);
}
/** Lenient like the other default-model fields: a malformed field is dropped on its own. */
export function parseDefaultAdvisorConfig(raw) {
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const obj = raw;
    if (typeof obj.enabled !== 'boolean')
        return undefined;
    const model = typeof obj.model === 'string' && isModelKey(obj.model) ? obj.model : undefined;
    const effort = obj.thinking !== null && typeof obj.thinking === 'object'
        ? Reflect.get(obj.thinking, 'effort')
        : undefined;
    const contextWindow = obj.contextWindow;
    return {
        enabled: obj.enabled,
        ...(model ? { model } : {}),
        ...(typeof effort === 'string' && effort.trim() ? { thinking: { effort } } : {}),
        ...(isAdvisorContextWindow(contextWindow) ? { contextWindow } : {}),
    };
}
/** `providerId/modelId`; the model id may itself contain `/`. */
export function isModelKey(value) {
    const slash = value.indexOf('/');
    return slash > 0 && slash < value.length - 1;
}
/** A positive window that fits the i32 the other default-model windows are held to. */
export function isAdvisorContextWindow(value) {
    return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
}
//# sourceMappingURL=advisor-config.js.map