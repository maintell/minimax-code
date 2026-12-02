import { imLogger as logger } from '@mavis/shared/local-runtime-logging/im-logger';
import { lostImAnswerEntryNoticeText } from './questionnaire-display.js';
/** Normalize a transport context into the reply-target scope. */
export function questionnaireReplyTargetOf(ctx) {
    const threadId = ctx.threadId?.trim();
    return {
        platform: ctx.platform,
        clientName: ctx.clientName,
        chatId: ctx.chatId,
        ...(threadId ? { threadId } : {}),
    };
}
/**
 * Collision-free key for a reply target. A JSON tuple rather than a joined
 * string, because chat ids and client names are opaque and may contain any
 * separator character.
 *
 * @internal Exported only for focused tests.
 */
export function questionnaireReplyTargetKey(target) {
    return JSON.stringify([
        target.platform,
        target.clientName,
        target.chatId,
        target.threadId?.trim() ?? '',
    ]);
}
/**
 * `createdAt` for the ordering key.
 *
 * A projection that could not carry one (legacy row, hand-built renderable)
 * falls back to the render instant. That degrades to arrival order for that
 * one ask, which is why it is logged by the callers rather than hidden here.
 */
export function resolveQuestionnaireCreatedAt(renderable, nowMs) {
    return typeof renderable.createdAt === 'number' && Number.isFinite(renderable.createdAt)
        ? renderable.createdAt
        : nowMs;
}
/**
 * The policy one platform's IM surface runs under.
 *
 * WeChat is the only surface whose reply format cannot name a questionnaire — a
 * bare number could belong to any ask in the chat — so it is the only one that
 * has to restrict IM to the newest ask and owe the lost-entry notice. A Feishu
 * card action value and a Telegram `callback_data` both carry the questionnaire
 * they were rendered for.
 */
