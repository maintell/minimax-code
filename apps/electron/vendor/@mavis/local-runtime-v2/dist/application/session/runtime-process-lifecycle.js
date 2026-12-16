/**
 * Coordinates process-level idle drain across Turn admission and in-process background tasks
 * (such as `bash(run_in_background=true)`). Checking background tasks before entering Turn drain
 * keeps Turn admission open when a background task is still running, and closing background-task
 * admission synchronously after acquiring an idle Turn drain prevents new tasks from starting
 * before shutdown runs.
 */
export function composeRuntimeProcessLifecycle(turnLifecycle, backgroundTasks) {
    return {
        beginDrain: () => {
            const drain = turnLifecycle.beginDrain();
            // Keep background-task admission open while already-admitted Turns drain so their
            // managed-foreground Bash calls (which enter through `admitBackgroundTask`) can finish,
            // then seal admission once all Turns settle.
            if (drain.activeTurnCount === 0 && drain.pendingAdmissionCount === 0) {
                backgroundTasks.closeAdmission();
                return {
                    ...drain,
                    activeBackgroundTaskCount: backgroundTasks.activeCount(),
                };
            }
            const idle = (async () => {
                try {
                    await drain.idle;
                }
                finally {
                    backgroundTasks.closeAdmission();
                }
            })();
            return {
                ...drain,
                idle,
                activeBackgroundTaskCount: backgroundTasks.activeCount(),
            };
        },
        tryBeginDrainIfIdle: () => {
            const activeBackgroundTaskCount = backgroundTasks.activeCount();
            if (activeBackgroundTaskCount > 0) {
                const counts = turnLifecycle.counts();
                return {
                    acquired: false,
                    activeTurnCount: counts.activeTurnCount,
                    pendingAdmissionCount: counts.pendingAdmissionCount,
                    activeBackgroundTaskCount,
                };
            }
            const turnDrain = turnLifecycle.tryBeginDrainIfIdle();
            if (!turnDrain.acquired) {
                return {
                    ...turnDrain,
                    activeBackgroundTaskCount: 0,
                };
            }
            backgroundTasks.closeAdmission();
            return {
                acquired: true,
                drain: {
                    ...turnDrain.drain,
                    activeBackgroundTaskCount: 0,
                },
            };
        },
    };
}
//# sourceMappingURL=runtime-process-lifecycle.js.map