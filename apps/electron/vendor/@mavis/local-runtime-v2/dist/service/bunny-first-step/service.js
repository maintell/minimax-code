/**
 * 「先看第一步」: replays the model call that answered the user's next message after a fork point,
 * once per version, through the 多版本对比 replay with `stopAt: 'firstTool'`. A version's prompt
 * is swapped into that recorded request; everything else (history up to the fork, the message,
 * tools) is sent exactly as the real Bunny sent it. Takes seconds, not a whole shadow run.
 */
import { join } from 'node:path';
import { BunnyVariantError, bunnyPartOf, checkVersionOverrides, checkVersionPatches, responseBlocks, summarizeBlocks, systemTextOf, } from '../bunny-variant/index.js';
import { BunnyFirstStepError, } from './contracts.js';
import { answeringCall, nextUserMessage } from './locate.js';
const MAX_VERSIONS = 8;
const MSG_ID_MAX_CHARS = 200;
const PAGE_SIZE = 200;
/** Fork points are the latest 20 rounds; this many pages back is far more than enough. */
const MAX_PAGES = 50;
const KINDS = new Set(['original', 'prompt', 'workspace', 'systemFile', 'patch']);
const ID = /^[\w.:-]{1,200}$/u;
const invalid = (message) => new BunnyFirstStepError(message, 400, 'invalid');
function text(value, name) {
    if (typeof value !== 'string' || !value.trim())
        throw invalid(`${name} is required`);
    return value;
}
/** Patches, model and thinking follow the shadow experiment rules, so a version means the same in both. */
const versionFailure = (id) => (message) => invalid(`version ${id}: ${message}`);
/** What only one kind carries: an edited prompt, a file, or replacements. */
function kindFields(kind, spec, id) {
    if (kind === 'prompt')
        return { bunnyPrompt: text(spec.bunnyPrompt, `version ${id}: bunnyPrompt`) };
    if (kind === 'systemFile')
        return { path: text(spec.path, `version ${id}: path`) };
    if (kind === 'patch')
        return { patches: checkVersionPatches(spec.patches, versionFailure(id)) };
    return {};
}
function validateVersion(raw, ids) {
    const spec = (raw && typeof raw === 'object' ? raw : {});
    const id = text(spec.id, 'version id');
    if (!ID.test(id) || ids.has(id))
        throw invalid(`version id ${id} is invalid or repeated`);
    ids.add(id);
    if (typeof spec.kind !== 'string' || !KINDS.has(spec.kind))
        throw invalid(`version ${id}: unknown kind`);
    const kind = spec.kind;
    const label = typeof spec.label === 'string' && spec.label.trim() ? spec.label : id;
    return {
        id,
        label,
        kind,
        ...kindFields(kind, spec, id),
        ...checkVersionOverrides(spec, versionFailure(id)),
    };
}
/** The request as the route received it, checked field by field. */
export function validateFirstStepRequest(sessionId, forkAfterMsgId, raw) {
    if (!ID.test(sessionId))
        throw invalid('invalid session id');
    if (!forkAfterMsgId.trim() || forkAfterMsgId.length > MSG_ID_MAX_CHARS)
        throw invalid('invalid fork message id');
    if (!Array.isArray(raw.versions) || raw.versions.length === 0)
        throw invalid('versions is required');
    if (raw.versions.length > MAX_VERSIONS)
        throw invalid(`at most ${MAX_VERSIONS} versions`);
    const ids = new Set();
    const versions = raw.versions.map((item) => validateVersion(item, ids));
    return { sessionId, forkAfterMsgId, versions };
}
function toFirstStepError(error) {
    if (!(error instanceof BunnyVariantError))
        return error;
    return new BunnyFirstStepError(error.message, error.status === 404 ? 404 : 409, error.requestStatus ? 'request_missing' : 'cannot_replay');
}
export class BunnyFirstStepService {
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    async firstStep(request) {
        const startedAtMs = this.deps.nowMs();
        const { next, call } = await this.locate(request);
        const bunnyPart = request.versions.some((version) => version.kind === 'prompt')
            ? await this.recordedBunnyPart(request.sessionId, call.callId)
            : undefined;
        const agentDir = await this.deps.bunnyAgentDir();
        const problems = new Map();
        const specs = [];
        for (const version of request.versions) {
            const spec = toVariantSpec(version, bunnyPart, agentDir);
            if (spec)
                specs.push(spec);
            else
                problems.set(version.id, 'prompt_not_found');
        }
        const response = await this.replay(request.sessionId, call.callId, specs);
        for (const id of response.anchorMismatch ?? [])
            problems.set(id, 'not_applicable');
        const runs = new Map(response.results.map((result) => [result.variantId, result.runs[0]]));
        return {
            userText: next.text,
            callId: call.callId,
            recordedAtMs: call.startedAtMs,
            model: call.modelId,
            original: summarizeBlocks(responseBlocks(call.apiId, call.responseJson), 'firstTool'),
            results: request.versions.map((version) => {
                const problem = problems.get(version.id);
                const run = problem ? undefined : runs.get(version.id);
                return {
                    versionId: version.id,
                    label: version.label,
                    ...(run ? { run } : {}),
                    ...(problem ? { problem } : {}),
                };
            }),
            elapsedMs: this.deps.nowMs() - startedAtMs,
        };
    }
    /** The user's next message after the fork and the recorded call that answered it. */
    async locate(request) {
        const next = nextUserMessage(await this.recentHistory(request.sessionId, request.forkAfterMsgId), request.forkAfterMsgId);
        if (next === undefined)
            throw new BunnyFirstStepError('the fork message is not in this conversation', 404, 'fork_not_found');
        if (next === null)
            throw new BunnyFirstStepError('nobody wrote after this turn yet', 409, 'no_next_message');
        const call = answeringCall(await this.deps.calls.listCalls(request.sessionId), next);
        if (!call)
            throw new BunnyFirstStepError('the answering model call was not recorded', 409, 'no_recording');
        if (call.requestStatus !== 'available')
            throw new BunnyFirstStepError(`request body is ${call.requestStatus}`, 409, 'request_missing');
        return { next, call };
    }
    async replay(sessionId, callId, variants) {
        if (!variants.length)
            return { results: [] };
        try {
            return await this.deps.variant.run({
                sessionId,
                callId,
                n: 1,
                variants,
                stopAt: 'firstTool',
            });
        }
        catch (error) {
            throw toFirstStepError(error);
        }
    }
    /**
     * The display history from the fork message to the newest one, oldest first: pages back from
     * the newest until the fork message is in, since fork points are only the latest rounds.
     */
    async recentHistory(sessionId, forkAfterMsgId) {
        const pages = [];
        let before;
        for (let page = 0; page < MAX_PAGES; page += 1) {
            const result = await this.deps.messages.list(sessionId, {
                limit: PAGE_SIZE,
                ...(before ? { before } : {}),
            });
            pages.unshift(result.messages);
            if (result.messages.some((message) => message.msg_id === forkAfterMsgId))
                break;
            if (!result.hasMore || !result.nextCursor)
                break;
            before = result.nextCursor;
        }
        return pages.flat();
    }
    async recordedBunnyPart(sessionId, callId) {
        const payloads = await this.deps.calls.readPayloads(sessionId, callId);
        if (payloads.requestStatus !== 'available' || payloads.requestJson === undefined)
            throw new BunnyFirstStepError(`request body is ${payloads.requestStatus}`, 409, 'request_missing');
        try {
            const body = JSON.parse(payloads.requestJson);
            return body && typeof body === 'object'
                ? bunnyPartOf(systemTextOf(body))
                : undefined;
        }
        catch {
            return undefined;
        }
    }
}
/** An edited Bunny part as a replacement of the recorded one; unchanged runs the original. */
function promptSpec(base, bunnyPrompt, bunnyPart) {
    if (!bunnyPart)
        return undefined;
    if (bunnyPrompt === bunnyPart)
        return { ...base, kind: 'original' };
    return {
        ...base,
        kind: 'patch',
        patches: [{ find: bunnyPart, replace: bunnyPrompt }],
    };
}
/** One version as a 多版本对比 variant; undefined when its prompt has nothing to replace. */
function toVariantSpec(version, bunnyPart, agentDir) {
    const base = {
        id: version.id,
        label: version.label,
        ...(version.model ? { model: version.model } : {}),
        ...(version.thinking ? { thinking: version.thinking } : {}),
    };
    switch (version.kind) {
        case 'prompt':
            return promptSpec(base, version.bunnyPrompt ?? '', bunnyPart);
        case 'workspace':
            return { ...base, kind: 'systemFile', path: join(agentDir, 'system-prompt.md') };
        case 'systemFile':
            return { ...base, kind: 'systemFile', path: version.path ?? '' };
        case 'patch':
            return version.patches?.length
                ? { ...base, kind: 'patch', patches: version.patches }
                : { ...base, kind: 'original' };
        default:
            return { ...base, kind: 'original' };
    }
}
//# sourceMappingURL=service.js.map