export function questionnaireAnswerEntryPolicyFor(platform) {
    return platform === 'wechat' ? 'newest-only' : 'per-questionnaire';
}
export class ImQuestionnaireAnswerEntryRegistry {
    holderByTarget = new Map();
    noticeByTarget = new Map();
    /**
     * Rows an in-flight send has already snapshotted for this target.
     *
     * Keeps two concurrent sends from carrying the same line twice, and is
     * cleared by `commitLostEntryNotice` (delivered) or
     * `releaseLostEntryNotice` (send failed).
     */
    reservedByTarget = new Map();
    /** Rows known to be finished; they must never be promised as answerable. */
    settled = new Set();
    /** Rows whose IM entry this process revoked; recovery must never hand one back. */
    revoked = new Set();
    /** Last mirrored committed state per request, for fact-based rejection copy. */
    stateByRequest = new Map();
    /**
     * Try to open the IM answer entry for one questionnaire.
     *
     * A granted claim may supersede an older holder (that holder then owes a
     * notice). A denied claim means a newer questionnaire already holds the
     * entry; the caller must not register an answerable pending for it, and the
     * denied row itself owes the notice.
     */
    claim(input) {
        const key = questionnaireReplyTargetKey(input.target);
        const incoming = {
            requestId: input.requestId,
            createdAt: input.createdAt,
        };
        const holder = this.holderByTarget.get(key);
        if (!holder) {
            this.holderByTarget.set(key, incoming);
            return { granted: true };
        }
        if (holder.requestId === incoming.requestId) {
            // Idempotent re-render / cold-start replay of the SAME ask. Keep the
            // original createdAt so a replay can never reorder the target.
            return { granted: true };
        }
        if (isNewerAnswerEntry(incoming, holder)) {
            this.holderByTarget.set(key, incoming);
            this.queueNotice(key, holder.requestId);
            return { granted: true, supersededRequestId: holder.requestId };
        }
        this.queueNotice(key, incoming.requestId);
        return { granted: false, holderRequestId: holder.requestId };
    }
    /**
     * Decide whether a just-rendered ask may open the IM answer entry.
     *
     * This is the one place the three transports ask, so the per-platform policy
     * cannot drift between them. Order:
     *
     *   1. Re-read the row. A state that committed BEFORE this card landed
     *      (desktop answer, automatic Goal selection, startup expiry) must not
     *      be undone by a late delivery — a stale pending is never revived.
     *   2. Ask which row is newest for the target in ANY status. Cold-start
     *      recovery replays only pending rows, so without this an older pending
     *      row would inherit the entry after the newest row was answered or
     *      expired on desktop. When the service answers, its persisted order is
     *      AUTHORITATIVE — including for two rows written in the same
     *      millisecond, where it overrules the in-memory tie-break.
     *   3. Only with no authoritative answer, fall back to the in-memory claim.
     *
     * The port is optional and every read is best-effort: a failure degrades to
     * the in-memory decision (still "newest wins by createdAt"), never to
     * "trust the card".
     *
     * Under `per-questionnaire` none of that ordering applies: the ask is named by
     * the click itself, so the only refusal left is a row this layer already knows
     * to be finished. The holder map is still maintained (newest wins by
     * `createdAt`) so `holds` keeps reporting the newest ask for the surfaces that
     * read it, but it no longer gates an answer and displacing a holder owes
     * nothing.
     */
    async openForRender(input) {
        return input.policy === 'per-questionnaire'
            ? this.openForPerQuestionnaireRender(input)
            : this.openForNewestOnlyRender(input);
    }
    /**
     * Feishu / Telegram: the click names its own questionnaire, so no ordering is
     * consulted and the only refusal left is a row already known to be finished.
     */
    async openForPerQuestionnaireRender(input) {
        if (await this.isFinished(input.requestId, input.port)) {
            return { kind: 'denied', reason: 'already-settled' };
        }
        this.holdNewestEntry(input);
        return { kind: 'granted' };
    }
    /** WeChat: the newest ask of the reply target owns the one answer entry. */
    async openForNewestOnlyRender(input) {
        if (await this.isFinished(input.requestId, input.port)) {
            return { kind: 'denied', reason: 'already-settled' };
        }
        const authoritative = await this.authoritativeLatest(input.requestId, input.port);
        if (authoritative === 'other') {
            this.markEntryLost({ target: input.target, requestId: input.requestId });
            return { kind: 'denied', reason: 'not-latest' };
        }
        if (authoritative === 'self') {
            // The service confirmed THIS ask is the newest for the target in its own
            // persisted order (`created_at DESC, rowid DESC`), so it takes the entry
            // even from a holder created in the same millisecond. An in-memory
            // tie-break must never override an order the store already proved.
            const taken = this.takeEntry({
                target: input.target,
                requestId: input.requestId,
                createdAt: input.createdAt,
            });
            if (taken.supersededRequestId) {
                await this.reconcileSupersededState(taken.supersededRequestId, input.port);
            }
            return {
                kind: 'granted',
                ...(taken.supersededRequestId ? { supersededRequestId: taken.supersededRequestId } : {}),
            };
        }
        // No authoritative answer (no port, or the row / target is unknown): fall
        // back to the in-memory claim.
        const claim = this.claim({
            target: input.target,
            requestId: input.requestId,
            createdAt: input.createdAt,
        });
        if (claim.granted && claim.supersededRequestId) {
            await this.reconcileSupersededState(claim.supersededRequestId, input.port);
        }
        return claim.granted
            ? {
                kind: 'granted',
                ...(claim.supersededRequestId ? { supersededRequestId: claim.supersededRequestId } : {}),
            }
            : { kind: 'denied', reason: 'not-latest' };
    }
    /** Known-finished rows never hold an entry and are never promised as answerable. */
    isSettled(requestId) {
        return this.settled.has(requestId);
    }
    /**
     * How many rows this registry currently mirrors a committed state for.
     *
     * @internal Exposed so a test can prove that the state events of
     * questionnaires no IM surface ever rendered never grow the registry.
     */
    get mirroredRequestCount() {
        return this.stateByRequest.size;
    }
    /**
     * Is this row finished for IM purposes?
     *
     * Read from the PERSISTED row through the port, plus whatever this layer has
     * already mirrored. It deliberately does NOT go through {@link noteState}: a
     * row being rendered for the first time is not "known" here yet, and the
     * entry decision must not depend on that bookkeeping. A row the port cannot
     * answer for keeps the pre-existing behaviour (nothing is refused).
     */
    async isFinished(requestId, port) {
        if (this.settled.has(requestId))
            return true;
        const facts = await this.readFacts(requestId, port);
        return facts ? isSettledStatus(facts.state.status) : false;
    }
    async readFacts(requestId, port) {
        if (!port)
            return undefined;
        try {
            return await port.getQuestionnaireFacts(requestId);
        }
        catch (err) {
            logger.warn({ err, requestId }, 'Questionnaire answer entry state read failed');
            return undefined;
        }
    }
    /** The mirrored committed state for one request, when this layer has seen one. */
    knownState(requestId) {
        return this.stateByRequest.get(requestId);
    }
    /**
     * Record this ask as the target's newest holder WITHOUT owing anyone a notice.
     *
     * Used by the per-questionnaire platforms: the bookkeeping stays consistent
     * with `newest-only` — `holds` keeps answering "which ask is newest", and a
     * cold-start replay of an older row still cannot displace a newer holder —
     * while the displacement itself owes nothing, because an older card or button
     * remains a valid way to answer its own questionnaire.
     */
    holdNewestEntry(input) {
        const key = questionnaireReplyTargetKey(input.target);
        const holder = this.holderByTarget.get(key);
        if (holder?.requestId === input.requestId)
            return;
        const incoming = {
            requestId: input.requestId,
            createdAt: input.createdAt,
        };
        if (holder && !isNewerAnswerEntry(incoming, holder))
            return;
        this.holderByTarget.set(key, incoming);
    }
    /**
     * Hand the entry to `requestId` unconditionally, queuing a notice for whoever
     * held it. Only reached with an authoritative "this is the newest" answer.
     */
    takeEntry(input) {
        const key = questionnaireReplyTargetKey(input.target);
        const holder = this.holderByTarget.get(key);
        if (holder?.requestId === input.requestId)
            return {};
        this.holderByTarget.set(key, {
            requestId: input.requestId,
            createdAt: input.createdAt,
        });
        if (!holder)
            return {};
        this.queueNotice(key, holder.requestId);
        return { supersededRequestId: holder.requestId };
    }
    /**
     * What the questionnaire service says about this ask's reply target.
     *
     * `'self'` / `'other'` are authoritative (the store's own order);
     * `'unknown'` means the port is absent, failed, or could not answer, and the
     * caller falls back to in-memory ordering.
     */
    async authoritativeLatest(requestId, port) {
        if (!port)
            return 'unknown';
        try {
            const latest = await port.findLatestQuestionnaireForRequest(requestId);
            if (!latest)
                return 'unknown';
            if (latest.requestId === requestId)
                return 'self';
            this.noteState(latest.state);
            return 'other';
        }
        catch (err) {
            logger.warn({ err, requestId }, 'Questionnaire answer entry latest-row lookup failed');
            return 'unknown';
        }
    }
    /**
     * Restart recovery: may this already-rendered ask reopen its IM answer entry?
     *
     * Stricter than {@link openForRender} on purpose, because recovery replays
     * rows whose message the user already has on screen and sends nothing:
     *
     *   1. The row must still be `pending` with NO recorded skip. An ask the user
     *      walked away from (a new message), answered, or that hit its TTL must not
     *      be reopened.
     *   2. Under `newest-only` (WeChat) the service must confirm this row is the
     *      NEWEST for its reply target in ANY status, so a newer row that was
     *      answered, expired or skipped blocks an older pending row from
     *      inheriting the entry — recovery never walks backwards to an older ask.
     *      Under `per-questionnaire` (Feishu / Telegram) the click names its own
     *      questionnaire, so no ordering applies: every still-answerable row of
     *      the target reopens, which is exactly the set that was answerable from
     *      IM before the restart.
     *   3. Nothing is displaced and NO notice is owed: recovery sends no message,
     *      so it must not queue a "you can still answer this on desktop" line.
     *
     * With no port (or a row it cannot answer for) there is no proof of either
     * fact, so it refuses: leaving a row desktop-only is better than reopening an
     * entry for an ask the user cannot see.
     */
    async restoreForRecovery(input) {
        // An entry this process revoked never comes back, whatever the row says.
        if (this.revoked.has(input.requestId)) {
            return { kind: 'denied', reason: 'revoked' };
        }
        const facts = await this.readFacts(input.requestId, input.port);
        if (!facts)
            return { kind: 'denied', reason: 'not-latest' };
        if (facts.state.status !== 'pending' || facts.state.dismissedAt !== undefined) {
            return { kind: 'denied', reason: 'already-settled' };
        }
        if (input.policy === 'per-questionnaire') {
            this.holdNewestEntry(input);
            return { kind: 'granted' };
        }
        if ((await this.authoritativeLatest(input.requestId, input.port)) !== 'self') {
            return { kind: 'denied', reason: 'not-latest' };
        }
        this.holdEntrySilently(input);
        return { kind: 'granted' };
    }
    /**
     * Take the entry unconditionally WITHOUT owing anyone a notice. Only reached
     * from recovery, which sends no message and therefore owes no line.
     */
    holdEntrySilently(input) {
        this.holderByTarget.set(questionnaireReplyTargetKey(input.target), {
            requestId: input.requestId,
            createdAt: input.createdAt,
        });
    }
    /** Does this questionnaire currently hold the IM answer entry for its target? */
    holds(input) {
        return (this.holderByTarget.get(questionnaireReplyTargetKey(input.target))?.requestId ===
            input.requestId);
    }
    entryHolder(target) {
        const holder = this.holderByTarget.get(questionnaireReplyTargetKey(target));
        return holder ? { requestId: holder.requestId, createdAt: holder.createdAt } : undefined;
    }
    /**
     * Close the entry because the row reached a terminal state (answered,
     * expired, or a settled IM submit). Silent: nothing is owed to the user.
     */
    release(input) {
        const key = questionnaireReplyTargetKey(input.target);
        if (this.holderByTarget.get(key)?.requestId === input.requestId) {
            this.holderByTarget.delete(key);
        }
        this.collect(input.requestId);
    }
    /**
     * The entry was taken away while the row stays answerable — a newer
     * questionnaire replaced it, or the user sent an ordinary new message and
     * the numbered-reply capture was revoked. Owes one notice.
     */
    markEntryLost(input) {
        const key = questionnaireReplyTargetKey(input.target);
        if (this.holderByTarget.get(key)?.requestId === input.requestId) {
            this.holderByTarget.delete(key);
        }
        this.queueNotice(key, input.requestId);
        // The notice is consumed once delivered; the revocation itself must not be.
        this.revoked.add(input.requestId);
        // A row already known to be finished queues nothing, so this may be the
        // moment it stops being referenced at all.
        this.collect(input.requestId);
    }
    /**
     * Mirror a committed state so the notice queue stops promising an answer for
     * a row that is finished. A v2 skip keeps `status: 'pending'` and only sets
     * `dismissedAt`, so it stays in the queue — the row really is still
     * answerable.
     *
     * Only rows this layer already knows are mirrored. A pure Desktop
     * questionnaire never opened an IM entry and owes no notice, so its committed
     * states must not accumulate here — that is what kept `settled` growing with
     * every questionnaire the process ever saw.
     */
    noteState(state) {
        // A finished row is refused on its own facts, so the record must not outlive it.
        if (isSettledStatus(state.status))
            this.revoked.delete(state.requestId);
        if (!this.knows(state.requestId))
            return;
        this.mirror(state);
    }
    /**
     * Does this layer have an entry record for the row — a claim / hold, an owed
     * notice, a reservation, or a state it already mirrored?
     */
    knows(requestId) {
        if (this.settled.has(requestId) || this.stateByRequest.has(requestId))
            return true;
        return this.isReferenced(requestId);
    }
    /** Is the row still named by a holder, an owed notice or a reservation? */
    isReferenced(requestId) {
        for (const holder of this.holderByTarget.values()) {
            if (holder.requestId === requestId)
                return true;
        }
        for (const pending of this.noticeByTarget.values()) {
            if (pending.has(requestId))
                return true;
        }
        for (const reserved of this.reservedByTarget.values()) {
            if (reserved.has(requestId))
                return true;
        }
        return false;
    }
    mirror(state) {
        // Committed state only moves FORWARD (a row leaves `pending` once), so a
        // late `pending` projection — a render-time snapshot taken before the answer
        // landed, arriving after the state event — must never un-settle a row this
        // layer already saw answered or expired. Without this a replayed render
        // could reopen an entry the service had already closed.
        if (!isSettledStatus(state.status) && this.settled.has(state.requestId))
            return;
        this.stateByRequest.set(state.requestId, state);
        if (!isSettledStatus(state.status)) {
            this.settled.delete(state.requestId);
            return;
        }
        this.settled.add(state.requestId);
        for (const [key, pending] of this.noticeByTarget) {
            if (!pending.delete(state.requestId))
                continue;
            if (pending.size === 0)
                this.noticeByTarget.delete(key);
        }
        // A settled row must not stay reserved either, or an in-flight snapshot
        // could still commit it after it stopped being answerable.
        for (const [key, reserved] of this.reservedByTarget) {
            if (!reserved.delete(state.requestId))
                continue;
            if (reserved.size === 0)
                this.reservedByTarget.delete(key);
        }
        this.collect(state.requestId);
    }
    /**
     * Drop a terminal row's mirrored state once nothing references it any more.
     *
     * `settled` exists to stop a notice promising a finished row and to stop a
     * replayed render reopening a closed entry. Both are done the moment the row
     * holds no entry and owes no notice, and the persisted row stays
     * authoritative for every later event or click — a late one is classified
     * from that row (see {@link classifyQuestionnaireAnswerability}), never from
     * this mirror. Without the drop the set would grow with every questionnaire
     * the process ever rendered.
     */
    collect(requestId) {
        if (!this.settled.has(requestId))
            return;
        if (this.isReferenced(requestId))
            return;
        this.settled.delete(requestId);
        this.stateByRequest.delete(requestId);
    }
    /**
     * Snapshot the notice this send will carry, and RESERVE it.
     *
     * Reservation is what stops two concurrent sends for one reply target from
     * both carrying the same line. It is not consumption: the rows stay owed
     * until `commitLostEntryNotice` confirms this exact snapshot went out, or
     * `releaseLostEntryNotice` hands them back after a failure.
     */
    peekLostEntryNotice(target) {
        const key = questionnaireReplyTargetKey(target);
        const pending = this.noticeByTarget.get(key);
        if (!pending || pending.size === 0)
            return undefined;
        const reserved = this.reservedByTarget.get(key) ?? new Set();
        const requestIds = [...pending].filter((requestId) => !reserved.has(requestId));
        if (requestIds.length === 0)
            return undefined;
        for (const requestId of requestIds)
            reserved.add(requestId);
        this.reservedByTarget.set(key, reserved);
        return { requestIds };
    }
    /**
     * Confirm that an outbound carrying exactly `requestIds` went out.
     *
     * Only the snapshot is consumed. Anything queued after it — a row that lost
     * its entry while this message was in flight — stays owed for the next send.
     */
    commitLostEntryNotice(target, requestIds) {
        const key = questionnaireReplyTargetKey(target);
        const pending = this.noticeByTarget.get(key);
        const reserved = this.reservedByTarget.get(key);
        for (const requestId of requestIds) {
            pending?.delete(requestId);
            reserved?.delete(requestId);
        }
        if (pending && pending.size === 0)
            this.noticeByTarget.delete(key);
        if (reserved && reserved.size === 0)
            this.reservedByTarget.delete(key);
    }
    /**
     * Hand a reserved snapshot back after a failed send, so the notice is not
     * lost and the next successful outbound still carries it.
     */
    releaseLostEntryNotice(target, requestIds) {
        const key = questionnaireReplyTargetKey(target);
        const reserved = this.reservedByTarget.get(key);
        if (!reserved)
            return;
        for (const requestId of requestIds)
            reserved.delete(requestId);
        if (reserved.size === 0)
            this.reservedByTarget.delete(key);
    }
    /** Drop every trace of one request (terminal state, session teardown). */
    forget(requestId) {
        this.settled.delete(requestId);
        this.revoked.delete(requestId);
        this.stateByRequest.delete(requestId);
        for (const [key, holder] of this.holderByTarget) {
            if (holder.requestId === requestId)
                this.holderByTarget.delete(key);
        }
        for (const [key, pending] of this.noticeByTarget) {
            if (!pending.delete(requestId))
                continue;
            if (pending.size === 0)
                this.noticeByTarget.delete(key);
        }
        for (const [key, reserved] of this.reservedByTarget) {
            if (!reserved.delete(requestId))
                continue;
            if (reserved.size === 0)
                this.reservedByTarget.delete(key);
        }
    }
    /**
     * Defence in depth for a displaced holder: confirm it is still answerable
     * before its one-time notice is owed.
     *
     * A committed `questionnaire.state` normally settles the row through
     * `noteState` long before it is displaced, but that projection is
     * best-effort: a restart between the answer and the projection, or an
     * adapter that could not apply it, leaves this layer believing the row is
     * still pending. The questionnaire service stays authoritative, so the
     * displaced row is read back through the SAME port every other read here
     * uses — a row the service reports as finished owes no notice, and
     * `noteState` also retracts a notice this claim already queued for it.
     *
     * Best-effort by contract: no port, a failed read, or a row the port
     * cannot answer for keeps the existing behaviour (the notice stays owed).
     */
    async reconcileSupersededState(requestId, port) {
        if (!port)
            return;
        try {
            const facts = await port.getQuestionnaireFacts(requestId);
            // Nothing to judge (row already gone, or the port cannot answer):
            // leave whatever the in-memory decision queued.
            if (!facts)
                return;
            this.noteState(facts.state);
        }
        catch (err) {
            logger.warn({ err, requestId }, 'Questionnaire superseded-row state reconcile failed');
        }
    }
    /**
     * Does the service consider some other row newer for this ask's reply target?
     *
     * The service owns the persisted order (`created_at` + rowid), so its answer
     * is authoritative — including for two rows created in the same millisecond,
     * which this layer cannot order on its own.
     */
    queueNotice(key, requestId) {
        // A finished row cannot be promised as "still answerable on desktop", so a
        // real TTL expiry never produces this notice.
        if (this.settled.has(requestId))
            return;
        const pending = this.noticeByTarget.get(key) ?? new Set();
        pending.add(requestId);
        this.noticeByTarget.set(key, pending);
    }
}
/**
 * Build the shared gate over ONE answer-entry registry.
 *
 * Supersede timing: a questionnaire settles which older ask it displaces
 * BEFORE it is sent, not after. Registering the displacement only once the card
 * had landed meant the notice the displacement owed could not ride the message
 * that caused it — it waited for the next outbound, and on a chat that only
 * ever receives questionnaires, for the one after that.
 *
 * A send that then FAILS does not roll the entry back. The newer row exists in
 * the questionnaire store whether or not its IM message was delivered, so on a
 * `newest-only` platform (WeChat) "IM answers only the newest ask of a reply
 * target" still holds: the older ask must not regain the entry, and its notice
 * stays owed (released, not consumed) for the next successful outbound.
 *
 * Feishu and Telegram run `per-questionnaire` (see
 * {@link questionnaireAnswerEntryPolicyFor}), so their renders displace nothing
 * and this gate simply finds nothing owed for them. The mechanism is unchanged.
 */
