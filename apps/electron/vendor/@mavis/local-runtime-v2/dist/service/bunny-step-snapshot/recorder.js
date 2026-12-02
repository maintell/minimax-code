/**
 * One step = one Bunny turn. When a Bunny turn starts its state is captured as the step's
 * `start` snapshot (what that turn answered from); when it ends, as its `end` snapshot. The
 * state is read synchronously as the event arrives, so a capture never sees what came after its
 * boundary; only storing it runs on one queue. After each write only the newest `keep` steps
 * are kept. Failures are reported and never reach the turn.
 */
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { freezePhase, persistPhase } from './capture.js';
import { STEP_SNAPSHOT_SCHEMA_VERSION } from './contracts.js';
import { stepIdOf } from './store.js';
export class StepSnapshotRecorder {
    options;
    opened;
    /** The step of the turn running in each session (a session runs one turn at a time). */
    running = new Map();
    queue = Promise.resolve();
    closed = false;
    constructor(options) {
        this.options = options;
    }
    handle(event) {
        if (this.closed)
            return;
        switch (event.type) {
            case 'session.start':
                if (isBunnyAgentName(event.payload.agentName))
                    this.onStart(event.payload);
                break;
            case 'session.finish':
            case 'session.error':
            case 'session.abort':
                if (isBunnyAgentName(event.payload.agentName))
                    this.onEnd(event.type, event.payload);
                break;
            default:
                break;
        }
    }
    /** Resolves when every queued capture has been written. */
    async idle() {
        for (;;) {
            const current = this.queue;
            await current;
            if (current === this.queue)
                return;
        }
    }
    async close() {
        this.closed = true;
        await this.idle();
    }
    open() {
        this.opened ??= this.openStore();
        return this.opened;
    }
    async openStore() {
        try {
            await this.options.store.open(this.options.dataDir);
            return true;
        }
        catch (error) {
            this.options.warn(error);
            return false;
        }
    }
    onStart(payload) {
        const frozen = this.freeze('start', 'session.start', payload.sessionId);
        if (!frozen)
            return;
        this.enqueue(async () => {
            const manifest = {
                schemaVersion: STEP_SNAPSHOT_SCHEMA_VERSION,
                ...this.identity(payload),
            };
            this.running.set(payload.sessionId, manifest);
            await this.write(manifest, 'start', frozen);
        });
    }
    onEnd(trigger, payload) {
        const frozen = this.freeze('end', trigger, payload.sessionId);
        if (!frozen)
            return;
        this.enqueue(async () => {
            const open = this.running.get(payload.sessionId);
            this.running.delete(payload.sessionId);
            // A turn whose start this process did not see (or another turn's) gets a step of its own.
            const manifest = open && (!open.turnId || open.turnId === payload.turnId)
                ? open
                : { schemaVersion: STEP_SNAPSHOT_SCHEMA_VERSION, ...this.identity(payload) };
            await this.write(manifest, 'end', frozen);
        });
    }
    identity(payload) {
        const seq = this.options.store.allocateSeq();
        return {
            stepId: stepIdOf(seq),
            seq,
            sessionId: payload.sessionId,
            agentName: payload.agentName,
            ...(payload.turnId ? { turnId: payload.turnId } : {}),
            ...(payload.turnSequence !== undefined ? { turnSequence: payload.turnSequence } : {}),
        };
    }
    /** Reads the state at this boundary now; undefined (reported) when it cannot be read. */
    freeze(phase, trigger, sessionId) {
        const startedAt = performance.now();
        const atMs = this.options.nowMs();
        try {
            return freezePhase({ ...this.options.source, dataDir: this.options.dataDir }, { atMs, trigger, startedAt, sessionId });
        }
        catch (error) {
            this.options.warn(error);
            return undefined;
        }
    }
    async write(manifest, phase, frozen) {
        const snapshot = await persistPhase(frozen, (content) => this.options.store.putBlob(content));
        const next = { ...manifest, [phase]: snapshot };
        if (this.running.get(manifest.sessionId) === manifest)
            this.running.set(manifest.sessionId, next);
        await this.options.store.writeManifest(next);
        await this.options.store.prune();
    }
    enqueue(task) {
        const previous = this.queue;
        this.queue = (async () => {
            await previous;
            if (!(await this.open()))
                return;
            try {
                await task();
            }
            catch (error) {
                this.options.warn(error);
            }
        })();
    }
}
//# sourceMappingURL=recorder.js.map