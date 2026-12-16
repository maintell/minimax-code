/**
 * Renderer health check after the system resumes from sleep.
 *
 * The check pings the renderer and treats no answer within `timeoutMs` (or a
 * failed ping) as a failure. Every completed check reports one verdict (`ok` /
 * `timeout` / `ping_error`) the moment it is reached, so quitting or relaunching
 * during recovery cannot drop it. A renderer that answers within
 * `lateResponseWindowMs` after a timeout adds one `late_response`, which is not
 * a verdict and only tells slow renderers from dead ones.
 *
 * Checks cancelled because the system re-suspended, locked the screen, hid the
 * window, or started a main-frame navigation do not report a verdict.
 */

export let RESUME_HEALTH_TIMEOUT_MS = 15000;
export let RESUME_HEALTH_LATE_RESPONSE_WINDOW_MS = 60000;
export function runResumeHealthCheck(dependencies) {
    const timeoutMs = dependencies.timeoutMs ?? RESUME_HEALTH_TIMEOUT_MS;
    const lateResponseWindowMs = dependencies.lateResponseWindowMs ?? RESUME_HEALTH_LATE_RESPONSE_WINDOW_MS;
    const startedAtMs = dependencies.now();
    let settled = false;
    let timedOut = false;
    let cancelled = false;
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
        if (settled || cancelled)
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
        if (cancelled)
            return;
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
        if (settled || cancelled)
            return;
        settled = true;
        dependencies.clearTimeout(healthTimeout);
        observe({ outcome: 'ping_error' });
        dependencies.onFailure('[Power] Renderer ping failed after resume');
    });
    return {
        cancel() {
            if (cancelled)
                return;
            cancelled = true;
            if (!settled) {
                settled = true;
                dependencies.clearTimeout(healthTimeout);
            }
        },
    };
}
/**
 * Coordinates sleep/resume health checks across Modern Standby dark wakes,
 * lock-screen transitions, hidden/minimized windows, and main-frame reloads.
 */
