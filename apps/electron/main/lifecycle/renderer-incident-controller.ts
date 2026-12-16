const RENDERER_INCIDENT_WINDOW_MS = 60000;
export let FORCED_RELOAD_PROCESS_EXIT_GRACE_MS = 30000;
const FORCED_RENDERER_EXIT_WAIT_MS = 2000;
/** Disposable worker hosts terminate on renderer death instead of reloading a user window. */
export function observeDisposableRendererExit(contents, terminate, onDispose) {
    let active = true;
    const dispose = () => {
        if (!active)
            return;
        active = false;
        contents.removeListener('render-process-gone', gone);
        contents.removeListener('destroyed', dispose);
        onDispose?.();
    };
    const gone = (_event, details) => {
        if (!active)
            return;
        dispose();
        terminate(details);
    };
    contents.on('render-process-gone', gone);
    contents.on('destroyed', dispose);
    return dispose;
}
/** Capture renderers are transient: terminate their operation rather than reload recording state. */
export function attachCaptureRendererIncidentHandler(window, onFailure) {
    const onUnresponsive = () => {
        dispose();
        onFailure(new Error('Capture renderer is unresponsive'));
    };
    const dispose = observeDisposableRendererExit(window.webContents, (details) => onFailure(new Error(`Capture renderer exited: ${details.reason}`)), () => window.removeListener('unresponsive', onUnresponsive));
    window.on('unresponsive', onUnresponsive);
    return dispose;
}
/** `killed` is usually an external kill (`pkill`, Activity Monitor); a reload brings the window back. */
const AUTO_RELOAD_REASONS = new Set([
    'crashed',
    'killed',
    'oom',
    'unresponsive',
    'resume-health-failure',
]);
export class RendererIncidentController {
    constructor(dependencies) {
        this.dependencies = dependencies;
        this.attachments = new Map();
        this.nextGeneration = 1;
    }
    attach(window) {
        const existing = this.attachments.get(window.id);
        if (existing?.window === window)
            return;
        if (existing)
            this.detach(existing);
        const attachment = {
            window,
            generation: this.nextGeneration++,
            activeFlowHard: false,
            dialogInFlight: false,
            onUnresponsive: () => {
                // The incident report below only reaches telemetry. Record it
                // locally too, so a hang can be told apart from a crash later.
                this.logIncident(window, 'unresponsive');
                void this.report(window, 'unresponsive', 'unresponsive');
            },
            onRenderProcessGone: (_event, details) => {
                // Same reason, and it matters most here: without this line the
                // only trace of a renderer death is a crashpad dump. A `reason`
                // of `oom` on a machine with plenty of free memory cannot be
                // distinguished from a crash after the fact unless the reason
                // and exit code are on disk.
                this.logIncident(window, 'render-process-gone', details?.reason, details?.exitCode);
                this.dependencies.releaseRendererResources?.(window);
                void this.report(window, 'render-process-gone', details.reason, details.exitCode);
            },
            onDidFinishLoad: () => {
                if (attachment.expectedProcessGone?.timedOut) {
                    attachment.expectedProcessGone = undefined;
                    this.dependencies.clearExpectedExit?.(window);
                }
            },
            onDestroyed: () => {
                const current = this.attachments.get(window.id);
                if (current)
                    this.detach(current);
            },
        };
        this.attachments.set(window.id, attachment);
        window.on('unresponsive', attachment.onUnresponsive);
        window.webContents.on('render-process-gone', attachment.onRenderProcessGone);
        window.webContents.on('did-finish-load', attachment.onDidFinishLoad);
        window.webContents.on('destroyed', attachment.onDestroyed);
    }
    reportResumeFailure(window) {
        return this.report(window, 'resume-health-failure', 'resume-health-failure');
    }
    /**
     * Local trace of a renderer incident. `observeIncident` also logs, but only
     * once `report()` gets past its attachment check; an incident that arrives
     * after the window was torn down otherwise leaves no trace at all.
     *
     * `dependencies.logger` exposes `error` only, so this must not use `warn`.
     */
    logIncident(window, kind, reason, exitCode) {
        try {
            const parts = [`[RendererIncident] ${kind} window=${window.id}`];
            if (reason !== undefined)
                parts.push(`reason=${String(reason)}`);
            if (exitCode !== undefined)
                parts.push(`exitCode=${String(exitCode)}`);
            this.dependencies.logger.error(parts.join(' '));
        }
        catch {
            // Diagnostics must never block recovery.
        }
    }
    disposeForTests() {
        for (const attachment of [...this.attachments.values()])
            this.detach(attachment);
    }
    report(window, kind, reason, exitCode) {
        const attachment = this.attachments.get(window.id);
        if (!attachment || attachment.window !== window) {
            // The window was detached before this arrived. Recovery does
            // nothing here, so record why instead of dropping the incident.
            this.logIncident(window, `${kind}-unattached`, reason, exitCode);
            return Promise.resolve();
        }
        const incident = {
            kind,
            occurredAtMs: this.dependencies.now(),
            windowId: window.id,
            reason,
            ...(exitCode === undefined ? {} : { exitCode }),
        };
        this.observe(incident);
        const expectedOutcome = this.consumeExpectedProcessGone(attachment, incident);
        if (expectedOutcome.matched) {
            this.observeHandling(incident, 'ignored-expected', false);
            if (!expectedOutcome.reloadIncident) {
                return Promise.resolve();
            }
            // Under heavy swap pressure, forcefullyCrashRenderer() can finish reaping
            // the hung process well after FORCED_RENDERER_EXIT_WAIT_MS, tearing down
            // the fallback reload started at +2s. Issue a clean direct reload now that
            // the killed renderer has actually exited.
            const reloadFlow = this.reloadAfterLateForcedExit(attachment, expectedOutcome.reloadIncident);
            if (!attachment.activeFlow) {
                attachment.activeFlow = reloadFlow;
                attachment.activeFlowHard = false;
                void reloadFlow.finally(() => {
                    if (attachment.activeFlow === reloadFlow) {
                        attachment.activeFlow = undefined;
                        attachment.activeFlowHard = false;
                    }
                });
            }
            return reloadFlow;
        }
        if (reason === 'clean-exit') {
            this.observeHandling(incident, 'ignored-clean', false);
            return Promise.resolve();
        }
        if (this.dependencies.isShuttingDown()) {
            this.observeHandling(incident, 'ignored-shutdown', false);
            return Promise.resolve();
        }
        if (!this.dependencies.isWindowAlive(window)) {
            this.observeHandling(incident, 'ignored-window-gone', false);
            return Promise.resolve();
        }
        const hardIncident = !AUTO_RELOAD_REASONS.has(incident.reason);
        if (attachment.activeFlow) {
            // A hard renderer failure must not wait behind a pending soft reload.
            // It is the one escalation that is allowed to join the existing flow
            // without being dropped; subsequent soft incidents still coalesce.
            if (!hardIncident || attachment.activeFlowHard) {
                this.observeHandling(incident, 'coalesced', this.isRepeatWithinWindow(attachment, incident));
                return attachment.activeFlow;
            }
            if (attachment.dialogInFlight) {
                attachment.activeFlowHard = true;
                this.observeHandling(incident, 'coalesced', this.isRepeatWithinWindow(attachment, incident));
                return attachment.activeFlow;
            }
            const previousFlow = attachment.activeFlow;
            const escalation = this.runRecovery(attachment, incident);
            const combined = Promise.all([previousFlow, escalation]).then(() => undefined);
            attachment.activeFlow = combined;
            attachment.activeFlowHard = true;
            void combined.finally(() => {
                if (attachment.activeFlow === combined) {
                    attachment.activeFlow = undefined;
                    attachment.activeFlowHard = false;
                }
            });
            return combined;
        }
        const flow = this.runRecovery(attachment, incident);
        attachment.activeFlow = flow;
        attachment.activeFlowHard = hardIncident;
        void flow.finally(() => {
            if (attachment.activeFlow === flow) {
                attachment.activeFlow = undefined;
                attachment.activeFlowHard = false;
            }
        });
        return flow;
    }
    async runRecovery(attachment, incident) {
        if (AUTO_RELOAD_REASONS.has(incident.reason)) {
            const lastReloadAtMs = attachment.lastAutoReloadAtMs;
            if (lastReloadAtMs === undefined ||
                incident.occurredAtMs - lastReloadAtMs >= RENDERER_INCIDENT_WINDOW_MS) {
                attachment.lastAutoReloadAtMs = incident.occurredAtMs;
                this.observeHandling(incident, 'auto-reload', false);
                await this.reloadIfCurrent(attachment, incident);
                return;
            }
            this.observeHandling(incident, 'dialog', true);
        }
        else {
            this.observeHandling(incident, 'dialog', false);
        }
        await this.showDialogIfCurrent(attachment, incident);
    }
    async reloadIfCurrent(attachment, incident) {
        if (!this.isCurrentAndRecoverable(attachment))
            return;
        const startedAtMs = this.dependencies.now();
        try {
            await this.reloadWindow(attachment, incident);
            this.observeRecovery(incident, 'reload', 'dispatched', startedAtMs);
        }
        catch (error) {
            this.observeRecovery(incident, 'reload', 'failed', startedAtMs);
            this.logError('[RendererIncidentController] Recovery action failed', error);
        }
    }
    async showDialogIfCurrent(attachment, incident) {
        if (!this.isCurrentAndRecoverable(attachment) || attachment.dialogInFlight)
            return;
        attachment.dialogInFlight = true;
        const generation = attachment.generation;
        const invokeIfCurrent = (action, actionName, failureMessage, actionState) => {
            if (actionState.taken ||
                !this.isCurrentAndRecoverable(attachment) ||
                attachment.generation !== generation) {
                return;
            }
            actionState.taken = true;
            const startedAtMs = this.dependencies.now();
            try {
                const result = action();
                // Exactly one terminal outcome per action: `dispatched` only after the
                // action settles successfully, `failed` on rejection. This keeps the
                // event model consistent with the auto-reload path so a dashboard can
                // count rows without deduplication.
                void Promise.resolve(result).then(() => {
                    this.observeRecovery(incident, actionName, 'dispatched', startedAtMs);
                }, (error) => {
                    this.observeRecovery(incident, actionName, 'failed', startedAtMs);
                    this.logError(failureMessage, error);
                });
            }
            catch (error) {
                this.observeRecovery(incident, actionName, 'failed', startedAtMs);
                this.logError(failureMessage, error);
            }
        };
        const actionState = { taken: false };
        try {
            await this.dependencies.showDialog({
                window: attachment.window,
                incident,
                onReload: () => invokeIfCurrent(() => this.reloadWindow(attachment, incident), 'reload', '[RendererIncidentController] Recovery action failed', actionState),
                onRestart: () => invokeIfCurrent(() => this.dependencies.requestRelaunch(attachment.window, incident), 'relaunch', '[RendererIncidentController] Relaunch request failed', actionState),
            });
        }
        catch (error) {
            this.logError('[RendererIncidentController] Incident dialog failed', error);
        }
        finally {
            attachment.dialogInFlight = false;
        }
    }
    async reloadAfterLateForcedExit(attachment, incident) {
        if (!this.isCurrentAndRecoverable(attachment))
            return;
        const startedAtMs = this.dependencies.now();
        try {
            await this.dependencies.reload(attachment.window, incident);
            this.observeRecovery(incident, 'reload', 'dispatched', startedAtMs);
        }
        catch (error) {
            this.observeRecovery(incident, 'reload', 'failed', startedAtMs);
            this.logError('[RendererIncidentController] Recovery action failed', error);
        }
    }
    async reloadWindow(attachment, incident) {
        const forceCrash = this.dependencies.forceCrash;
        if (incident.reason !== 'unresponsive' || !forceCrash) {
            await this.dependencies.reload(attachment.window, incident);
            return;
        }
        let resolveForcedExit;
        const forcedExit = new Promise((resolve) => {
            resolveForcedExit = resolve;
        });
        const expectedProcessGone = {
            untilMs: this.dependencies.now() + FORCED_RELOAD_PROCESS_EXIT_GRACE_MS,
            incident,
            timedOut: false,
            resolve: resolveForcedExit,
        };
        attachment.expectedProcessGone = expectedProcessGone;
        let timeout;
        try {
            try {
                forceCrash(attachment.window, incident);
            }
            catch (error) {
                if (attachment.expectedProcessGone === expectedProcessGone) {
                    attachment.expectedProcessGone = undefined;
                    expectedProcessGone.resolve();
                    this.dependencies.clearExpectedExit?.(attachment.window);
                }
                throw error;
            }
            await Promise.race([
                forcedExit,
                new Promise((resolve) => {
                    timeout = setTimeout(resolve, FORCED_RENDERER_EXIT_WAIT_MS);
                }),
            ]);
            if (attachment.expectedProcessGone === expectedProcessGone) {
                expectedProcessGone.timedOut = true;
            }
            if (this.isCurrentAndRecoverable(attachment)) {
                await this.dependencies.reload(attachment.window, incident);
            }
        }
        finally {
            if (timeout)
                clearTimeout(timeout);
        }
    }
    consumeExpectedProcessGone(attachment, incident) {
        const expectedProcessGone = attachment.expectedProcessGone;
        if (!expectedProcessGone)
            return { matched: false };
        if (incident.occurredAtMs > expectedProcessGone.untilMs) {
            attachment.expectedProcessGone = undefined;
            expectedProcessGone.resolve();
            this.dependencies.clearExpectedExit?.(attachment.window);
            return { matched: false };
        }
        if (incident.kind !== 'render-process-gone') {
            return { matched: false };
        }
        if (expectedProcessGone.timedOut) {
            attachment.expectedProcessGone = undefined;
            expectedProcessGone.resolve();
            if (incident.reason === 'killed') {
                return { matched: true, reloadIncident: expectedProcessGone.incident };
            }
            this.dependencies.clearExpectedExit?.(attachment.window);
            return { matched: false };
        }
        if (incident.reason !== 'killed' && incident.reason !== 'crashed') {
            return { matched: false };
        }
        attachment.expectedProcessGone = undefined;
        expectedProcessGone.resolve();
        return { matched: true };
    }
    isCurrentAndRecoverable(attachment) {
        return (this.attachments.get(attachment.window.id) === attachment &&
            !this.dependencies.isShuttingDown() &&
            this.dependencies.isWindowAlive(attachment.window));
    }
    isRepeatWithinWindow(attachment, incident) {
        return (attachment.lastAutoReloadAtMs !== undefined &&
            incident.occurredAtMs - attachment.lastAutoReloadAtMs < RENDERER_INCIDENT_WINDOW_MS);
    }
    observe(incident) {
        try {
            this.dependencies.observeIncident(incident);
        }
        catch (error) {
            this.logError('[RendererIncidentController] Incident observation failed', error);
        }
    }
    observeHandling(incident, handling, repeatWithinWindow) {
        try {
            this.dependencies.observeIncidentHandling?.({
                incident,
                handling,
                repeatWithinWindow,
            });
        }
        catch (error) {
            this.logError('[RendererIncidentController] Incident telemetry failed', error);
        }
    }
    observeRecovery(incident, action, outcome, startedAtMs) {
        try {
            this.dependencies.observeRecoveryResult?.({
                incident,
                action,
                outcome,
                durationMs: Math.max(0, this.dependencies.now() - startedAtMs),
            });
        }
        catch (error) {
            this.logError('[RendererIncidentController] Recovery telemetry failed', error);
        }
    }
    detach(attachment) {
        if (this.attachments.get(attachment.window.id) !== attachment)
            return;
        this.attachments.delete(attachment.window.id);
        attachment.generation = this.nextGeneration++;
        const expectedProcessGone = attachment.expectedProcessGone;
        attachment.expectedProcessGone = undefined;
        if (expectedProcessGone) {
            expectedProcessGone.resolve();
            this.dependencies.clearExpectedExit?.(attachment.window);
        }
        attachment.activeFlow = undefined;
        attachment.activeFlowHard = false;
        attachment.dialogInFlight = false;
        try {
            attachment.window.removeListener('unresponsive', attachment.onUnresponsive);
            attachment.window.webContents.removeListener('render-process-gone', attachment.onRenderProcessGone);
            attachment.window.webContents.removeListener('did-finish-load', attachment.onDidFinishLoad);
            attachment.window.webContents.removeListener('destroyed', attachment.onDestroyed);
        }
        catch (error) {
            this.logError('[RendererIncidentController] Failed to detach window listeners', error);
        }
    }
    logError(message, error) {
        try {
            this.dependencies.logger.error(message, error);
        }
        catch {
            // Recovery progress must not depend on logging availability.
        }
    }
}

