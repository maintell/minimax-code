import * as errors from '../errors.js';
import { clearAfterSettlement } from './cleanup-settlement.js';
/**
 * A plugin's run opens when a backend starts and ends, once, when no backend is live and no start
 * is in flight. The rule reads only what this class records, and every change to that ends by
 * evaluating it: generations, preparations and quarantine play no part.
 *
 * Each proof of termination is recorded in the continuation in which it arrives. The exit
 * subscription is made as the runtime factory resolves, before any other Supervisor code holds the
 * runtime, so it runs before every Supervisor reaction to the same exit, even one that has already
 * happened. A stop is recorded before its caller resumes.
 */
export class SupervisorRunTracker {
    options;
    runs = new Map();
    listeners = new Set();
    observations = new Set();
    constructor(options) {
        this.options = options;
    }
    onEnded(listener) {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
    /**
     * Takes the hold synchronously, before anything in `run` can stop the backend it replaces. The
     * hold ends early through the attempt; the `finally` only makes a leak impossible.
     */
    async attempt(pluginId, run) {
        const token = {};
        const release = () => {
            this.change(pluginId, (current) => current.starting.delete(token));
        };
        this.change(pluginId, (current) => current.starting.add(token));
        try {
            return await run(this.startAttempt(pluginId, release));
        }
        finally {
            release();
        }
    }
    startAttempt(pluginId, release) {
        let started = false;
        return {
            start: async (start) => {
                started = true;
                let runtime;
                try {
                    runtime = await start();
                }
                catch (error) {
                    release();
                    throw error;
                }
                const tracked = this.track(pluginId, runtime);
                release();
                return tracked;
            },
            abandon: () => {
                if (!started)
                    release();
            },
        };
    }
    track(pluginId, runtime) {
        this.change(pluginId, (run) => {
            run.open = true;
            run.live.add(runtime);
        });
        const observed = clearAfterSettlement(this.observeExit(pluginId, runtime), () => this.observations.delete(observed));
        this.observations.add(observed);
        return {
            ...runtime,
            stop: async () => {
                try {
                    const result = await runtime.stop();
                    if (result.proven)
                        this.remove(pluginId, runtime);
                    return result;
                }
                catch (error) {
                    if (errors.isMiniAppRootTerminationProven(error))
                        this.remove(pluginId, runtime);
                    throw error;
                }
            },
        };
    }
    /** Called synchronously from `track`, so its `await` is the first Supervisor reaction to `closed`. */
    async observeExit(pluginId, runtime) {
        try {
            await runtime.closed;
        }
        catch {
            // Rejected means termination is unproven; the backend stays live.
            return;
        }
        this.remove(pluginId, runtime);
    }
    remove(pluginId, runtime) {
        this.change(pluginId, (run) => run.live.delete(runtime));
    }
    /** The only way a run changes: it ends by evaluating the rule. */
    change(pluginId, mutate) {
        const run = this.runs.get(pluginId) ?? {
            open: false,
            live: new Set(),
            starting: new Set(),
        };
        this.runs.set(pluginId, run);
        mutate(run);
        if (run.live.size > 0 || run.starting.size > 0)
            return;
        this.runs.delete(pluginId);
        if (run.open)
            this.notify(pluginId);
    }
    notify(pluginId) {
        for (const listener of this.listeners) {
            try {
                listener({ pluginId });
            }
            catch (error) {
                this.options.onListenerFailure(pluginId, error);
            }
        }
    }
}
//# sourceMappingURL=supervisor-runs.js.map