export function createPowerResumeHealthCoordinator(dependencies) {
    let screenLocked = false;
    let pendingResumeCheck = false;
    let activeCleanup;
    let waitingCleanup;
    const clearWaitingListeners = () => {
        const cleanup = waitingCleanup;
        waitingCleanup = undefined;
        cleanup?.();
    };
    const cancelActiveCheck = () => {
        const cleanup = activeCleanup;
        activeCleanup = undefined;
        cleanup?.();
    };
    const syncScreenLockStateFromSystem = () => {
        if (!dependencies.getSystemIdleState)
            return;
        try {
            const state = dependencies.getSystemIdleState();
            if (state === 'locked') {
                screenLocked = true;
            }
            else if (state === 'active' || state === 'idle') {
                screenLocked = false;
            }
        }
        catch {
            // Fall back to event-driven lock state when OS idle query is unavailable.
        }
    };
    const isWindowAlive = (window) => !window.isDestroyed() && !window.webContents.isDestroyed();
    const isWindowReadyForCheck = (window) => window.isVisible() && !window.isMinimized();
    const waitUntilWindowReady = (window, includeFocus) => {
        clearWaitingListeners();
        const onReadySignal = () => {
            clearWaitingListeners();
            tryRunPendingCheck();
        };
        const onGone = () => {
            clearWaitingListeners();
            pendingResumeCheck = false;
        };
        if (includeFocus) {
            window.on('focus', onReadySignal);
        }
        window.on('show', onReadySignal);
        window.on('restore', onReadySignal);
        window.on('closed', onGone);
        window.webContents.on('destroyed', onGone);
        waitingCleanup = () => {
            try {
                if (includeFocus) {
                    window.removeListener('focus', onReadySignal);
                }
                window.removeListener('show', onReadySignal);
                window.removeListener('restore', onReadySignal);
                window.removeListener('closed', onGone);
                window.webContents.removeListener('destroyed', onGone);
            }
            catch {
                // Window teardown may have already invalidated native listeners.
            }
        };
    };
    const tryRunPendingCheck = () => {
        if (!pendingResumeCheck)
            return;
        syncScreenLockStateFromSystem();
        if (screenLocked) {
            const window = dependencies.getWindow();
            if (window && isWindowAlive(window)) {
                waitUntilWindowReady(window, true);
            }
            return;
        }
        const window = dependencies.getWindow();
        if (!window || !isWindowAlive(window)) {
            clearWaitingListeners();
            pendingResumeCheck = false;
            return;
        }
        if (!isWindowReadyForCheck(window)) {
            waitUntilWindowReady(window, false);
            return;
        }
        clearWaitingListeners();
        pendingResumeCheck = false;
        // A main-frame navigation already rebuilds the document and compositor;
        // pinging mid-reload would race the reload and risk escalating to a dialog.
        if (window.webContents.isLoadingMainFrame()) {
            return;
        }
        let handle;
        let guardsDetached = false;
        const detachActiveGuards = () => {
            if (guardsDetached)
                return;
            guardsDetached = true;
            try {
                window.removeListener('hide', onWindowHidden);
                window.removeListener('minimize', onWindowHidden);
                window.removeListener('closed', onWindowGone);
                window.webContents.removeListener('destroyed', onWindowGone);
                window.webContents.removeListener('did-start-loading', onDidStartLoading);
            }
            catch {
                // Ignore listener removal errors on destroyed native objects.
            }
        };
        const stopActiveCheck = () => {
            detachActiveGuards();
            handle?.cancel();
        };
        const onWindowHidden = () => {
            if (activeCleanup !== stopActiveCheck)
                return;
            activeCleanup = undefined;
            stopActiveCheck();
            if (isWindowAlive(window)) {
                pendingResumeCheck = true;
                waitUntilWindowReady(window, false);
            }
        };
        const onWindowGone = () => {
            if (activeCleanup !== stopActiveCheck)
                return;
            activeCleanup = undefined;
            stopActiveCheck();
        };
        const onDidStartLoading = () => {
            if (activeCleanup !== stopActiveCheck)
                return;
            if (!window.webContents.isDestroyed() && window.webContents.isLoadingMainFrame()) {
                activeCleanup = undefined;
                stopActiveCheck();
            }
        };
        activeCleanup = stopActiveCheck;
        window.on('hide', onWindowHidden);
        window.on('minimize', onWindowHidden);
        window.on('closed', onWindowGone);
        window.webContents.on('destroyed', onWindowGone);
        window.webContents.on('did-start-loading', onDidStartLoading);
        handle = runResumeHealthCheck({
            ping: () => window.webContents.executeJavaScript('Date.now()'),
            onHealthy: () => {
                if (activeCleanup === stopActiveCheck)
                    activeCleanup = undefined;
                detachActiveGuards();
                dependencies.onHealthy(window);
            },
            onFailure: (message) => {
                if (activeCleanup === stopActiveCheck)
                    activeCleanup = undefined;
                detachActiveGuards();
                dependencies.onFailure(window, message);
            },
            observe: dependencies.observe,
            now: dependencies.now,
            setTimeout: dependencies.setTimeout,
            clearTimeout: dependencies.clearTimeout,
            ...(dependencies.timeoutMs === undefined ? {} : { timeoutMs: dependencies.timeoutMs }),
            ...(dependencies.lateResponseWindowMs === undefined
                ? {}
                : { lateResponseWindowMs: dependencies.lateResponseWindowMs }),
        });
    };
    return {
        onLockScreen() {
            screenLocked = true;
            clearWaitingListeners();
            if (activeCleanup) {
                cancelActiveCheck();
                pendingResumeCheck = true;
            }
            if (pendingResumeCheck) {
                const window = dependencies.getWindow();
                if (window && isWindowAlive(window)) {
                    waitUntilWindowReady(window, true);
                }
            }
        },
        onUnlockScreen() {
            screenLocked = false;
            tryRunPendingCheck();
        },
        onSuspend() {
            clearWaitingListeners();
            cancelActiveCheck();
            pendingResumeCheck = false;
        },
        onResume() {
            clearWaitingListeners();
            cancelActiveCheck();
            pendingResumeCheck = true;
            tryRunPendingCheck();
        },
    };
}
