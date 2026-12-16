import { BunnyShadowError, isBunnyShadowEnabled, validateAnswerRequest, validateCreateRequest, validateSaveRequest, validateSayRequest, } from '../../service/bunny-shadow/index.js';
import { readBunnyRouteBody } from './bunny-body.js';
const PREFIX = '/mavis/api/developer/bunny-shadow';
const RUN = `${PREFIX}/experiments/:id/runs/:versionId/:n`;
/**
 * Developer Tools 影子 Bunny (CONTRACT.md §9). Only dev, test and internal builds answer (never
 * an inside build, see infra/config/bunny-shadow-gate.ts); staging, production and inside builds return 404.
 */
export function mountBunnyShadowRoutes(app, service, gate = () => isBunnyShadowEnabled()) {
    const handle = (action) => async (context) => {
        if (!gate())
            return context.json({ error: 'Not found' }, 404);
        if (!service)
            return context.json({ error: 'Bunny shadow unavailable' }, 503);
        try {
            return context.json((await action(service, context)));
        }
        catch (error) {
            if (error instanceof BunnyShadowError)
                return context.json({ error: error.message }, error.status);
            throw error;
        }
    };
    const run = (context) => [
        context.req.param('id') ?? '',
        context.req.param('versionId') ?? '',
        context.req.param('n') ?? '',
    ];
    app.get(`${PREFIX}/sessions`, handle((owner) => owner.listSessions()));
    app.get(`${PREFIX}/sessions/:id/fork-points`, handle((owner, context) => owner.forkPoints(context.req.param('id') ?? '', {
        snapshotsOnly: context.req.query('snapshots') === 'only',
    })));
    app.get(`${PREFIX}/sessions/:id/fork-points/:msgId/prompt`, handle((owner, context) => owner.promptAtFork(context.req.param('id') ?? '', context.req.param('msgId') ?? '')));
    app.get(`${PREFIX}/cases`, handle((owner) => owner.listCases()));
    app.get(`${PREFIX}/cases/:id/prompt`, handle((owner, context) => owner.casePrompt(context.req.param('id') ?? '')));
    app.get(`${PREFIX}/prompt-sources/repos`, handle((owner) => owner.promptRepos()));
    app.get(`${PREFIX}/prompt-sources/refs`, handle((owner, context) => owner.promptRefs(context.req.query('repo') ?? '', context.req.query('query') ?? '')));
    app.get(`${PREFIX}/prompt-sources/prompt`, handle((owner, context) => owner.gitPrompt(context.req.query('repo') ?? '', context.req.query('ref') ?? '')));
    app.get(`${PREFIX}/prompt-versions`, handle((owner) => owner.savedPrompts()));
    app.post(`${PREFIX}/prompt-versions`, handle(async (owner, context) => owner.savePrompt(validateSaveRequest(await readBunnyRouteBody(context)))));
    app.get(`${PREFIX}/experiments`, handle((owner) => owner.listExperiments()));
    app.post(`${PREFIX}/experiments`, handle(async (owner, context) => owner.createExperiment(validateCreateRequest(await readBunnyRouteBody(context)))));
    app.get(`${PREFIX}/experiments/:id`, handle((owner, context) => owner.getExperiment(context.req.param('id') ?? '')));
    app.get(`${PREFIX}/experiments/:id/actual`, handle((owner, context) => owner.actualCollect(context.req.param('id') ?? '')));
    app.get(`${PREFIX}/experiments/:id/actual/file`, handle((owner, context) => owner.actualFile(context.req.param('id') ?? '', context.req.query('path') ?? '')));
    app.get(`${RUN}/events`, handle((owner, context) => owner.runEvents(...run(context))));
    app.get(`${RUN}/collect`, handle((owner, context) => owner.runCollect(...run(context))));
    app.get(`${RUN}/live`, handle((owner, context) => owner.runLive(...run(context))));
    app.get(`${RUN}/file`, handle((owner, context) => owner.runFile(...run(context), context.req.query('path') ?? '')));
    // The user goes on in a run that waits for them; the host token never leaves this runtime.
    app.post(`${RUN}/say`, handle(async (owner, context) => owner.sayRun(...run(context), validateSayRequest(await readBunnyRouteBody(context)).text)));
    app.post(`${RUN}/answer`, handle(async (owner, context) => owner.answerRun(...run(context), validateAnswerRequest(await readBunnyRouteBody(context)))));
    app.post(`${RUN}/finish`, handle((owner, context) => owner.finishRun(...run(context))));
    app.post(`${RUN}/stop`, handle((owner, context) => owner.stopRun(...run(context))));
    // The whole experiment, or one version of it (?version=<id>): every run, queued ones included.
    app.post(`${PREFIX}/experiments/:id/stop`, handle((owner, context) => owner.stopExperiment(context.req.param('id') ?? '', context.req.query('version') || undefined)));
}
//# sourceMappingURL=bunny-shadow.js.map