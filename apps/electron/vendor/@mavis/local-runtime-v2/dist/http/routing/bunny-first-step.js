import { isBunnyShadowEnabled } from '../../service/bunny-shadow/index.js';
import { BunnyFirstStepError, validateFirstStepRequest, } from '../../service/bunny-first-step/index.js';
import { readBunnyRouteBody } from './bunny-body.js';
const ROUTE = '/mavis/api/developer/bunny-shadow/sessions/:id/fork-points/:msgId/first-step';
/**
 * 影子 Bunny「先看第一步」. Same gate as the shadow routes (infra/config/bunny-shadow-gate.ts): only dev, test and
 * internal builds answer; staging, production and inside builds return 404.
 */
export function mountBunnyFirstStepRoutes(app, service, gate = () => isBunnyShadowEnabled()) {
    app.post(ROUTE, async (context) => {
        if (!gate())
            return context.json({ error: 'Not found' }, 404);
        if (!service)
            return context.json({ error: 'First step unavailable', code: 'unavailable' }, 503);
        try {
            const request = validateFirstStepRequest(context.req.param('id') ?? '', context.req.param('msgId') ?? '', await readBunnyRouteBody(context));
            return context.json(await service.firstStep(request));
        }
        catch (error) {
            if (error instanceof BunnyFirstStepError)
                return context.json({ error: error.message, code: error.code }, error.status);
            throw error;
        }
    });
}
//# sourceMappingURL=bunny-first-step.js.map