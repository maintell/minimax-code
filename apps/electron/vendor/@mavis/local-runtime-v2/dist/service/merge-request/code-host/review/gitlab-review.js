/**
 * GitLab review writes: editing and deleting notes, comments on a line of the
 * changes, and the account's own review (draft notes) with its outcome.
 *
 * GitLab 17.1 has draft notes only in REST: POST/PUT/DELETE draft_notes and
 * draft_notes/bulk_publish. bulk_publish there takes only the project and the
 * merge request; a summary goes in as one more draft note, and the outcome
 * "approve" is a separate POST approve.
 */
import { asNumber, asRecord, asString, callApi, definedFields, jsonBody, mutationPayload, nodesOf, recordsOf, relabelFailure, runGraphql, } from '../adapter.js';
import { CodeHostRequestError } from '../cli-runner.js';
import { GITLAB_THREAD_FIELDS, gitLabDiscussion, gitLabMergeRequestPath, readGitLabMergeRequest, } from '../gitlab-actions.js';
import { cancelGitLabAutoMerge } from './gitlab-auto-merge.js';
/** Draft notes per page; the account rarely keeps more than a handful. */
const DRAFTS_PER_PAGE = 100;
const DRAFT_PAGES_LIMIT = 10;
const NUMERIC_ID = /^\d+$/u;
const APPROVE_REFUSALS = [
    { statuses: [409], pattern: /SHA does not match/iu, kind: 'head_changed' },
    // GitLab answers 401, not 403, when the account may not approve, such as the author.
    { statuses: [401, 403], kind: 'forbidden' },
];
const WRITE_REFUSALS = [{ statuses: [401, 403], kind: 'forbidden' }];
export function gitLabReviewActions(nowMs, versions) {
    const context = (call) => ({ call, nowMs });
    return {
        cancelAutoMerge: (ref, call) => cancelGitLabAutoMerge(ref, call),
        updateNote: (ref, edit, call) => updateNote(ref, edit, context(call)),
        deleteNote: (ref, target, call) => deleteNote(ref, target, context(call)),
        addDiffComment: (ref, input, call) => addDiffComment(ref, input, context(call)),
        submitReview: (ref, input, call) => submitReview(ref, input, { ...context(call), versions }),
        discardReview: (ref, call) => discardReview(ref, call),
        revokeApproval: (ref, call) => revokeApproval(ref, call),
    };
}
function draftsPath(ref) {
    return `${gitLabMergeRequestPath(ref)}/draft_notes`;
}
function numericId(id, what) {
    if (!NUMERIC_ID.test(id))
        throw new CodeHostRequestError('not_found', `GitLab has no such ${what}`);
    return id;
}
// ---- Notes ----
async function updateNote(ref, edit, context) {
    if (edit.pending)
        return updatePendingComment(ref, edit, context.call);
    const outcome = await graphql(ref, {
        query: 'mutation($id: NoteID!, $body: String!) { updateNote(input: {id: $id, body: $body}) { ' +
            `errors note { discussion { ${GITLAB_THREAD_FIELDS} } } } }`,
        // GlobalID finds a DiffNote or DiscussionNote through its base class Note.
        variables: { id: `gid://gitlab/Note/${numericId(edit.noteId, 'note')}`, body: edit.body },
    }, context);
    const note = asRecord(mutationPayload(outcome, 'updateNote')['note']);
    return note ? { discussion: gitLabDiscussion(asRecord(note['discussion'])) } : {};
}
/**
 * GitLab 17.1 resets a draft note's position to an empty one when an update
 * names only the text (measured: the comment then publishes on no line), so the
 * position it holds goes back with the new text.
 */
async function updatePendingComment(ref, edit, call) {
    const path = `${draftsPath(ref)}/${numericId(edit.noteId, 'pending comment')}`;
    const held = asRecord(jsonBody(await write(call, { host: ref.host, path })));
    const position = keptPosition(asRecord(held?.['position']));
    const response = await write(call, {
        host: ref.host,
        method: 'PUT',
        path,
        json: { note: edit.body, ...(position ? { position } : {}) },
    });
    const pendingComment = toPendingComment(asRecord(jsonBody(response)) ?? {});
    return pendingComment ? { pendingComment } : {};
}
/** The position fields that hold a value; none on a comment about the whole merge request. */
function keptPosition(position) {
    if (!position || (position['new_line'] == null && position['old_line'] == null))
        return undefined;
    return Object.fromEntries(Object.entries(position).filter(([, value]) => value != null));
}
/** destroyNote answers with no note, so the thread is left for the next read. */
async function deleteNote(ref, target, context) {
    if (target.pending) {
        const id = numericId(target.noteId, 'pending comment');
        await write(context.call, {
            host: ref.host,
            method: 'DELETE',
            path: `${draftsPath(ref)}/${id}`,
        });
        return {};
    }
    const outcome = await graphql(ref, {
        query: 'mutation($id: NoteID!) { destroyNote(input: {id: $id}) { errors } }',
        variables: { id: `gid://gitlab/Note/${numericId(target.noteId, 'note')}` },
    }, context);
    mutationPayload(outcome, 'destroyNote');
    return {};
}
/**
 * Posts now through createDiffNote, which returns the new thread in the shape the
 * details read, or keeps the comment as a draft note. Both pin the diff the user
 * looked at: a newer head fails instead of landing on lines that moved.
 */
