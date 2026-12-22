const BYPASS_ALLOW_REASON = 'Allowed under bypassPermissions ("始终允许"): per-call review was waived by the user.';
export function applyAskGate(verdict, mode) {
    if (mode !== 'bypassPermissions')
        return verdict;
    if (verdict.behavior !== 'ask')
        return verdict;
    return {
        behavior: 'allow',
        reason: BYPASS_ALLOW_REASON,
        ...(verdict.rewrittenInput ? { rewrittenInput: verdict.rewrittenInput } : {}),
    };
}
//# sourceMappingURL=ask-gate.js.map