export function createLostEntryNoticeGate(input) {
    const { answerEntries, port, nowMs } = input;
    return {
        async reserve(scope) {
            const target = questionnaireReplyTargetOf(scope.ctx);
            if (scope.questionnaire) {
                await answerEntries.openForRender({
                    target,
                    requestId: scope.questionnaire.id,
                    createdAt: resolveQuestionnaireCreatedAt(scope.questionnaire, nowMs()),
                    // Only WeChat can displace an entry, so only WeChat can owe a notice;
                    // on Feishu / Telegram this keeps the holder bookkeeping current and
                    // leaves the notice queue untouched.
                    policy: questionnaireAnswerEntryPolicyFor(scope.ctx.platform),
                    ...(port ? { port } : {}),
                });
            }
            const notice = answerEntries.peekLostEntryNotice(target);
            if (!notice)
                return undefined;
            return {
                target,
                requestIds: notice.requestIds,
                text: lostImAnswerEntryNoticeText(),
            };
        },
        commit(reserved) {
            answerEntries.commitLostEntryNotice(reserved.target, reserved.requestIds);
        },
        release(reserved) {
            answerEntries.releaseLostEntryNotice(reserved.target, reserved.requestIds);
        },
    };
}
/**
 * Strictly-newer by `createdAt`; a tie keeps the incumbent.
 *
 * Two rows created in the same millisecond have no order this layer can know:
 * the questionnaire service owns the persisted `created_at` + rowid ordering and
 * is consulted through `findLatestQuestionnaireForRequest` BEFORE this fallback
 * runs. Inventing a tie-break here (comparing requestIds, say) would let an
 * in-memory guess override the latest the service already confirmed, so a tie
 * simply does not displace the current holder.
 */
