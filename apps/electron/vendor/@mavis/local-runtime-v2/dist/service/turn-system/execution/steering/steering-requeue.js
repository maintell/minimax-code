import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { isSameQuestionnaireReplyTarget } from '../../../questionnaire/index.js';
import { createUserMessageId, isQueueMessageSource } from '../../../session-system/index.js';
import { isTeardownDurableSteeringProducer } from '@mavis/harness';
import { queueModelFromAgentHost } from '../../agent-host/index.js';
import { toQueueChannelContext } from '../../turn-submission.service.js';
import { pausesQueueOnAbort } from '../queue-pause-on-abort.js';
// Wake publications may legitimately outlive `drain` — they await
// `turnReleased`, which a timed-out shutdown abort never resolves — and they
// manage their own errors; collecting them makes the detach explicit.
const detachedWakes = new WeakSet();
/** Upper bound for the pre-release commit; release liveness beats the write. */
const PRERELEASE_COMMIT_TIMEOUT_MS = 2_000;
/**
 * Routes admitted-but-unconsumed user steering of an ended Turn (Decision v5):
 * exit-close batches return to the Session queue as queued items and wake the
 * dispatcher; abort/abnormal-seal batches fall into the conversation instead.
 * Non-user producers keep drop semantics on both lanes, except the teardown-
 * durable machine producers (AskUser v2 answers, merged IM follow-ups): the
 * user already gave that input and was acknowledged, so dropping the steer
 * would lose it for good. A requeued batch of IM follow-ups keeps its IM origin.
 */