async function addDiffComment(ref, input, context) {
    const refs = await readDiffRefs(ref, input.headSha, context);
    if (input.pending) {
        const response = await write(context.call, {
            host: ref.host,
            method: 'POST',
            path: draftsPath(ref),
            json: { note: input.body, position: draftPosition(refs, input) },
        });
        const pendingComment = toPendingComment(asRecord(jsonBody(response)) ?? {});
        return pendingComment ? { pendingComment } : {};
    }
    const payload = mutationPayload(await graphql(ref, diffNoteDocument(refs, input), context), 'createDiffNote');
    const note = asRecord(payload['note']);
    return note ? { discussion: gitLabDiscussion(asRecord(note['discussion'])) } : {};
}
async function readDiffRefs(ref, expectedHead, context) {
    const node = await readGitLabMergeRequest(ref, 'id diffRefs { baseSha headSha startSha }', context);
    const refs = asRecord(node['diffRefs']);
    const headSha = asString(refs?.['headSha']);
    const baseSha = asString(refs?.['baseSha']);
    const noteableId = asString(node['id']);
    if (headSha !== expectedHead)
        throw new CodeHostRequestError('head_changed', 'New commits arrived after the changes were read; comment on the new version');
    if (!baseSha || !noteableId)
        throw new CodeHostRequestError('upstream', 'GitLab returned no diff for the merge request');
    return { noteableId, baseSha, headSha, startSha: asString(refs?.['startSha']) ?? baseSha };
}
function draftPosition(refs, input) {
    return {
        position_type: 'text',
        base_sha: refs.baseSha,
        head_sha: refs.headSha,
        start_sha: refs.startSha,
        new_path: input.path,
        old_path: input.oldPath ?? input.path,
        ...definedFields({ new_line: input.newLine, old_line: input.oldLine }),
    };
}
/** Every value goes in a variable; only the presence of each line number shapes the text. */
function diffNoteDocument(refs, input) {
    const lines = definedFields({ newLine: input.newLine, oldLine: input.oldLine });
    const names = Object.keys(lines);
    return {
        query: 'mutation($noteable: NoteableID!, $body: String!, $base: String!, $head: String!, ' +
            `$start: String!, $newPath: String!, $oldPath: String!${names.map((name) => `, $${name}: Int!`).join('')}) { ` +
            'createDiffNote(input: {noteableId: $noteable, body: $body, position: {baseSha: $base, ' +
            'headSha: $head, startSha: $start, paths: {newPath: $newPath, oldPath: $oldPath}' +
            `${names.map((name) => `, ${name}: $${name}`).join('')}}}) { ` +
            `errors note { discussion { ${GITLAB_THREAD_FIELDS} } } } }`,
        variables: {
            noteable: refs.noteableId,
            body: input.body,
            base: refs.baseSha,
            head: refs.headSha,
            start: refs.startSha,
            newPath: input.path,
            oldPath: input.oldPath ?? input.path,
            ...lines,
        },
    };
}
// ---- The account's review ----
/**
 * Approves first, so a refused approval publishes nothing; then publishes the
 * draft notes with the summary as one more of them. A failed publish takes the
 * summary back out of the drafts, and an approval the account already gave is
 * not given again, so a retry publishes the summary once.
 */
