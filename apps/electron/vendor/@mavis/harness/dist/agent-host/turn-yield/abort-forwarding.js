export function forwardAbortSignals(sources) {
    const controller = new AbortController();
    const detachers = [];
    const release = () => {
        for (const detach of detachers.splice(0))
            detach();
    };
    for (const source of sources) {
        if (!source)
            continue;
        if (source.aborted) {
            // Same reason as `AbortSignal.any`: the first source that is already aborted.
            release();
            controller.abort(source.reason);
            break;
        }
        const onAbort = () => {
            release();
            controller.abort(source.reason);
        };
        source.addEventListener('abort', onAbort, { once: true });
        detachers.push(() => source.removeEventListener('abort', onAbort));
    }
    return { signal: controller.signal, release };
}
//# sourceMappingURL=abort-forwarding.js.map