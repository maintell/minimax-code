import { initializeMiniAppSuggestion, SuggestionQualityGate, REVIEW_NEEDS_TURN, admitSuggestion, checkSuggestionPolicy, cancelSuggestion, dismissSuggestion, } from '../../service/miniapp-suggestion/index.js';
import { hashFollowUps, MiniAppReviewHistory, } from './miniapp-review-history.js';
import { isMiniAppRecommendationSession } from './miniapp-creation-recommendation.js';
const unavailable = { ok: false, code: 'unavailable' };
/** Applies frequency limits before displaying the proposal and reviews its rules separately. */
export class MiniAppSuggestionApplication {
    options;
    store;
    history;
    gate = new SuggestionQualityGate();
    reviews = new Map();
    activeAccountId;
    closed = false;
    constructor(options) {
        this.options = options;
        this.store = initializeMiniAppSuggestion(options.db, options.deployment);
        this.history = new MiniAppReviewHistory(options.messages);
    }
    async request(accountId, command) {
        if (this.closed)
            return { ok: false, code: 'unavailable' };
        this.setActiveAccount(accountId);
        const key = JSON.stringify([accountId, command.requestId]);
        if (command.action === 'suggestion-cancel') {
            this.cancelReviews(key);
            this.gate.cancel(accountId, command.requestId);
            await this.store.transaction(accountId, async (state) => cancelSuggestion(state, command.requestId));
            return { ok: true };
        }
        if (command.action === 'suggestion-dismiss') {
            this.cancelReviews(key);
            this.gate.cancel(accountId, command.requestId);
            await this.store.transaction(accountId, async (state) => dismissSuggestion(state, command.requestId));
            return { ok: true };
        }
        const controller = new AbortController();
        const reviews = this.reviews.get(key) ?? new Set();
        reviews.add(controller);
        this.reviews.set(key, reviews);
        try {
            return await this.review({ accountId, command, signal: controller.signal });
        }
        finally {
            reviews.delete(controller);
            if (!reviews.size && this.reviews.get(key) === reviews)
                this.reviews.delete(key);
        }
    }
    setActiveAccount(accountId) {
        if (this.activeAccountId === accountId)
            return;
        this.activeAccountId = accountId;
        this.cancelReviews();
    }
    cancelReviews(key) {
        const reviews = key === undefined ? this.reviews.values() : [this.reviews.get(key) ?? []];
        for (const group of reviews)
            for (const review of group)
                review.abort();
    }
    async review(attempt) {
        const { accountId, command, signal } = attempt;
        const { requestId, sessionId, sourceMessageId } = command;
        const quality = this.options.quality;
        if (!quality || !(await this.eligible(sessionId)))
            return this.admission(requestId, false);
        const policy = await this.checkPolicy(accountId, command);
        if (!policy.allowed)
            return this.admission(requestId, false);
        if (!policy.entry && !(await quality.ready(sessionId, sourceMessageId, signal)))
            return unavailable;
        const source = await this.readReviewSource(command, signal);
        if (source === undefined)
            return unavailable;
        if (!source || this.hasConflict(quality, source, policy.entry))
            return this.admission(requestId, false);
        if (command.prepareOnly) {
            const exposure = await this.checkPolicy(accountId, command, { source, signal });
            return this.admission(requestId, exposure.allowed);
        }
        return this.completeReview(attempt, quality, source, policy.entry);
    }
    async readReviewSource(command, signal) {
        if (signal.aborted)
            return undefined;
        const source = await this.history.read(command.sessionId, command.sourceMessageId);
        return signal.aborted ? undefined : source;
    }
    async checkPolicy(accountId, command, prepared) {
        const { requestId, sessionId, sourceMessageId } = command;
        return this.store.transaction(accountId, async (state) => {
            const entry = state.suggestionPolicy?.entries.find((row) => row?.requestId === requestId);
            if (entry && !matchesReviewCommand(entry, command))
                return { entry, allowed: false };
            if (!prepared)
                return { entry, allowed: checkSuggestionPolicy(state, command).admitted };
            if (prepared.signal.aborted)
                return { entry, allowed: false };
            const { admitted: allowed } = admitSuggestion(state, {
                requestId,
                sessionId,
                sourceMessageId,
            });
            const admitted = allowed
                ? state.suggestionPolicy?.entries.find((row) => row?.requestId === requestId)
                : undefined;
            if (admitted)
                admitted.preparedRevision ??= prepared.source.revision;
            return { entry, allowed };
        });
    }
    hasConflict(quality, source, entry) {
        return ((!entry && source.legacyTag) ||
            quality.hasConflict(source.material) ||
            !matchesOriginalReview(source, entry));
    }
    async completeReview(attempt, quality, source, entry) {
        const { accountId, command, signal } = attempt;
        const { requestId, sessionId, sourceMessageId } = command;
        const reviewed = entry?.sourceRevision ??
            (await this.gate.review({
                accountId,
                requestId,
                sessionId,
                messageId: sourceMessageId,
                readSource: async () => ({
                    revision: source.revision,
                    review: (gateSignal) => quality.review(sessionId, sourceMessageId, source.material, AbortSignal.any([signal, gateSignal])),
                }),
            }));
        if (reviewed === undefined || signal.aborted)
            return unavailable;
        if (reviewed === REVIEW_NEEDS_TURN)
            return { ok: false, code: 'review_needs_turn' };
        if (reviewed !== source.revision)
            return this.admission(requestId, false);
        const verdict = await this.reviewLaterMessages(attempt, quality, source, entry);
        if (signal.aborted || verdict === 'unavailable')
            return unavailable;
        if (verdict === 'needs_turn')
            return { ok: false, code: 'review_needs_turn' };
        return this.recordReview(attempt, source, verdict);
    }
    async reviewLaterMessages({ command: { sessionId, sourceMessageId }, signal }, quality, current, entry) {
        if (!current.followUps.length || entry?.reviewedRevision === current.followUpRevision)
            return 'same';
        const count = entry?.reviewedFollowUpCount ?? 0;
        const reviewedPrefix = current.followUps.slice(0, count);
        const followUps = count && hashFollowUps(reviewedPrefix) === entry?.reviewedRevision
            ? current.followUps.slice(count)
            : current.followUps;
        return quality.reviewRuleChanges(sessionId, sourceMessageId, { material: current.material, followUps }, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
    }
    async recordReview({ accountId, command, signal }, source, verdict) {
        const { requestId, sessionId, sourceMessageId } = command;
        if (!source.isCurrent) {
            const latest = await this.history.read(sessionId, sourceMessageId);
            if (latest?.revision !== source.revision ||
                latest.followUpRevision !== source.followUpRevision)
                return unavailable;
        }
        const canCommit = () => !signal.aborted && source.isCurrent?.() !== false;
        return this.store.transaction(accountId, async (state) => {
            if (!canCommit())
                return unavailable;
            const previous = state.suggestionPolicy?.entries.find((entry) => entry?.requestId === requestId);
            if (previous?.invalidated || previous?.dismissedAt)
                return this.admission(requestId, false);
            if (verdict === 'changed') {
                if (previous)
                    previous.invalidated = true;
                return this.admission(requestId, false);
            }
            if (!previous && !this.gate.isActive(accountId, requestId))
                return unavailable;
            const admitted = admitSuggestion(state, { requestId, sessionId, sourceMessageId }).admitted;
            const entry = state.suggestionPolicy?.entries.find((row) => row?.requestId === requestId);
            if (admitted && entry) {
                entry.sourceRevision = source.revision;
                entry.reviewedRevision = source.followUpRevision;
                entry.reviewedFollowUpCount = source.followUps.length;
            }
            return this.admission(requestId, admitted);
        });
    }
    admission(requestId, admitted) {
        return { ok: true, suggestion: { requestId, admitted } };
    }
    async eligible(sessionId) {
        return isMiniAppRecommendationSession(await this.options.sessions.get(sessionId));
    }
    /** Resolves an admitted chat card to its original, Runtime-owned evidence. */
    async referenceForCreation(accountId, sessionId, requestId) {
        const entry = await this.store.getEntry(accountId, requestId);
        if (!entry)
            return undefined;
        const { sourceMessageId } = entry;
        if (!sourceMessageId || entry.sessionId !== sessionId || entry.invalidated || entry.dismissedAt)
            throw new Error('source_empty');
        const source = await this.history.read(sessionId, sourceMessageId);
        if (source === undefined)
            throw new Error('unavailable');
        if (!source || !matchesOriginalReview(source, entry))
            throw new Error('source_empty');
        return source.authoringReference;
    }
    async close() {
        this.closed = true;
        this.cancelReviews();
        this.history.close();
        await this.gate.close();
    }
}
function matchesReviewCommand(entry, command) {
    return (!entry.invalidated &&
        entry.sessionId === command.sessionId &&
        entry.sourceMessageId === command.sourceMessageId);
}
function matchesOriginalReview(source, entry) {
    const revision = entry?.sourceRevision ?? entry?.preparedRevision;
    return revision === undefined || source.revision === revision;
}
//# sourceMappingURL=miniapp-suggestion-application.js.map