import { logger } from '@mavis/shared/local-runtime-logging/logger';
/**
 * How long an account stays silent after its stored policy was found unusable.
 *
 * The window matches the natural-day quota: the daily quota resets on the day
 * boundary, so a recovered account never receives more than one day's worth of
 * recommendations, and an unusable policy can never silence an account for
 * good. After the window the account keeps working from the stored entries.
 */
const HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CANCELLED_REQUESTS = 128;
function historyReadable(policy) {
    return policy.entries.every((entry) => entry?.requestId && entry.sessionId && Number.isFinite(entry.exposedAt));
}
/**
 * Admits one suggestion.
 *
 * One session is recommended at most once: a rejected card keeps that session
 * closed, because the user already answered the question the card asked.
 */
export function checkSuggestionPolicy(state, request, now = Date.now()) {
    const { requestId, sessionId } = request;
    const policy = (state.suggestionPolicy ??= {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        entries: [],
    });
    if (policy.cancelledRequestIds?.includes(requestId))
        return refuse('cancelled', requestId, sessionId);
    const limit = checkNewSuggestionPolicy(policy, sessionId, now);
    if (limit === 'history_unusable')
        return refuse(limit, requestId, sessionId);
    // Retrying the same display request is idempotent: no new entry, no new count.
    const existing = policy.entries.find((entry) => entry?.requestId === requestId);
    if (existing) {
        if (existing.dismissedAt)
            return refuse('dismissed', requestId, sessionId);
        return { admitted: true, reason: 'admitted' };
    }
    if (limit)
        return refuse(limit, requestId, sessionId);
    return { admitted: true, reason: 'admitted' };
}
/** Checks every account and session condition for a new recommendation. */
export function checkNewSuggestionPolicy(policy, sessionId, now) {
    if (historyReadable(policy)) {
        policy.historyUnusableSince = undefined;
    }
    else {
        policy.historyUnusableSince ??= now;
        if (now - policy.historyUnusableSince < HISTORY_TTL_MS)
            return 'history_unusable';
    }
    if (frequencyLimited(policy, now))
        return 'frequency_limited';
    if (policy.entries.some((entry) => entry?.sessionId === sessionId))
        return 'session_suggested';
    return undefined;
}
export function admitSuggestion(state, request, now = Date.now()) {
    const result = checkSuggestionPolicy(state, request, now);
    const entries = state.suggestionPolicy?.entries;
    if (result.admitted &&
        entries &&
        !entries.some((entry) => entry?.requestId === request.requestId)) {
        entries.push({ ...request, exposedAt: now });
        const policy = state.suggestionPolicy;
        if (policy?.generated)
            policy.generated = policy.generated.filter((entry) => entry.sessionId !== request.sessionId);
    }
    return result;
}
function frequencyLimited(policy, now) {
    if (!policy.entries.length)
        return false;
    if (policy.entries.some((entry) => Number.isFinite(entry?.exposedAt) && now - entry.exposedAt < 2 * 60 * 60 * 1000))
        return true;
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: policy.timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
    const day = (time) => typeof time === 'number' && Number.isFinite(time) ? formatter.format(time) : undefined;
    const today = day(now);
    // A damaged entry carries no usable time, so it counts neither against the daily
    // quota nor against the interval; the damaged history is what fail-closed handles.
    const exposed = policy.entries.filter((entry) => day(entry?.exposedAt) === today);
    const dismissed = policy.entries.filter((entry) => entry?.dismissedAt && day(entry.dismissedAt) === today);
    return exposed.length >= 3 || dismissed.length >= 3;
}
export function dismissSuggestion(state, requestId, now = Date.now()) {
    const entry = state.suggestionPolicy?.entries.find((item) => item?.requestId === requestId);
    if (entry && !entry.dismissedAt)
        entry.dismissedAt = now;
}
/** Recent cancellations stay terminal, including one that arrives before admission. */
export function cancelSuggestion(state, requestId) {
    const policy = (state.suggestionPolicy ??= {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        entries: [],
    });
    const cancelled = (policy.cancelledRequestIds ??= []);
    const previous = cancelled.indexOf(requestId);
    if (previous >= 0)
        cancelled.splice(previous, 1);
    cancelled.push(requestId);
    if (cancelled.length > MAX_CANCELLED_REQUESTS)
        cancelled.splice(0, cancelled.length - MAX_CANCELLED_REQUESTS);
    // A recorded exposure still counts if its background review is cancelled.
    const entry = policy.entries.find((item) => item?.requestId === requestId);
    if (entry)
        entry.invalidated = true;
}
/** The online cases separate "rate limited", "rejected by the user" and "skipped". */
function refuse(reason, requestId, sessionId) {
    logger.info({ event: 'miniapp_suggestion_rejected', reason, requestId, sessionId }, 'Mini App suggestion was not shown');
    return { admitted: false, reason };
}
//# sourceMappingURL=suggestion-policy.js.map