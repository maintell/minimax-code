/**
 * Renderer health check after the system resumes from sleep.
 *
 * The check pings the renderer and treats no answer within `timeoutMs` (or a
 * failed ping) as a failure, exactly like before. Every resume reports one
 * verdict (`ok` / `timeout` / `ping_error`) the moment it is reached, so quitting
 * or relaunching during recovery cannot drop it. A renderer that answers within
 * `lateResponseWindowMs` after a timeout adds one `late_response`, which is not
 * a verdict and only tells slow renderers from dead ones.
 */

export let RESUME_HEALTH_TIMEOUT_MS = 8000;
export let RESUME_HEALTH_LATE_RESPONSE_WINDOW_MS = 60000;
export function runResumeHealthCheck(dependencies) {
    const timeoutMs = dependencies.timeoutMs ?? RESUME_HEALTH_TIMEOUT_MS;
    const lateResponseWindowMs = dependencies.lateResponseWindowMs ?? RESUME_HEALTH_LATE_RESPONSE_WINDOW_MS;
    const startedAtMs = dependencies.now();
    let settled = false;
    let timedOut = false;
    const observe = (observation) => {
        try {
            dependencies.observe(observation);
        }
        catch {
            // Observability must never affect resume recovery.
        }
    };
    const elapsedMs = () => Math.max(0, dependencies.now() - startedAtMs);
    const healthTimeout = dependencies.setTimeout(() => {
        if (settled)
            return;
        settled = true;
        timedOut = true;
        observe({ outcome: 'timeout' });
        dependencies.onFailure('[Power] Renderer unresponsive after resume');
    }, timeoutMs);
    let ping;
    try {
        ping = dependencies.ping();
    }
    catch (error) {
        ping = Promise.reject(error);
    }
    void ping.then(() => {
        const responseMs = elapsedMs();
        if (timedOut) {
            if (responseMs <= timeoutMs + lateResponseWindowMs) {
                observe({ outcome: 'late_response', responseMs });
            }
            return;
        }
        if (settled)
            return;
        settled = true;
        dependencies.clearTimeout(healthTimeout);
        observe({ outcome: 'ok', responseMs });
        dependencies.onHealthy();
    }, () => {
        if (settled)
            return;
        settled = true;
        dependencies.clearTimeout(healthTimeout);
        observe({ outcome: 'ping_error' });
        dependencies.onFailure('[Power] Renderer ping failed after resume');
    });
}