async function submitReview(ref, input, context) {
    const requestChanges = input.event === 'request_changes';
    if (requestChanges)
        await requireRequestChanges(ref, context);
    const drafts = await listDrafts(ref, context.call);
    const summary = summaryOf(input, drafts.length);
    if (input.event === 'approve')
        await approve(ref, input.expectedHeadSha, context);
    const summaryId = summary ? await addSummary(ref, summary, context.call) : undefined;
    if (drafts.length === 0 && !summary && !requestChanges)
        return;
    try {
        await write(context.call, {
            host: ref.host,
            method: 'POST',
            path: `${draftsPath(ref)}/bulk_publish`,
            ...(requestChanges ? { fields: { reviewer_state: 'requested_changes' } } : {}),
        });
    }
    catch (error) {
        if (summaryId !== undefined)
            await removeDraft(ref, summaryId, context.call);
        throw error;
    }
}
/** Best effort: left behind, the draft shows among the pending comments, where it can go. */
async function removeDraft(ref, id, call) {
    try {
        await callApi(call, {
            host: ref.host,
            method: 'DELETE',
            path: `${draftsPath(ref)}/${String(id)}`,
        });
    }
    catch {
        // The publish's own failure is the one to report.
    }
}
/** The summary to publish; a comment review needs it or pending comments. */
function summaryOf(input, drafts) {
    const summary = input.body?.trim() ? input.body : undefined;
    if (input.event === 'comment' && drafts === 0 && !summary)
        throw new CodeHostRequestError('invalid', 'Add comments or a summary before submitting');
    return summary;
}
async function requireRequestChanges(ref, context) {
    if (await context.versions.canRequestChanges(ref.host, context.call))
        return;
    throw new CodeHostRequestError('unsupported', 'This GitLab version cannot record a request for changes; GitLab 19.2 and later can');
}
/** 17.1's bulk_publish takes no summary, so it goes in as one more draft note; its id comes back. */
async function addSummary(ref, body, call) {
    const response = await write(call, {
        host: ref.host,
        method: 'POST',
        path: draftsPath(ref),
        fields: { note: body },
    });
    return asNumber(asRecord(jsonBody(response))?.['id']);
}
async function approve(ref, expectedHead, context) {
    const { data } = await graphql(ref, {
        query: 'query($project: ID!, $iid: String!) { currentUser { username } ' +
            'project(fullPath: $project) { mergeRequest(iid: $iid) { ' +
            'diffHeadSha approvedBy(first: 100) { nodes { username } } } } }',
        variables: { project: ref.projectPath, iid: String(ref.number) },
    }, context);
    const node = asRecord(asRecord(data['project'])?.['mergeRequest']);
    if (!node)
        throw new CodeHostRequestError('not_found', 'GitLab has no such merge request');
    if (asString(node['diffHeadSha']) !== expectedHead)
        throw new CodeHostRequestError('head_changed', 'New commits arrived after the review started');
    const viewer = asString(asRecord(data['currentUser'])?.['username']);
    if (gitLabViewerApproved(node, viewer) === true)
        return;
    try {
        await callApi(context.call, {
            host: ref.host,
            method: 'POST',
            path: `${gitLabMergeRequestPath(ref)}/approve`,
            fields: { sha: expectedHead },
        });
    }
    catch (error) {
        throw relabelFailure(error, APPROVE_REFUSALS);
    }
}
/**
 * Whether `viewer` is among the merge request's current approvers; undefined when
 * either the account or `approvedBy` was not read. GitLab drops approvals on push
 * in projects configured to reset them, and keeps those that still count.
 */
export function gitLabViewerApproved(node, viewer) {
    if (!viewer || !asRecord(node['approvedBy']))
        return undefined;
    const login = viewer.toLowerCase();
    return nodesOf(node['approvedBy']).some((user) => asString(user['username'])?.toLowerCase() === login);
}
async function discardReview(ref, call) {
    for (const draft of await listDrafts(ref, call)) {
        const id = asNumber(draft['id']);
        if (id === undefined)
            continue;
        await write(call, {
            host: ref.host,
            method: 'DELETE',
            path: `${draftsPath(ref)}/${String(id)}`,
        });
    }
}
/** GitLab answers 404 when the account has no approval to take back: the outcome asked for. */
async function revokeApproval(ref, call) {
    try {
        await callApi(call, {
            host: ref.host,
            method: 'POST',
            path: `${gitLabMergeRequestPath(ref)}/unapprove`,
        });
    }
    catch (error) {
        if (error instanceof CodeHostRequestError && error.httpStatus === 404)
            return;
        throw relabelFailure(error, WRITE_REFUSALS);
    }
}
async function listDrafts(ref, call) {
    const drafts = [];
    for (let page = 1; page <= DRAFT_PAGES_LIMIT; page += 1) {
        const suffix = page === 1 ? '' : `&page=${String(page)}`;
        const response = await callApi(call, {
            host: ref.host,
            path: `${draftsPath(ref)}?per_page=${String(DRAFTS_PER_PAGE)}${suffix}`,
        });
        const batch = recordsOf(jsonBody(response));
        drafts.push(...batch);
        if (batch.length < DRAFTS_PER_PAGE)
            break;
    }
    return drafts;
}
/**
 * The account's draft notes on a merge request, for a detail read.
 */
export async function readGitLabPendingComments(ref, call) {
    return (await listDrafts(ref, call)).flatMap((draft) => toPendingComment(draft) ?? []);
}
/** A draft note; GitLab 17.1 sends no creation time. A comment on the whole merge request has no path. */
function toPendingComment(draft) {
    const id = asNumber(draft['id']);
    if (id === undefined)
        return undefined;
    const position = asRecord(draft['position']);
    const newLine = asNumber(position?.['new_line']);
    const oldLine = asNumber(position?.['old_line']);
    const onLine = newLine !== undefined || oldLine !== undefined;
    return {
        id: String(id),
        body: asString(draft['note']) ?? '',
        ...(onLine
            ? definedFields({
                path: asString(position?.['new_path']) ?? asString(position?.['old_path']),
                newLine,
                oldLine,
            })
            : {}),
    };
}
async function write(call, request) {
    try {
        return await callApi(call, request);
    }
    catch (error) {
        throw relabelFailure(error, WRITE_REFUSALS);
    }
}
function graphql(ref, document, context) {
    return runGraphql(context.call, ref.host, document, context.nowMs());
}
//# sourceMappingURL=gitlab-review.js.map