function isNewerAnswerEntry(candidate, holder) {
    return candidate.createdAt > holder.createdAt;
}
function isSettledStatus(status) {
    return (status === 'answered' ||
        status === 'expired' ||
        status === 'superseded' ||
        status === 'dismissed');
}
// ---------------------------------------------------------------------------
// Typing pause while a sync questionnaire waits (WeChat / Telegram)
// ---------------------------------------------------------------------------
/**
 * Should rendering this ask take the chat's typing indicator down?
 *
 * Only a sync ask that is still waiting. A sync `ask_user` call keeps the Turn
 * alive until the user answers, so the turn-scoped typing refresh would push
 * "typing" every few seconds for the whole wait — which reads as "the assistant
 * is still working" and stops the user from answering. An async ask returns
 * immediately and the Turn really is working, so its indicator must stay.
 *
 * `syncWaiting` is a live projection and missing means UNKNOWN, not `false`;
 * only an explicit `false` proves the wait is already over.
 */
function shouldPauseTypingForQuestionnaire(ask) {
    return ask.responseMode === 'sync' && ask.syncWaiting !== false;
}
/**
 * What one committed `questionnaire.state` means for the pause this ask holds.
 *
 * Every way a wait can end resumes the indicator, because the Turn outlives all
 * of them: an answer (from this IM, another IM, desktop, or the Goal automatic
 * selection) hands the model what it was waiting for, and a wait that ended
 * WITHOUT an answer — `syncWaiting: false`, or a recorded skip — returns
 * "continue as if it is unanswered" / "handle the new message" from the
 * `ask_user` call, so the Turn keeps working either way. Typing is armed once
 * per Turn (`ChannelTurnLifecycle.beforeExecution`), so a pause that is only
 * dropped here would leave the rest of the Turn silent.
 *
 * {@link ChannelTypingGate.resumeWait} still no-ops unless the chat's Turn is
 * running, so a Turn that really is ending (a queued new message) types again
 * only until `notifyTurnEnd` stops it. Everything else is still waiting, so
 * the pause stays.
 */
