/**
 * GitLab auto-merge: turning it on and off, and what the merge request's activity
 * says about it. GitLab 17.1 keeps no "paused" state: a push that lands while
 * auto-merge is on makes MergeRequests::RefreshService#abort_auto_merges turn it
 * off and write the system note "aborted the automatic merge because source
 * branch was updated". Until someone turns it on again, that note is the newest
 * one about auto-merge.
 */
import { asBoolean, asRecord, asString, callApi, mutationPayload, nodesOf, relabelFailure, runGraphql, } from '../adapter.js';
import { CodeHostRequestError } from '../cli-runner.js';
import { gitLabMergeRequestPath, readGitLabMergeRequest } from '../gitlab-actions.js';
/**
 * The activity a detail read takes to find the newest auto-merge note: pushes,
 * approvals and reviewer changes are what piles up after one. Bodies only: each
 * more field costs the detail block 2 points of query complexity.
 */
export const GITLAB_ACTIVITY_FIELDS = 'activity: notes(filter: ONLY_ACTIVITY, last: 20) { nodes { body } }';
/** Strategies MCode turns on, in order of preference, as MergeStrategyEnum names them. */
const STRATEGIES = ['MERGE_WHEN_CHECKS_PASS', 'MERGE_WHEN_PIPELINE_SUCCEEDS'];
/** mergeRequestAccept's own words (app/graphql/mutations/merge_requests/accept.rb). */
const SHA_MISMATCH = /not at the anticipated SHA/iu;
const ALREADY_SCHEDULED = /already scheduled to be merged/iu;
/** What AutoMergeService answers for a strategy that is not available; nothing changed. */
const MERGE_FAILED = /^The merge failed$/u;
const AUTO_MERGE_NOTE = /^(?:enabled an automatic merge|canceled the automatic merge|aborted the automatic merge)/iu;
const PAUSED_NOTE = /^aborted the automatic merge because source branch was updated/iu;
const CANCEL_REFUSALS = [{ statuses: [401, 403], kind: 'forbidden' }];
/**
 * Turns auto-merge on for the confirmed head. The merge request's own squash
 * setting goes along: mergeRequestAccept defaults `squash` to false and saves it.
 * One already on counts as done: GitLab turns it off on every push, so it is on
 * for this head.
 *
 * GitLab lists no strategy until it has checked mergeability after a push, which
 * on 17.1 waits for someone to try a merge; mergeRequestAccept checks it itself.
 * So with none listed the strategies are tried in order of preference, and
 * "The merge failed" (the strategy is not available, nothing changed) moves on.
 */
export async function enableGitLabAutoMerge(ref, input, context) {
    const node = await readGitLabMergeRequest(ref, 'diffHeadSha autoMergeEnabled availableAutoMergeStrategies squashOnMerge', context);
    if (asString(node['diffHeadSha']) !== input.expectedHeadSha)
        throw new CodeHostRequestError('head_changed', 'New commits arrived after the merge was confirmed');
    if (node['autoMergeEnabled'] === true)
        return;
    const squash = asBoolean(node['squashOnMerge']) ?? false;
    const listed = listedStrategies(node['availableAutoMergeStrategies']);
    for (const strategy of listed.length > 0 ? listed : STRATEGIES) {
        const document = acceptDocument(ref, input, { strategy, squash });
        if ((await accept(ref, document, context)) === 'done')
            return;
    }
    throw new CodeHostRequestError('not_mergeable', 'GitLab offers no automatic merge for this merge request now');
}
/** One try; a strategy GitLab cannot use now answers "unavailable" and changes nothing. */
async function accept(ref, document, context) {
    const outcome = await runGraphql(context.call, ref.host, document, context.nowMs());
    try {
        mutationPayload(outcome, 'mergeRequestAccept');
        return 'done';
    }
    catch (error) {
        if (!(error instanceof CodeHostRequestError))
            throw error;
        if (SHA_MISMATCH.test(error.message))
            throw new CodeHostRequestError('head_changed', error.message);
        // Another session turned it on meanwhile, as asked.
        if (ALREADY_SCHEDULED.test(error.message))
            return 'done';
        if (MERGE_FAILED.test(error.message))
            return 'unavailable';
        throw error.kind === 'invalid'
            ? new CodeHostRequestError('not_mergeable', error.message)
            : error;
    }
}
function acceptDocument(ref, input, settings) {
    const remove = input.deleteSourceBranch;
    return {
        query: 'mutation($project: ID!, $iid: String!, $sha: String!, $strategy: MergeStrategyEnum!, ' +
            `$squash: Boolean!${remove === undefined ? '' : ', $remove: Boolean!'}) { ` +
            'mergeRequestAccept(input: {projectPath: $project, iid: $iid, sha: $sha, strategy: $strategy, ' +
            `squash: $squash${remove === undefined ? '' : ', shouldRemoveSourceBranch: $remove'}}) { errors } }`,
        variables: {
            project: ref.projectPath,
            iid: String(ref.number),
            sha: input.expectedHeadSha,
            ...settings,
            ...(remove === undefined ? {} : { remove }),
        },
    };
}
/** The strategies MCode turns on among those GitLab lists, in order of preference. */
function listedStrategies(available) {
    const offered = new Set(Array.isArray(available) ? available.map((name) => String(name).toLowerCase()) : []);
    return STRATEGIES.filter((name) => offered.has(name.toLowerCase()));
}
/**
 * Whether GitLab offers a strategy MCode turns on. Merge trains stay on the web,
 * where their queue shows.
 */
export function gitLabOffersAutoMerge(available) {
    return listedStrategies(available).length > 0;
}
/**
 * Turns auto-merge off. GitLab answers 201 with an error body of status 406 when
 * it was not on; the state the user asked for holds either way.
 */
export async function cancelGitLabAutoMerge(ref, call) {
    try {
        const response = await callApi(call, {
            host: ref.host,
            method: 'POST',
            path: `${gitLabMergeRequestPath(ref)}/cancel_merge_when_pipeline_succeeds`,
        });
        const body = asRecord(safeJson(response.body));
        if (body?.['status'] === 'error' && body['http_status'] !== 406)
            throw new CodeHostRequestError('invalid', asString(body['message']) ?? 'GitLab kept auto-merge on');
    }
    catch (error) {
        throw relabelFailure(error, CANCEL_REFUSALS);
    }
}
function safeJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
/** Whether a push paused auto-merge, from the newest auto-merge note a detail read took. */
export function gitLabAutoMergeHistory(activity) {
    const latest = nodesOf(activity)
        .filter((note) => AUTO_MERGE_NOTE.test(asString(note['body']) ?? ''))
        .at(-1);
    return { pausedForNewCommits: PAUSED_NOTE.test(asString(latest?.['body']) ?? '') };
}
//# sourceMappingURL=gitlab-auto-merge.js.map