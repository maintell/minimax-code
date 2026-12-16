export const ACCOUNT_HOLD_STATUS_PATH = '/minimax-cloud/api/v1/user/account-hold';
export const ACCOUNT_HOLD_QUERY_TIMEOUT_MS = 3_000;
export const ACCOUNT_APPEAL_PATH = '/account/appeal';
/** An unknown status or a business error is not a confirmation of a hold. Times are Unix ms. */
export function readAccountHoldStatusAnswer(body) {
    if (!isRecord(body))
        return undefined;
    const code = isRecord(body.base_resp) ? body.base_resp.status_code : undefined;
    if (code !== undefined && readNumber(code) !== 0)
        return undefined;
    if (body.status === 'normal')
        return { onHold: false };
    if (body.status !== 'on_hold')
        return undefined;
    const startAt = readNumber(body.start_at);
    const endAt = readNumber(body.end_at);
    return {
        onHold: true,
        ...(startAt === undefined ? {} : { startAt }),
        ...(endAt === undefined ? {} : { endAt }),
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        if (Number.isFinite(parsed))
            return parsed;
    }
    return undefined;
}
//# sourceMappingURL=account-hold-status.js.map