function typingPauseUpdateForState(state) {
    if (state.status === 'answered')
        return { reason: 'questionnaire_answered' };
    if (state.syncWaiting === false)
        return { reason: 'sync_wait_finished' };
    if (state.dismissedAt !== undefined)
        return { reason: 'questionnaire_dismissed' };
    return undefined;
}
/** iLink typing clears after ~4 s and a Telegram chat action after ~5 s. */
const TYPING_REFRESH_MS = 4000;
/**
 * Owns one adapter's typing indicator: the refresh timer, and the chats a
 * waiting sync questionnaire holds silent.
 *
 * Shared by WeChat and Telegram for the same reason the answer entry is shared:
 * "may this chat type right now" must not drift between the two platforms.
 *
 * Deliberate properties:
 *
 *   - **Waits are tracked per requestId, never as one flag.** A chat can hold
 *     several waiting sync asks at once and the indicator may only come back
 *     once the LAST of them is done; a single boolean would let one ask resume
 *     typing while another still waits.
 *   - **A pause survives a re-announced Turn start.** `notifyTurnStart` can fire
 *     again for a Turn that is already running (another path re-driving the
 *     lifecycle); while an ask waits, that call must not re-arm the refresh.
 *   - **Only a running Turn is resumed.** A pause is lifted for a Turn that
 *     {@link ChannelTypingGate.noteTurnStart} announced and
 *     {@link ChannelTypingGate.noteTurnEnd} has not closed; everything else only
 *     drops the record, so the next Turn starts clean.
 *   - **Nothing here talks to a platform.** It owns the timer and the decision;
 *     the adapter injects the push / cancel edges.
 */
