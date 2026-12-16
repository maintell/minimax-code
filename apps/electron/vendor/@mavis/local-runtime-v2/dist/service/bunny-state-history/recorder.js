/**
 * Records, from the first Bunny turn of a process on, everything a later slice needs to rebuild
 * Bunny's state at a time T: every version of the space directories and memory files, every
 * change of the settings that steer Bunny or its tasks, and which program each turn ran on.
 *
 * Capture points: a full file scan when a Bunny turn starts or ends (so the state at every Bunny
 * turn boundary is exact), a debounced scan of the changed paths on file-system events in
 * between, and a settings read on every turn start or end and on setting events. All work runs
 * on one queue; failures are reported and never reach the turn.
 */
import { statSync, watch } from 'node:fs';
import { join, sep } from 'node:path';
import { isBunnyAgentName } from '@mavis/shared/agent-avatar';
import { FileTracker } from './files.js';
import { diffSettings } from './settings.js';
const SETTINGS_SCAN = '@settings';
const DEFAULT_DEBOUNCE_MS = 1_500;
/** More changed paths than this in one burst: one full scan is cheaper than many prefixes. */
const MAX_PENDING_PATHS = 200;
export class BunnyStateHistoryRecorder {
    options;
    started;
    tracker;
    settings = new Map();
    settingsReadAtMs = 0;
    queue = Promise.resolve();
    fullScanQueued = false;
    pendingPaths = new Set();
    timer;
    watchers = new Map();
    closed = false;
    constructor(options) {
        this.options = options;
    }
    handle(event) {
        if (this.closed)
            return;
        switch (event.type) {
            case 'session.start':
                this.onTurnStart(event.payload);
                break;
            case 'session.finish':
            case 'session.error':
            case 'session.abort':
                if (this.started)
                    this.capture(event.type, isBunnyAgentName(event.payload.agentName));
                break;
            case 'config.permission_mode.changed':
            case 'session.model_updated':
                if (this.started)
                    this.enqueue(() => this.readSettings(event.type));
                break;
            default:
                break;
        }
    }
    onTurnStart(payload) {
        const bunny = isBunnyAgentName(payload.agentName);
        if (!this.started && !bunny)
            return;
        // Mark the recorder started now, so the turns that follow are recorded even before it opens.
        this.started ??= this.open();
        const atMs = this.options.nowMs();
        this.enqueue(async () => {
            await this.options.store.append([
                {
                    kind: 'turn',
                    atMs,
                    buildId: this.options.buildId,
                    sessionId: payload.sessionId,
                    agentName: payload.agentName,
                    ...(payload.turnId ? { turnId: payload.turnId } : {}),
                    ...(payload.turnSequence !== undefined ? { turnSequence: payload.turnSequence } : {}),
                },
            ]);
        });
        this.capture('session.start', bunny);
    }
    /** Opens the history and records the build and a baseline; runs once. */
    start() {
        this.started ??= this.open();
        return this.started;
    }
    async open() {
        try {
            const state = await this.options.store.open(this.options.dataDir);
            this.settings = state.settings;
            this.settingsReadAtMs = state.scans.get(SETTINGS_SCAN) ?? 0;
            state.scans.delete(SETTINGS_SCAN);
            this.tracker = new FileTracker({
                dataDir: this.options.dataDir,
                store: this.options.store,
                files: state.files,
                scans: state.scans,
                maxFileBytes: this.options.maxFileBytes,
                nowMs: this.options.nowMs,
                ...(this.options.roots ? { roots: this.options.roots } : {}),
            });
            const build = await this.options.resolveBuild();
            await this.options.store.append([{ kind: 'build', atMs: this.options.nowMs(), ...build }]);
            return true;
        }
        catch (error) {
            this.options.warn(error);
            return false;
        }
    }
    /** Resolves when every queued capture has been written. */
    async idle() {
        for (;;) {
            const current = this.queue;
            await current;
            await this.options.store.flushed();
            if (current === this.queue)
                return;
        }
    }
    /** Stops taking new events; whatever is already queued is still written. */
    async close() {
        this.closed = true;
        if (this.timer)
            clearTimeout(this.timer);
        for (const watcher of this.watchers.values())
            watcher.close();
        this.watchers.clear();
        await this.idle();
    }
    capture(trigger, bunnyTurn) {
        this.enqueue(() => this.readSettings(trigger));
        if (!bunnyTurn || this.fullScanQueued)
            return;
        this.fullScanQueued = true;
        this.enqueue(async () => {
            this.fullScanQueued = false;
            await this.tracker?.scan(trigger);
            this.ensureWatchers();
        });
    }
    enqueue(task) {
        const previous = this.queue;
        this.queue = (async () => {
            await previous;
            if (!(await this.start()))
                return;
            try {
                await task();
            }
            catch (error) {
                this.options.warn(error);
            }
        })();
    }
    async readSettings(trigger) {
        const atMs = this.options.nowMs();
        const snapshot = this.options.readSettings();
        const records = diffSettings(this.settings, snapshot, {
            atMs,
            afterMs: this.settingsReadAtMs,
            trigger,
        });
        this.settingsReadAtMs = atMs;
        await this.options.store.append([
            ...records,
            { kind: 'scan', atMs, paths: [SETTINGS_SCAN], full: true, trigger, changed: records.length },
        ]);
    }
    /** Watches each tracked directory once it exists; a platform without watch support falls back to turn scans. */
    ensureWatchers() {
        if (this.options.watch === false || this.closed || !this.tracker)
            return;
        for (const root of this.tracker.roots) {
            try {
                // A tracked file is watched through its parent directory, which survives atomic renames.
                const isFile = statSync(join(this.options.dataDir, ...root.split('/'))).isFile();
                const dir = isFile ? root.slice(0, root.lastIndexOf('/')) : root;
                if (this.watchers.has(root))
                    continue;
                const watcher = watch(join(this.options.dataDir, ...dir.split('/')), { recursive: !isFile }, (_type, name) => {
                    const rel = name ? `${dir}/${String(name).split(sep).join('/')}` : root;
                    if (isFile ? rel === root : this.tracker?.tracks(rel))
                        this.notePath(rel);
                });
                watcher.on('error', () => this.watchers.delete(root));
                watcher.unref();
                this.watchers.set(root, watcher);
            }
            catch {
                // Missing directory or no watch support: the next Bunny turn scan covers it.
            }
        }
    }
    notePath(path) {
        if (this.closed)
            return;
        this.pendingPaths.add(path);
        if (this.timer)
            return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.enqueue(this.flushPaths);
        }, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
        this.timer.unref();
    }
    flushPaths = async () => {
        const paths = [...this.pendingPaths].filter((path) => this.tracker?.tracks(path));
        this.pendingPaths.clear();
        if (paths.length === 0 || !this.tracker)
            return;
        if (paths.length > MAX_PENDING_PATHS)
            await this.tracker.scan('watch');
        else
            await this.tracker.scan('watch', paths);
    };
}
//# sourceMappingURL=recorder.js.map