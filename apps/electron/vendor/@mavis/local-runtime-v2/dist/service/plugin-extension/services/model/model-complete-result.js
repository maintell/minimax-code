/** Why a model call did not answer: its own deadline, the caller's abort, else the provider. */
export function reasonOf(timedOut, aborted) {
    if (timedOut)
        return 'timeout';
    return aborted ? 'aborted' : 'provider-error';
}
export function usageOf(usage) {
    return usage ? { inputTokens: usage.input, outputTokens: usage.output } : undefined;
}
export function classify(result, timedOut, aborted) {
    const reason = reasonOf(timedOut, aborted || result.stopReason === 'aborted');
    if (reason !== 'provider-error' || result.stopReason === 'error') {
        return { isAnswered: false, reason };
    }
    const text = result.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('')
        .trim();
    return text === '' ? { isAnswered: false, reason: 'empty-reply' } : { isAnswered: true, text };
}
//# sourceMappingURL=model-complete-result.js.map