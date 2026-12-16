import { readFileSync } from "node:fs";
export function readDevRuntimeRevision(file, reportUnavailable) {
    let revision;
    try {
        revision = readFileSync(file, 'utf8').trim();
    }
    catch (error) {
        reportUnavailable?.(error.code ?? 'UNKNOWN');
        return undefined;
    }
    if (!revision)
        reportUnavailable?.('EMPTY');
    return revision || undefined;
}
/** The revision inherited at fork also catches edits made during bootstrap. */
export function watchDevRuntimeRevision(tryDrain, requestRestart, reportUnavailable) {
    const file = process.env.MAVIS_DEV_RUNTIME_REVISION_FILE;
    const loaded = process.env.MAVIS_DEV_RUNTIME_LOADED_REVISION;
    if (!file)
        return;
    // If the fork missed its initial revision, reload once a completed build is readable.
    let drained = false;
    let reportedUnavailable = false;
    const timer = setInterval(() => {
        if (!drained) {
            const current = readDevRuntimeRevision(file, (code) => {
                if (reportedUnavailable)
                    return;
                reportedUnavailable = true;
                reportUnavailable(code);
            });
            if (!current)
                return;
            reportedUnavailable = false;
            if (current === 'building' || current === loaded || !tryDrain())
                return;
            drained = true;
        }
        try {
            requestRestart();
            clearInterval(timer);
        }
        catch {
            // Admission is closed. Retry the notification even if another build starts.
        }
    }, 500);
    timer.unref();
    return () => clearInterval(timer);
}
