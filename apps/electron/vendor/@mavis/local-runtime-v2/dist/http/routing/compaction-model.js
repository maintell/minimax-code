/**
 * Compaction-model preference routes.
 *
 * Hand-written like `/preferences/sidebar-sections`: the compaction model is a renderer-owned
 * preference written into config.yaml, not a DesktopService product API, so it stays out of the
 * IDL. The runtime reads the same config value on every compaction, so a change applies to the
 * next one without a restart.
 */
import { LocalModelProviderConfigValidationError } from '@mavis/config';
const PATH = '/mavis/api/preferences/compaction-model';
const UNAVAILABLE = {
    code: 503,
    key: 'COMPACTION_MODEL_UNAVAILABLE',
    message: 'Compaction model settings are unavailable',
};
/** A body the route refuses; the stored preference is left exactly as it was. */
const INVALID_BODY = {
    code: 400,
    key: 'COMPACTION_MODEL_INVALID_BODY',
    message: 'Expected a JSON object with a "model" string or null, an optional "variant" string or null, and an optional "thinking" {"effort": string} or null',
};
/** A model key the runtime refuses; the stored preference is left exactly as it was. */
const INVALID_MODEL = {
    code: 400,
    key: 'COMPACTION_MODEL_INVALID_MODEL',
    message: 'Expected "model" to name a model as "provider/model"',
};
/** The request was well formed; the runtime could not persist it. */
const WRITE_FAILED = {
    code: 500,
    key: 'COMPACTION_MODEL_WRITE_FAILED',
    message: 'Unable to save the compaction model',
};
/**
 * One request body.
 *
 * Only an explicit `null` or an empty string clears the preference, and it clears the model and
 * its level together. A body that is not JSON, is not an object, omits `model`, or gives
 * `model`, `variant` or `thinking` another type is refused: silently reading a malformed
 * request as "no model" would clear a working setting because of a client bug. A body without
 * `variant` and `thinking` (the form older clients send) leaves the level to the model.
 */
function parseCompactionModelBody(raw) {
    const body = parseJsonObject(raw);
    if (!body || !Object.hasOwn(body, 'model'))
        return { ok: false };
    const model = parseModel(body.model);
    const variant = parseVariant(body.variant);
    const thinking = parseThinking(body.thinking);
    if (!model.ok || !variant.ok || !thinking.ok)
        return { ok: false };
    if (model.value === undefined)
        return { ok: true, value: undefined };
    return {
        ok: true,
        value: {
            model: model.value,
            ...(variant.value === undefined ? {} : { variant: variant.value }),
            ...(thinking.value === undefined ? {} : { thinking: thinking.value }),
        },
    };
}
function parseJsonObject(raw) {
    try {
        const parsed = JSON.parse(raw);
        return isRecord(parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
/** `null` or a blank string clears the preference; any other non-string is refused. */
function parseModel(value) {
    if (value === null)
        return { ok: true, value: undefined };
    if (typeof value !== 'string')
        return { ok: false };
    return { ok: true, value: value.trim() || undefined };
}
/** Absent or `null`: no variant. `''` is a variant of its own (thinking off). */
function parseVariant(value) {
    if (value === undefined || value === null)
        return { ok: true, value: undefined };
    return typeof value === 'string' ? { ok: true, value } : { ok: false };
}
/** Absent or `null`: no effort. Otherwise `{ effort }` with a non-empty effort. */
function parseThinking(value) {
    if (value === undefined || value === null)
        return { ok: true, value: undefined };
    if (!isRecord(value) || typeof value.effort !== 'string' || !value.effort.trim()) {
        return { ok: false };
    }
    return { ok: true, value: { effort: value.effort.trim() } };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** The wire form of a stored choice: every field present, `null` for "not set". */
function preferenceBody(choice) {
    return {
        model: choice?.model ?? null,
        variant: choice?.variant ?? null,
        thinking: choice?.thinking ?? null,
    };
}
export function mountCompactionModelRoutes(app, deps) {
    app.get(PATH, (c) => {
        const preference = deps.compactionModel;
        if (!preference)
            return c.json(UNAVAILABLE, 503);
        return c.json(preferenceBody(preference.read()));
    });
    app.post(PATH, async (c) => {
        const preference = deps.compactionModel;
        if (!preference)
            return c.json(UNAVAILABLE, 503);
        const parsed = parseCompactionModelBody(await c.req.text());
        if (!parsed.ok)
            return c.json(INVALID_BODY, 400);
        try {
            await preference.write(parsed.value);
        }
        catch (error) {
            // A key the config layer refuses is the caller's to fix; a config lock held elsewhere or
            // an unwritable file is the runtime's problem. The stored value is unchanged either way.
            if (error instanceof LocalModelProviderConfigValidationError) {
                return c.json(INVALID_MODEL, 400);
            }
            return c.json(WRITE_FAILED, 500);
        }
        return c.json(preferenceBody(parsed.value));
    });
}
//# sourceMappingURL=compaction-model.js.map