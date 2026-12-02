import { BunnyVariantError, isBunnyVariantEnabled, validateRunRequest, } from '../../service/bunny-variant/index.js';
import { readBunnyRouteBody } from './bunny-body.js';
const PREFIX = '/mavis/api/developer/bunny-variant';
/**
 * Developer Tools "多版本对比". Only dev and test builds answer, and never an inside build; any
 * other build returns 404 so neither the panel nor a direct call reaches a model through here.
 */
export function mountBunnyVariantRoutes(app, service) {
    const handle = (action) => async (context) => {
        if (!isBunnyVariantEnabled())
            return context.json({ error: 'Not found' }, 404);
        if (!service)
            return context.json({ error: 'Bunny variant run unavailable' }, 503);
        try {
            return context.json((await action(service, context)));
        }
        catch (error) {
            if (error instanceof BunnyVariantError)
                return context.json({
                    error: error.message,
                    ...(error.requestStatus ? { requestStatus: error.requestStatus } : {}),
                }, error.status);
            throw error;
        }
    };
    const query = (context, name) => {
        const value = context.req.query(name)?.trim();
        if (!value)
            throw new BunnyVariantError(`${name} is required`, 400);
        return value;
    };
    app.get(`${PREFIX}/calls`, handle((owner, context) => owner.listCalls(query(context, 'sessionId'))));
    app.get(`${PREFIX}/segments`, handle((owner, context) => owner.segments(query(context, 'sessionId'), query(context, 'callId'))));
    app.get(`${PREFIX}/capture`, handle(async (owner) => owner.capture()));
    app.get(`${PREFIX}/prompt-file`, handle((owner) => owner.promptFile()));
    app.post(`${PREFIX}/run`, handle(async (owner, context) => owner.run(validateRunRequest(await readBunnyRouteBody(context)))));
}
//# sourceMappingURL=bunny-variant.js.map