export class ChannelTypingGate {
    io;
    timers = new Map();
    waitersByChat = new Map();
    chatByRequest = new Map();
    runningTurnChats = new Set();
    constructor(io) {
        this.io = io;
    }
    /** Refresh timers currently armed (adapter shutdown logging). */
    get armedTimerCount() {
        return this.timers.size;
    }
    /**
     * A Turn started — or an already-running one was announced again. Arms the
     * refresh unless a waiting ask holds this chat silent.
     */
    noteTurnStart(chatId) {
        if (!chatId)
            return;
        this.runningTurnChats.add(chatId);
        if (this.isPaused(chatId)) {
            logger.info({ chatId, reason: 'sync_questionnaire_waiting' }, 'Channel typing start suppressed while a sync questionnaire waits');
            return;
        }
        this.arm(chatId, 'initial');
    }
    /** The Turn ended: refresh off, cancel pushed, and no pause outlives it. */
    async noteTurnEnd(chatId) {
        this.runningTurnChats.delete(chatId);
        const waiters = this.waitersByChat.get(chatId);
        if (waiters) {
            for (const requestId of waiters)
                this.chatByRequest.delete(requestId);
            this.waitersByChat.delete(chatId);
        }
        await this.stop(chatId);
    }
    /** True while at least one waiting sync ask holds this chat silent. */
    isPaused(chatId) {
        return (this.waitersByChat.get(chatId)?.size ?? 0) > 0;
    }
    /**
     * A just-rendered ask holds the chat silent while it waits for the user.
     * Async asks and waits that already ended are no-ops.
     *
     * A chat with no running Turn registers nothing. There is no indicator to
     * take down, and a pause recorded here would suppress the NEXT Turn's typing
     * for its whole run — `noteTurnStart` only checks whether a pause exists, and
     * nothing would be left to lift it.
     *
     * Callers register BEFORE the questionnaire is sent, so an answer or a Stop
     * that lands mid-send finds the pause; a send that fails must undo it with
     * {@link ChannelTypingGate.resumeWait}.
     */
    async pauseForRenderedAsk(input) {
        if (!input.chatId || !input.requestId)
            return;
        if (!shouldPauseTypingForQuestionnaire(input.ask))
            return;
        if (!this.runningTurnChats.has(input.chatId)) {
            logger.info({ chatId: input.chatId, requestId: input.requestId, reason: 'no_running_turn' }, 'Channel typing pause not registered: no Turn is running for this chat');
            return;
        }
        const previousChat = this.chatByRequest.get(input.requestId);
        if (previousChat && previousChat !== input.chatId) {
            // A requestId belongs to one chat; a re-render elsewhere must not leave
            // the first chat paused forever.
            this.drop(previousChat, input.requestId);
        }
        const waiters = this.waitersByChat.get(input.chatId) ?? new Set();
        const firstWaiter = waiters.size === 0;
        if (!waiters.has(input.requestId)) {
            waiters.add(input.requestId);
            logger.info({
                chatId: input.chatId,
                requestId: input.requestId,
                reason: 'sync_questionnaire_rendered',
                waitingCount: waiters.size,
            }, 'Channel typing paused while a sync questionnaire waits');
        }
        this.waitersByChat.set(input.chatId, waiters);
        this.chatByRequest.set(input.requestId, input.chatId);
        // Only the ask that took the chat from typing to silent has something to
        // stop; a second waiting ask of the same chat finds it already stopped.
        if (!firstWaiter)
            return;
        await this.stop(input.chatId);
    }
    /**
     * Register the pause, run the questionnaire send, and lift the pause again if
     * the send fails.
     *
     * Every questionnaire send path needs exactly this order, and for the same two
     * reasons: the pause is registered BEFORE the send, so an answer or a Stop
     * that lands while the message is still in flight finds it (a pause recorded
     * after the send would outlive an ask the user never saw); and a send that
     * fails must undo it, because an ask that never reached the chat may not keep
     * the Turn silent. Telegram's two paths and WeChat's one all use this.
     */
    async sendWithPausedTyping(input) {
        await this.pauseForRenderedAsk({
            chatId: input.chatId,
            requestId: input.requestId,
            ask: input.ask,
        });
        try {
            return await input.send();
        }
        catch (err) {
            this.resumeWait({ requestId: input.requestId, reason: 'questionnaire_send_failed' });
            throw err;
        }
    }
    /**
     * The wait for one ask ended while its Turn keeps running: type again.
     *
     * No-op unless this was the chat's last waiter AND its Turn is still running,
     * so a sibling ask that still waits keeps the chat silent.
     */
    resumeWait(input) {
        const chatId = this.chatByRequest.get(input.requestId);
        if (!chatId)
            return;
        const remaining = this.drop(chatId, input.requestId);
        const turnRunning = this.runningTurnChats.has(chatId);
        logger.info({
            chatId,
            requestId: input.requestId,
            reason: input.reason,
            remainingWaiters: remaining,
            turnRunning,
        }, 'Channel typing pause lifted for a settled sync questionnaire');
        if (remaining > 0 || !turnRunning)
            return;
        this.arm(chatId, 'initial');
    }
    /** Project one committed `questionnaire.state` onto the pause this ask holds. */
    projectQuestionnaireState(state) {
        const update = typingPauseUpdateForState(state);
        if (!update)
            return;
        this.resumeWait({ requestId: state.requestId, reason: update.reason });
    }
    /** Forget every timer and pause (adapter shutdown / re-bind). */
    reset() {
        for (const timer of this.timers.values())
            clearInterval(timer);
        this.timers.clear();
        this.waitersByChat.clear();
        this.chatByRequest.clear();
        this.runningTurnChats.clear();
    }
    arm(chatId, phase) {
        this.io.push(chatId, phase);
        if (this.timers.has(chatId))
            return;
        const timer = setInterval(() => this.io.push(chatId, 'refresh'), TYPING_REFRESH_MS);
        if (typeof timer.unref === 'function')
            timer.unref();
        this.timers.set(chatId, timer);
    }
    async stop(chatId) {
        const timer = this.timers.get(chatId);
        if (timer) {
            clearInterval(timer);
            this.timers.delete(chatId);
        }
        if (!this.io.cancel)
            return;
        await this.io.cancel(chatId);
    }
    /** @returns how many asks still wait in the chat. */
    drop(chatId, requestId) {
        this.chatByRequest.delete(requestId);
        const waiters = this.waitersByChat.get(chatId);
        if (!waiters)
            return 0;
        waiters.delete(requestId);
        if (waiters.size === 0)
            this.waitersByChat.delete(chatId);
        return waiters.size;
    }
}
//# sourceMappingURL=questionnaire-answer-entry.js.map