export function createSteeringRequeue(options) {
    const inflight = new Map();
    const settled = new WeakMap();
    const releasedBatches = new WeakSet();
    const pending = new Map();
    // Never rejects: the persist lanes shield their own failures and the wake
    // is detached above, so `drain` can `Promise.all` the tracked entries safely.
    const persistTracked = async (key, retry) => {
        try {
            if (retry.route === 'teardown') {
                const { committed, committedIdentities } = await persistTeardown(options, retry.batch, retry.messages);
                // Trim the durable prefix so a retry resumes at the failure position
                // and the requeue fallback cannot duplicate committed identities. An
                // all-committed report counts as success even when the sink reported
                // failure afterwards: nothing is left to retry or requeue.
                retry.messages = withoutCommitted(retry.messages, committedIdentities);
                if (committed || retry.messages.length === 0) {
                    pending.delete(key);
                    markSettled(settled, retry.batch, key);
                }
                return;
            }
            const committed = await persistRequeue(options, retry.batch, retry.messages);
            if (committed) {
                pending.delete(key);
                markSettled(settled, retry.batch, key);
                // Only the exit-close lane wakes dispatch. A teardown batch that fell
                // back here after failed conversation commits stays parked as a queued
                // item: settlement may already have judged an empty queue, and a wake
                // would auto-dispatch the instruction the user just stopped. The
                // user-stop pause restore lives inside `persistRequeue`.
                if (resolveCause(retry.batch) === 'exit-close') {
                    detachedWakes.add(wakeQueueAfterRelease(options, retry.batch));
                }
            }
        }
        finally {
            inflight.delete(key);
        }
    };
    const start = (key, retry) => {
        const running = inflight.get(key);
        if (running)
            return running;
        const task = persistTracked(key, retry);
        inflight.set(key, task);
        return task;
    };
    // Decision v5 pre-release lane: every pending teardown batch of one Turn
    // commits as a single send-ordered write, so a restore+abort discard order
    // can never reorder the canonical rows (TS-76). Never rejects.
    const commitMergedTeardown = async (entries) => {
        try {
            const [, first] = entries[0];
            const messages = entries
                .flatMap(([, retry]) => retry.messages)
                .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
            const { committed, committedIdentities } = await persistTeardown(options, first.batch, messages);
            for (const [key, retry] of entries) {
                // A partially committed merge settles the fully durable batches and
                // trims the rest, so their retries and fallbacks skip fallen rows.
                retry.messages = withoutCommitted(retry.messages, committedIdentities);
                if (!committed && retry.messages.length > 0)
                    continue;
                pending.delete(key);
                markSettled(settled, retry.batch, key);
            }
        }
        finally {
            for (const [key] of entries)
                inflight.delete(key);
        }
    };
    return {
        discard(batch) {
            const messages = batch.messages
                .flatMap((message) => message.batchMembers ?? [message])
                .filter((message) => isTeardownDurableSteeringProducer(message.producerId, batch.workClosed === true))
                .map((message) => ({ ...message, createdAt: message.createdAt ?? Date.now() }));
            if (messages.length === 0)
                return;
            const key = batchIdentity(batch, messages);
            if (pending.has(key) || settled.get(batch.turnReleased)?.has(key))
                return;
            detachedWakes.add((async () => {
                try {
                    await batch.turnReleased;
                }
                catch {
                    // A rejected release still settles the Turn lifecycle.
                }
                finally {
                    releasedBatches.add(batch);
                }
            })());
            const retry = { batch, messages, route: resolveRoute(batch) };
            pending.set(key, retry);
            logHandOver(options, retry);
            if (retry.route === 'requeue') {
                const firstAttempt = start(key, retry);
                // Settlement is the normal handoff boundary; it also resolves claimed
                // send-now rows before one bounded retry. Shutdown is a separate fallback.
                detachedWakes.add((async () => {
                    try {
                        await batch.turnReleased;
                        await firstAttempt;
                        if (pending.has(key))
                            await start(key, retry);
                    }
                    catch {
                        // A rejected release leaves the in-memory batch for drain.
                    }
                })());
                return;
            }
            // Fall-to-session normally lands through the coordinator's pre-release
            // `commitDiscardedBeforeRelease` call (after the assistant tail
            // reconciled, before admission opens). This detached lane is the
            // post-release fallback for a failed or timed-out pre-release commit.
            // Shutdown never waits — `drain` forces the commit instead.
            detachedWakes.add((async () => {
                try {
                    await batch.turnReleased;
                }
                catch {
                    // A rejected release still tears the Turn down; commit anyway.
                }
                if (pending.has(key))
                    await start(key, retry);
                if (pending.has(key))
                    await start(key, retry);
                if (pending.has(key)) {
                    // Bounded retries exhausted: return to the queue rather than
                    // dropping an admitted user message (the only non-exit-close
                    // requeue remnant, Decision v5 rule 4).
                    retry.route = 'requeue';
                    await start(key, retry);
                }
            })());
        },
        async commitDiscardedBeforeRelease({ sessionId, turnId, timeoutMs }) {
            if (!options.teardown)
                return;
            const { waits, ready } = collectPreReleaseWork(pending, inflight, sessionId, turnId);
            if (ready.length > 0) {
                const task = commitMergedTeardown(ready);
                for (const [key] of ready)
                    inflight.set(key, task);
                waits.push(task);
            }
            if (waits.length === 0)
                return;
            await boundedSettle(Promise.all(waits), timeoutMs ?? PRERELEASE_COMMIT_TIMEOUT_MS);
        },
        hasPendingForTurn({ sessionId, turnId }) {
            for (const retry of pending.values()) {
                if (retry.batch.sessionId === sessionId && retry.batch.turnId === turnId)
                    return true;
            }
            return false;
        },
        async drain(drainOptions) {
            await Promise.all([...inflight.values()]);
            // Shutdown commits sequentially; send order across batches of the same
            // Turn follows the earliest admitted member, not the discard order.
            for (const [key, retry] of drainOrder(pending)) {
                if (drainOptions?.unreleasedRoute === 'requeue' &&
                    retry.route === 'teardown' &&
                    !releasedBatches.has(retry.batch)) {
                    retry.route = 'requeue';
                }
                await start(key, retry);
                if (retry.route === 'teardown' && pending.has(key)) {
                    retry.route = 'requeue';
                    await start(key, retry);
                }
            }
            await Promise.all([...inflight.values()]);
        },
    };
}
/** A missing cause degrades by abortReason presence instead of throwing. */
function resolveCause(batch) {
    return batch.cause ?? (batch.abortReason !== undefined ? 'abort' : 'exit-close');
}
/** Splits a Turn's pending teardown batches into already-running and mergeable work. */
function collectPreReleaseWork(pending, inflight, sessionId, turnId) {
    const waits = [];
    const ready = [];
    for (const [key, retry] of pending) {
        if (retry.route !== 'teardown')
            continue;
        if (retry.batch.sessionId !== sessionId || retry.batch.turnId !== turnId)
            continue;
        const running = inflight.get(key);
        if (running) {
            waits.push(running);
            continue;
        }
        ready.push([key, retry]);
    }
    return { waits, ready };
}
/** Bounded, non-throwing wait: a hung or failed commit never blocks release. */
async function boundedSettle(pendingWork, timeoutMs) {
    const swallowed = async () => {
        try {
            await pendingWork;
        }
        catch {
            // Failures stay owned by the tracked lanes; this wait only bounds them.
        }
    };
    let timer;
    try {
        await Promise.race([
            swallowed(),
            new Promise((resolve) => {
                timer = setTimeout(resolve, Math.max(1, timeoutMs));
                timer.unref?.();
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
function drainOrder(pending) {
    return [...pending].sort(([, a], [, b]) => earliestCreatedAt(a.messages) - earliestCreatedAt(b.messages));
}
function earliestCreatedAt(messages) {
    return messages.reduce((earliest, message) => Math.min(earliest, message.createdAt ?? Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
}
function resolveRoute(batch) {
    return resolveCause(batch) === 'exit-close' ? 'requeue' : 'teardown';
}
/** Shared identity fields for every lane log line (never message content). */
function laneLogFields(batch, messages) {
    return {
        sessionId: batch.sessionId,
        turnId: batch.turnId,
        cause: resolveCause(batch),
        producerIds: messages.map((message) => message.producerId),
        idempotencyKeys: messages.map((message) => message.idempotencyKey),
    };
}
function logHandOver(options, retry) {
    options.logger?.info?.({
        ...laneLogFields(retry.batch, retry.messages),
        route: retry.route,
        workClosed: retry.batch.workClosed === true,
    }, 'Unconsumed steering kept at Turn teardown');
}
function markSettled(settled, batch, key) {
    const completed = settled.get(batch.turnReleased) ?? new Set();
    completed.add(key);
    settled.set(batch.turnReleased, completed);
}
async function persistTeardown(options, batch, messages) {
    const committedIdentities = new Set();
    if (!options.teardown) {
        // No sink wired: degrade to the requeue lane rather than losing input.
        options.logger?.warn({ sessionId: batch.sessionId, turnId: batch.turnId }, 'Steering teardown sink is missing; falling back to the queue lane');
        return { committed: false, committedIdentities };
    }
    try {
        if (await options.teardown.commit({
            sessionId: batch.sessionId,
            turnId: batch.turnId,
            messages,
            onCommitted: (message) => {
                // A malformed report is ignored: an untrimmed message only risks a
                // duplicate on the fallback lane, never a lost user message.
                const identity = messageIdentity(message);
                if (identity !== undefined)
                    committedIdentities.add(identity);
            },
        })) {
            options.logger?.info?.({ ...laneLogFields(batch, messages), route: 'teardown' }, 'Unconsumed steering committed into the conversation');
            return { committed: true, committedIdentities };
        }
    }
    catch (error) {
        options.logger?.warn({
            sessionId: batch.sessionId,
            turnId: batch.turnId,
            producerIds: messages.map((message) => message.producerId),
            error: `${error}`,
        }, 'Unconsumed steering could not be committed into the conversation');
    }
    return { committed: false, committedIdentities };
}
/** Identity used to match teardown progress against tracked batch members. */
function messageIdentity(message) {
    if (typeof message?.producerId !== 'string' || typeof message.idempotencyKey !== 'string') {
        return undefined;
    }
    return JSON.stringify([message.producerId, message.idempotencyKey]);
}
/**
 * Drops members the teardown already committed into the conversation so
 * retries and the fallback requeue cannot resend them. Missing or malformed
 * progress keeps the full batch: a duplicate beats a dropped user message.
 */
function withoutCommitted(messages, committedIdentities) {
    if (committedIdentities.size === 0)
        return messages;
    return messages.filter((message) => {
        const identity = messageIdentity(message);
        return identity === undefined || !committedIdentities.has(identity);
    });
}
async function persistRequeue(options, batch, messages) {
    try {
        const session = await options.queue.requireMutableSession(batch.sessionId);
        const groups = requeueGroups(batch, messages);
        // `queuePlacement: 'front'` prepends, so the groups go in last-first and the
        // batch lands back in its original send order.
        const ordered = [...groups].reverse();
        const inputs = ordered.map((group) => withGroupOrigin(toGroupRequeueInput(batch, session.agentName, group), group));
        // One transaction for the whole split: either every group is durable in send
        // order, or nothing is persisted and the batch stays on the pending/drain
        // retry lanes — the same all-or-nothing shape an unsplit batch has today.
        // Enqueueing group by group would expose an already written suffix to a
        // claim while the earlier groups still live only in memory, and the retry
        // would then replay a claimed row into a unique-key conflict.
        //
        // The Stop-shaped pause is written in that same transaction, after every
        // item: an abort that pauses settlement — a user stop, or leaving the
        // conversation (TUI `/clear`, switching Sessions), which still stops the
        // live Turn — must not leave any member visible without its pause.
        // Settlement may have judged the pause over an empty queue before this
        // detached requeue landed, and a member claimable in that window would
        // auto-dispatch the instruction the user just stopped or walked away from.
        // `pausesQueueOnAbort` is the predicate settlement uses, so the two
        // decisions cannot diverge, and exit-close batches never carry an
        // abortReason so the wake lane is unaffected.
        const persisted = await options.queue.enqueueBatch({
            inputs,
            ...(pausesQueueOnAbort(batch.abortReason)
                ? {
                    pause: {
                        sessionId: batch.sessionId,
                        cause: 'user-stop',
                        triggerTurnId: batch.turnId,
                    },
                }
                : {}),
        });
        if (persisted.length !== inputs.length) {
            throw new Error('Immediate-send batch enqueue rejected');
        }
        for (const [index, group] of ordered.entries()) {
            const input = inputs[index];
            options.logger?.info?.({
                ...laneLogFields(batch, group.messages),
                route: 'requeue',
                source: input.source,
                channelContext: input.message.channelContext !== undefined,
                memberCount: group.messages.length,
                groupCount: groups.length,
            }, 'Unconsumed steering returned to the Session queue');
        }
        return true;
    }
    catch (error) {
        // Keep this admitted batch in memory for a later hand-off/drain retry.
        // Only successfully persisted items are promised across process restart.
        options.logger?.warn({
            sessionId: batch.sessionId,
            turnId: batch.turnId,
            producerIds: messages.map((message) => message.producerId),
            error: `${error}`,
        }, 'Aborted Turn steering could not be returned to the Session queue');
        return false;
    }
}
/**
 * One requeue group's durable identity. An unsplit batch keeps exactly the
 * historical value; a split batch folds the group's ordinal in so two groups of
 * the same Turn can never collide on one `clientRequestId` (which would make a
 * later group's enqueue replay an earlier group's row instead of inserting its own).
 */
function batchIdentity(batch, messages, ordinal) {
    return `steer-batch:${createHash('sha256')
        .update(JSON.stringify([
        batch.sessionId,
        batch.turnId,
        messages.map((message) => [message.producerId, message.idempotencyKey]),
        ...(ordinal === undefined ? [] : [ordinal]),
    ]))
        .digest('hex')}`;
}
function toGroupRequeueInput(batch, agentName, group) {
    const id = group.identity;
    const messages = group.messages;
    const members = messages.map((message) => toRequeueMember(batch, agentName, group, message));
    const first = members[0];
    const model = [...members].reverse().find((member) => member.model)?.model;
    return {
        ...toRequeueInput(batch.sessionId, agentName, messages[0]),
        source: requeueSource(messages),
        itemId: messages[0].queueClaim?.itemId ?? messages[0].sourceMessageId ?? id,
        clientRequestId: id,
        userMessageId: first.userMessageId,
        createdAt: first.createdAt,
        immediateSendBatch: { id, members },
        message: batchQueueMessage(members),
        ...(model ? { model } : {}),
    };
}
/** The identity, claim and timing facts one requeued member keeps. */
function requeueMemberIdentity(batch, message) {
    const messageKey = message.messageKey ?? `steer:${message.producerId}:${message.idempotencyKey}`;
    return {
        userMessageId: message.userMessageId ?? createUserMessageId({ sessionId: batch.sessionId, messageKey }),
        messageKey,
        ...(message.unstartedFromTurnIds?.length
            ? { unstartedFromTurnIds: message.unstartedFromTurnIds }
            : {}),
        unconsumedFromTurnIds: [...new Set([...(message.unconsumedFromTurnIds ?? []), batch.turnId])],
        ...(message.queueClaim ? { queueClaim: message.queueClaim } : {}),
        createdAt: message.createdAt ?? Date.now(),
        ...(message.sourceMessageId ? { sourceMessageId: message.sourceMessageId } : {}),
    };
}
function toRequeueMember(batch, agentName, group, message) {
    // Every member keeps its own channel context on its own message: the canonical
    // input of the next Turn is built from the member message, not from the member
    // provenance, so a provenance-only context would be lost. A group with no IM
    // origin gets none, so a desktop batch cannot answer in a member's chat.
    const input = toRequeueInput(batch.sessionId, agentName, message, group.origin ? memberChannelContext(message) : undefined);
    return {
        message: input.message,
        ...requeueMemberIdentity(batch, message),
        provenance: {
            ...message.provenance,
            source: isQueueMessageSource(message.provenance.source) ? message.provenance.source : 'api',
        },
        ...(input.model ? { model: input.model } : {}),
    };
}
/**
 * Splits one discard into the Queue items it must become.
 *
 * Only a batch that carries an IM AskUser v2 answer is split, and only by
 * consecutive reply target: such an answer must reach its own chat/thread
 * instead of riding a batch whose envelope would broadcast desktop input to
 * IM (or an IM answer to the desktop). Every other batch — including a batch
 * of merged `channel-steer` follow-ups — keeps the historical single-item
 * projection, mixed or not.
 */
function requeueGroups(batch, messages) {
    if (!messages.some(isImQuestionnaireAnswer)) {
        return [
            {
                identity: batchIdentity(batch, messages),
                messages,
                origin: sharedChannelOrigin(messages),
            },
        ];
    }
    const groups = [];
    for (const message of messages) {
        const target = memberChannelContext(message);
        const current = groups.at(-1);
        if (current && isSameTarget(current.target, target)) {
            current.messages.push(message);
            continue;
        }
        groups.push({ messages: [message], ...(target ? { target } : {}) });
    }
    const split = groups.length > 1;
    return groups.map((group, ordinal) => ({
        identity: batchIdentity(batch, group.messages, split ? ordinal : undefined),
        messages: group.messages,
        origin: sharedChannelOrigin(group.messages),
    }));
}
/** An AskUser v2 answer whose questionnaire record carried an IM origin. */
function isImQuestionnaireAnswer(message) {
    return (message.provenance.source === 'questionnaire' && memberChannelContext(message) !== undefined);
}
/**
 * The Queue-level IM origin of one member, from the same projection an IM
 * submit uses. AskUser v2 answers carry it on the message; IM follow-ups
 * carry it on both the message and the provenance.
 *
 * The message's own context is the base, because that is the carrier the
 * answer delivery writes and the only one that holds the optional reply fields
 * (thread, source message, context token, channel aliases):
 * `toQueueChannelContext` reads those from the provenance alone, and otherwise
 * spreads the whole `sourceContext` — which for an answer is where the answer
 * origin lives, and an origin is not a channel field. The projection still
 * decides the identity fields and whether the member has a usable IM target
 * at all, so an incomplete context yields no origin rather than a partial one.
 */
function memberChannelContext(message) {
    const identity = toQueueChannelContext({
        input: message.message,
        provenance: message.provenance,
    });
    const own = message.message.channelContext;
    if (!identity || !own)
        return identity;
    return {
        ...own,
        platform: identity.platform,
        chatType: identity.chatType,
        chatId: identity.chatId,
        senderId: identity.senderId,
        clientName: identity.clientName,
        ...(identity.targetAgentId ? { targetAgentId: identity.targetAgentId } : {}),
    };
}
function isSameTarget(left, right) {
    if (!left || !right)
        return left === right;
    // The ONE reply-target rule (platform + client + chat + normalized thread, a
    // blank thread being the conversation root), shared with the questionnaire
    // answer routing and the persisted lookup.
    return isSameQuestionnaireReplyTarget(left, right);
}
/**
 * Where a requeued group replies. When every member came from the same IM chat
 * the group keeps that channel source and context, so the follow-up Turn answers
 * in IM like an IM submit would; an AskUser v2 answer keeps `questionnaire`
 * instead, so it is never replayed as an ordinary IM message. Any other group,
 * including a mixed one, keeps the composer / Mini App source and no IM target.
 */
function withGroupOrigin(input, group) {
    const origin = group.origin;
    if (!origin) {
        // No shared IM target: a single-member group would otherwise still carry
        // its own context onto the envelope and answer in IM for a desktop batch.
        if (input.message.channelContext === undefined)
            return input;
        const { channelContext: _dropped, ...message } = input.message;
        void _dropped;
        return { ...input, message };
    }
    return {
        ...input,
        source: origin.source,
        message: { ...input.message, channelContext: origin.channelContext },
    };
}
/**
 * The one reply target of a requeue group, checked member by member.
 *
 * Merged `channel-steer` follow-ups keep their channel source; an AskUser v2
 * answer keeps `questionnaire`, which routing already resolves back to its IM
 * chat, so a requeued answer never poses as an ordinary IM message. A group
 * that cannot name one source and one chat has no IM origin at all.
 */
function sharedChannelOrigin(messages) {
    const source = sharedOriginSource(messages);
    if (!source)
        return undefined;
    const contexts = messages.map(memberChannelContext);
    const [firstContext] = contexts;
    // The latest IM event carries the freshest reply context (message id, token).
    const latestContext = contexts.at(-1);
    if (!firstContext ||
        !latestContext ||
        contexts.some((context) => !context || !isSameQuestionnaireReplyTarget(context, firstContext))) {
        return undefined;
    }
    return { source, channelContext: latestContext };
}
/**
 * The envelope source of a group whose every member belongs to IM: one shared
 * `channel:*` source, plus AskUser v2 answers, and nothing else. A composer,
 * Mini App or machine member has no IM envelope to contribute.
 */
function sharedOriginSource(messages) {
    const sources = new Set(messages.map((message) => message.provenance.source));
    const channelSources = [...sources].filter((source) => source.startsWith('channel:'));
    const hasAnswer = sources.has('questionnaire');
    if (channelSources.length > 1)
        return undefined;
    if (sources.size !== channelSources.length + (hasAnswer ? 1 : 0))
        return undefined;
    if (hasAnswer)
        return 'questionnaire';
    const [only] = channelSources;
    return only !== undefined && isQueueMessageSource(only) ? only : undefined;
}
/**
 * Requeued user steering is the user's own composer input, except a batch of only Mini App text:
 * it stays the Mini App's, which keeps it out of the user's editable queue.
 */
function requeueSource(messages) {
    return messages.every((message) => message.provenance.source === 'miniapp') ? 'miniapp' : 'api';
}
/**
 * Dispatch reads the Remote Control mark only from the queued message, so a turn sent from the
 * phone stays one when it runs again: no card the phone cannot show. A merged batch is the phone's
 * only when every member came from it: a message typed on this computer means the user is here, so
 * that turn may still stop for the card.
 */
function remoteControlMark(remote) {
    return remote ? { remoteControl: true } : {};
}
function batchQueueMessage(members) {
    if (members.length === 1)
        return members[0].message;
    return {
        content: members.map((member) => member.message.content).join('\n\n'),
        attachments: members.flatMap((member) => member.message.attachments),
        ...(members.some((member) => member.message.computerUse?.enable === true)
            ? { computerUse: { enable: true } }
            : {}),
        ...remoteControlMark(members.every((member) => member.message.remoteControl === true)),
        hideUserMessage: members.every((member) => member.message.hideUserMessage === true),
        ...(members.some((member) => member.message.displayContent !== undefined)
            ? {
                displayContent: members
                    .map((member) => member.message.displayContent ?? member.message.content)
                    .join('\n\n'),
            }
            : {}),
        ...(members.some((member) => member.message.displayAttachments !== undefined)
            ? {
                displayAttachments: members.flatMap((member) => member.message.displayAttachments ??
                    member.message.attachments.map((attachment) => ({ ...attachment }))),
            }
            : {}),
    };
}
/**
 * An aborted Turn settles without publishing a Queue wake, and enqueue only
 * records committed facts, so an idle dispatcher would never see the requeued
 * items. Publish one wake — after the Turn released its Session ownership so
 * dispatch cannot lose an `active-turn` admission race against settlement.
 */
async function wakeQueueAfterRelease(options, batch) {
    try {
        await batch.turnReleased;
        await options.released.publish(batch.sessionId);
    }
    catch {
        // The requeued items are durable; a later Queue wake retries dispatch.
    }
}
function toRequeueInput(sessionId, agentName, message, channelContext) {
    return {
        session: { sessionId, agentName },
        ...toRequeueIdentity(message),
        source: 'api',
        queuePlacement: 'front',
        message: toRequeueMessage(message, channelContext),
        // Activation-only delivery stripped the explicit model before the join;
        // the requeued follow-up query must restore the user's choice.
        ...toRequeueModel(message.requeueModel ?? message.message.model),
    };
}
function requeueDeliveryFields(delivery) {
    return {
        ...(delivery?.hideUserMessage !== undefined
            ? { hideUserMessage: delivery.hideUserMessage }
            : {}),
        ...(delivery?.displayContent !== undefined ? { displayContent: delivery.displayContent } : {}),
        ...(delivery?.displayAttachments ? { displayAttachments: delivery.displayAttachments } : {}),
    };
}
/** One requeued steer's Queue message, carrying its own IM reply target. */
function toRequeueMessage(message, channelContext) {
    const input = message.message;
    const origin = message.provenance.sourceContext?.origin ?? input.origin;
    return {
        content: input.text,
        attachments: (input.attachments ?? []).flatMap(toRequeueAttachment),
        ...(channelContext ? { channelContext: { ...channelContext } } : {}),
        ...(input.computerUse ? { computerUse: { ...input.computerUse } } : {}),
        ...requeueDeliveryFields(message.delivery),
        ...(origin !== undefined ? { origin } : {}),
        ...(input.quotedMessage ? { quotedMessage: { ...input.quotedMessage } } : {}),
        ...(input.genUi ? { genUi: structuredClone(input.genUi) } : {}),
        ...remoteControlMark(message.provenance.sourceContext?.remoteControl === true),
    };
}
/**
 * A send-now steer consumed a Queue item; restoring that identity keeps the
 * dispatched user row on the sourceMessageId the client's optimistic bubble
 * reconciles against (otherwise the same send renders twice).
 */
function toRequeueIdentity(message) {
    return {
        ...(message.sourceMessageId ? { itemId: message.sourceMessageId } : {}),
        ...(message.userMessageId ? { userMessageId: message.userMessageId } : {}),
    };
}
function toRequeueModel(model) {
    const override = queueModelFromAgentHost(model);
    return override ? { model: override } : {};
}
function toRequeueAttachment(input) {
    const filePath = (input.filePath ?? '').trim();
    const optional = optionalAttachmentFields(input);
    const hasPayload = filePath || optional.dataUrl || optional.assetId || optional.error;
    if (!hasPayload && !optional.driveNodeId)
        return [];
    const mimeType = (input.mimeType ?? '').trim();
    return [
        {
            type: requeueAttachmentType(input.type, mimeType, optional.driveNodeId),
            fileName: requeueAttachmentFileName(input.fileName, filePath),
            mimeType,
            filePath,
            ...optional,
        },
    ];
}
function optionalAttachmentFields(input) {
    const dataUrl = input.dataUrl?.trim();
    const driveNodeId = input.driveNodeId?.trim();
    const drivePath = input.drivePath?.trim();
    return {
        ...(dataUrl ? { dataUrl } : {}),
        ...(input.assetId ? { assetId: input.assetId } : {}),
        ...(input.error ? { error: input.error } : {}),
        // Drive facts only travel with their node id; they never locate a file.
        ...(driveNodeId ? { driveNodeId } : {}),
        ...(driveNodeId && drivePath ? { drivePath } : {}),
        ...(driveNodeId && input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    };
}
function requeueAttachmentType(type, mimeType, driveNodeId) {
    if (driveNodeId && type === 'folder')
        return 'folder';
    return type === 'image' || mimeType.startsWith('image/') ? 'image' : 'file';
}
function requeueAttachmentFileName(fileName, filePath) {
    return fileName?.trim() || basename(filePath) || 'attachment';
}
//# sourceMappingURL=steering-requeue.js.map