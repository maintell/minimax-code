/** Missing/invalid remote values mean no override, not contentReviewEnabled=true. */
export function parseAccountHoldOverride(raw) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
        return {};
    const contentReviewEnabled = raw.content_review_enabled;
    return typeof contentReviewEnabled === 'boolean' ? { contentReviewEnabled } : {};
}
//# sourceMappingURL=account-hold-config.js.map