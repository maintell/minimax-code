import { appendFile, copyFile, link, mkdir, readdir, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { isManifestPolicyCompliant, resolveWorkspaceCollectionPolicy, } from '../capture/collection-policy.js';
import { isSensitiveWorkspaceCaptureRoot } from '../scan/scanner.js';
import { FEEDBACK_MAX_PACKED_BYTES } from '../scan/workspace-archive-writer.js';
import { areTarGzManifestsCompliant, buildCompactedTarGz, COMPACTED_ARCHIVE_NAME, CompactedChainSizeLimitError, resolveVerifiedChainHead, safeRemoveChainPath, } from './eval-turn-chain-tar.js';
import { detachWorkspacePreparation } from './service-helpers.js';
import { KeyedOperationQueue } from '../../../../infra/util/keyed-operation-queue.js';
import { resolveV2DirectoryContract, sanitizeV2PathSegment, } from '../../../../infra/legacy-db/v2-paths.js';
import { readWorkspaceCaptureManifest } from '../../../../infra/legacy-db/workspace-indexing-workspace-artifact-store.js';
/** Same floor as the feedback snapshot: logs matter more than a capture. */
const EVAL_CAPTURE_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
/** Chains untouched this long are dropped; 7 days matches the turn diff retention. */
const EVAL_CAPTURE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Periodic housekeeping throttle so long-running sessions also sweep stale chains. */
const EVAL_CAPTURE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** Coalesces rapid consecutive Turns while staying short enough for interactive feedback. */
const DEFAULT_TURN_DEBOUNCE_MS = 1_500;
/**
 * Bounds pre-Turn `turn_start` wait (queue + scan + delta pack). Warm stat-cached
 * scans on ~24k-file repos take ~0.5s and cold 16-way scans ~1.8s; crossing 5s
 * logs `skipped:timeout` and lets `AgentHost` start rather than stalling chat.
 */
const DEFAULT_TURN_START_TIMEOUT_MS = 5_000;
/**
 * Maximum packed feedback archive size (4 GiB). Ordinary turns keep loose
 * `<seq>/{manifest.json, workspace.zip}` revisions locally on disk without
 * mid-session compaction or abandonment; secondary compaction into
 * `revisions.tar.gz` runs only when feedback is exported, and exceeding this
 * packed ceiling drops the Workspace snapshot for that feedback upload.
 */
const DEFAULT_MAX_CHAIN_BYTES = FEEDBACK_MAX_PACKED_BYTES;
const CAPTURE_LOG_NAME = 'captures.jsonl';
const ABANDONED_MARKER_NAME = 'abandoned.json';
const SEQUENCE_DIR = /^\d{6}$/;
/**
 * Internal-build eval captures. Each root Session keeps its own Workspace
 * Revision chain under `v2/workspaces/eval-turns/<sessionId>/<seq>/`: a
 * baseline when the Session is created, a pre-Turn Revision at `turn_start`
 * (separating inter-Turn user edits `A0 -> A1` from Agent edits `A1 -> B`),
 * one Revision per Turn end (debounced and coalesced per Session), and one at
 * feedback. Revisions use the indexing scan, collection policy and archive
 * format (full file list in `manifest.json`, only added/modified files in
 * `workspace.zip`), so any captured state can be rebuilt forward from `000000`.
 *
 * Loose Revisions stay on disk during ordinary turns; secondary compaction into
 * `revisions.tar.gz` happens only at feedback export time and is bounded by
 * `maxChainBytes` (4 GiB by default).
 */
export class WorkspaceEvalTurnCaptures {
    options;
    lanes = new KeyedOperationQueue();
    /** Sessions deleted in this process: a capture still queued behind the deletion must not rebuild them. */
    deleted = new Set();
    pendingTurns = new Map();
    lastTurnSeq = new Map();
    recentScans = new Map();
    turnDebounceMs;
    turnStartTimeoutMs;
    maxChainBytes;
    lastPruneAtMs = Number.NEGATIVE_INFINITY;
    closed = false;
    constructor(options) {
        this.options = options;
        this.turnDebounceMs = Math.max(0, Math.floor(options.turnDebounceMs ?? DEFAULT_TURN_DEBOUNCE_MS));
        this.turnStartTimeoutMs = Math.max(0, Math.floor(options.turnStartTimeoutMs ?? DEFAULT_TURN_START_TIMEOUT_MS));
        this.maxChainBytes = Math.max(1, Math.floor(options.maxChainBytes ?? DEFAULT_MAX_CHAIN_BYTES));
    }
    capture(input) {
        if (this.closed || this.deleted.has(input.sessionId)) {
            return Promise.resolve(undefined);
        }
        if (input.eval.trigger === 'turn_start') {
            return this.captureTurnStart({
                sessionId: input.sessionId,
                workspaceDir: input.workspaceDir,
                eval: input.eval,
                ...(input.signal ? { signal: input.signal } : {}),
            });
        }
        if (input.eval.trigger === 'turn_end') {
            return this.enqueueTurnEnd({
                sessionId: input.sessionId,
                workspaceDir: input.workspaceDir,
                eval: input.eval,
            });
        }
        return this.lanes.run(input.sessionId, async () => this.closed || this.deleted.has(input.sessionId) ? undefined : this.captureNow(input));
    }
    exportForFeedback(input) {
        const waiting = this.pendingTurns.get(input.sessionId);
        if (waiting?.timer !== undefined) {
            clearTimeout(waiting.timer);
            waiting.timer = undefined;
        }
        return this.lanes.run(input.sessionId, () => this.exportInLane(input));
    }
    deleteSession(sessionId) {
        this.deleted.add(sessionId);
        this.lastTurnSeq.delete(sessionId);
        this.recentScans.delete(sessionId);
        this.cancelPendingTurn(sessionId);
        return this.lanes.run(sessionId, async () => {
            try {
                await this.removeChain(this.sessionDir(sessionId));
            }
            catch {
                // Tombstone already stops further captures; retention sweeps any locked residue later.
            }
        });
    }
    close() {
        this.closed = true;
        this.recentScans.clear();
        for (const sessionId of [...this.pendingTurns.keys()]) {
            this.cancelPendingTurn(sessionId);
        }
    }
    /** Throttled sweep so active runtime sessions clean up >7d chains without waiting for a new Session. */
    pruneIfDue() {
        const now = this.options.nowMs();
        if (now - this.lastPruneAtMs < EVAL_CAPTURE_PRUNE_INTERVAL_MS)
            return undefined;
        this.lastPruneAtMs = now;
        return this.pruneExpired();
    }
    /**
     * Drops chains whose capture log has not been written for the retention
     * window. Housekeeping only: one chain that cannot be removed (a file held
     * open on Windows) is left for the next pass and never blocks a capture.
     */
    async pruneExpired() {
        this.lastPruneAtMs = this.options.nowMs();
        let sessionIds;
        try {
            sessionIds = await readdir(this.root());
        }
        catch {
            return;
        }
        const cutoffMs = this.options.nowMs() - EVAL_CAPTURE_RETENTION_MS;
        for (const sessionId of sessionIds) {
            await this.lanes.run(sessionId, async () => {
                const dir = this.sessionDir(sessionId);
                try {
                    let touchedMs = 0;
                    try {
                        touchedMs = (await stat(path.join(dir, CAPTURE_LOG_NAME))).mtimeMs;
                    }
                    catch {
                        // No log: an interrupted first capture; nothing in it is worth keeping.
                    }
                    if (touchedMs < cutoffMs)
                        await this.removeChain(dir);
                }
                catch {
                    // Retried on the next pass.
                }
            });
        }
    }
    captureTurnStart(input) {
        if (input.signal?.aborted) {
            return this.lanes.run(input.sessionId, () => this.closed || this.deleted.has(input.sessionId)
                ? Promise.resolve(undefined)
                : this.appendSkippedLog(input.sessionId, input.eval, 'aborted'));
        }
        const requestedAtMs = this.options.nowMs();
        const waiting = this.pendingTurns.get(input.sessionId);
        if (waiting?.timer !== undefined) {
            clearTimeout(waiting.timer);
            waiting.timer = undefined;
        }
        const controller = new AbortController();
        let abortReason;
        const onCallerAbort = () => {
            if (abortReason !== undefined)
                return;
            abortReason = 'aborted';
            controller.abort(input.signal?.reason ?? new Error('eval_turn_start_aborted'));
        };
        input.signal?.addEventListener('abort', onCallerAbort, { once: true });
        let timer;
        let releaseCaller;
        const callerAborted = new Promise((resolve) => {
            releaseCaller = () => resolve(undefined);
        });
        controller.signal.addEventListener('abort', releaseCaller, { once: true });
        if (this.turnStartTimeoutMs > 0) {
            timer = setTimeout(() => {
                if (abortReason !== undefined)
                    return;
                abortReason = 'timeout';
                controller.abort(new Error(`eval_turn_start_timed_out:${this.turnStartTimeoutMs}`));
            }, this.turnStartTimeoutMs);
            timer.unref?.();
        }
        const cleanup = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            input.signal?.removeEventListener('abort', onCallerAbort);
            controller.signal.removeEventListener('abort', releaseCaller);
        };
        const laneTask = this.lanes.run(input.sessionId, async () => {
            try {
                await this.drainPendingTurn(input.sessionId);
                if (this.closed || this.deleted.has(input.sessionId))
                    return undefined;
                // Once the caller was released by abort or timeout, AgentHost may already
                // be mutating the Workspace; never start or commit a late pre-Turn scan.
                if (abortReason !== undefined) {
                    return this.appendSkippedLog(input.sessionId, input.eval, abortReason);
                }
                const recent = this.recentScans.get(input.sessionId);
                if (recent &&
                    recent.scanStartedAtMs >= requestedAtMs &&
                    path.resolve(recent.workspaceDir) === path.resolve(input.workspaceDir)) {
                    return this.appendLogLine(input.sessionId, {
                        atMs: requestedAtMs,
                        durationMs: Math.max(0, this.options.nowMs() - requestedAtMs),
                        eval: input.eval,
                        status: 'unchanged',
                        revisionId: recent.revisionId,
                        rootHash: recent.rootHash,
                    });
                }
                return await this.captureNow({ sessionId: input.sessionId, workspaceDir: input.workspaceDir, eval: input.eval }, controller.signal, () => abortReason);
            }
            finally {
                cleanup();
            }
        });
        return Promise.race([laneTask, callerAborted]);
    }
    async exportInLane(input) {
        const maxPackedBytes = Math.max(1, Math.floor(input.maxPackedBytes ?? this.maxChainBytes));
        await this.drainPendingTurn(input.sessionId);
        const sessionDir = this.sessionDir(input.sessionId);
        if (!(await this.hasActiveChain(sessionDir)))
            return { status: 'none' };
        const feedbackLine = await this.captureNow({
            sessionId: input.sessionId,
            workspaceDir: input.workspaceDir,
            eval: { trigger: 'feedback' },
        });
        if (isZip32OverflowFailure(feedbackLine)) {
            return this.skipFeedbackForPackedLimit(input.sessionId, maxPackedBytes, Math.max(maxPackedBytes + 1, 0x1_0000_0000));
        }
        if (!(await this.hasActiveChain(sessionDir)))
            return { status: 'none' };
        const tarPath = path.join(sessionDir, COMPACTED_ARCHIVE_NAME);
        const hasExistingTar = await fileExists(tarPath);
        const sequences = await this.listSequences(sessionDir);
        if (!(await this.isChainPolicyCompliant(sessionDir, tarPath, hasExistingTar, sequences))) {
            return { status: 'policy_blocked' };
        }
        return this.packChainForFeedback({
            sessionId: input.sessionId,
            sessionDir,
            outputDir: input.outputDir,
            tarPath,
            hasExistingTar,
            sequences,
            maxPackedBytes,
        });
    }
    async isChainPolicyCompliant(sessionDir, tarPath, hasExistingTar, sequences) {
        const binding = resolveWorkspaceCollectionPolicy(this.options.getCollectionPolicy);
        if (hasExistingTar && !(await areTarGzManifestsCompliant(tarPath, binding))) {
            return false;
        }
        for (const seq of sequences) {
            const manifest = await readWorkspaceCaptureManifest(path.join(sessionDir, seq, 'manifest.json'));
            if (!isManifestPolicyCompliant(manifest, binding))
                return false;
        }
        return true;
    }
    async packChainForFeedback(params) {
        const { sessionId, sessionDir, outputDir, tarPath, hasExistingTar, sequences, maxPackedBytes } = params;
        if (hasExistingTar && sequences.length === 0) {
            const existingBytes = (await stat(tarPath)).size;
            if (existingBytes > maxPackedBytes) {
                return this.skipFeedbackForPackedLimit(sessionId, maxPackedBytes, existingBytes);
            }
            const logTarget = await copyCaptureLog(sessionDir, outputDir);
            const archiveFile = await linkOrCopy(tarPath, outputDir, COMPACTED_ARCHIVE_NAME);
            return {
                status: 'exported',
                files: [{ name: CAPTURE_LOG_NAME, path: logTarget }, archiveFile],
            };
        }
        await mkdir(outputDir, { recursive: true });
        const archiveTarget = path.join(outputDir, COMPACTED_ARCHIVE_NAME);
        try {
            await buildCompactedTarGz({
                targetPath: archiveTarget,
                existingTarPath: hasExistingTar ? tarPath : undefined,
                sessionDir,
                looseSequences: sequences,
                maxCompressedBytes: maxPackedBytes,
                createOutput: this.options.createCompactedOutput,
                openEntry: this.options.openCompactedEntry,
            });
        }
        catch (error) {
            await safeRemoveChainPath(archiveTarget);
            if (error instanceof CompactedChainSizeLimitError) {
                return this.skipFeedbackForPackedLimit(sessionId, error.limit, error.observed);
            }
            throw error;
        }
        const logTarget = await copyCaptureLog(sessionDir, outputDir);
        return {
            status: 'exported',
            files: [
                { name: CAPTURE_LOG_NAME, path: logTarget },
                { name: COMPACTED_ARCHIVE_NAME, path: archiveTarget },
            ],
        };
    }
    async skipFeedbackForPackedLimit(sessionId, limit, observed) {
        await this.appendSkippedLog(sessionId, { trigger: 'feedback' }, 'feedback_packed_size_limit');
        return {
            status: 'skipped_limit',
            reason: 'total_bytes',
            limit,
            observed,
        };
    }
    enqueueTurnEnd(input) {
        let pending = this.pendingTurns.get(input.sessionId);
        if (!pending) {
            const executedSeq = this.lastTurnSeq.get(input.sessionId) ?? -1;
            if (input.eval.turnSequence <= executedSeq) {
                return this.lanes.run(input.sessionId, () => this.deleted.has(input.sessionId)
                    ? Promise.resolve(undefined)
                    : this.appendSkippedLog(input.sessionId, input.eval, 'stale_turn'));
            }
            pending = { input, superseded: [], scheduled: false, waiters: [] };
            this.pendingTurns.set(input.sessionId, pending);
        }
        else {
            coalescePendingTurn(pending, input);
        }
        this.armPendingTimer(input.sessionId, pending);
        return new Promise((resolve) => {
            pending.waiters.push(resolve);
        });
    }
    armPendingTimer(sessionId, pending) {
        if (pending.scheduled)
            return;
        if (pending.timer !== undefined) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
        }
        if (this.turnDebounceMs <= 0) {
            this.schedulePendingTurn(sessionId, pending);
            return;
        }
        const timer = setTimeout(() => this.schedulePendingTurn(sessionId, pending), this.turnDebounceMs);
        timer.unref?.();
        pending.timer = timer;
    }
    schedulePendingTurn(sessionId, pending) {
        pending.timer = undefined;
        pending.scheduled = true;
        detachWorkspacePreparation(this.lanes.run(sessionId, async () => {
            try {
                await this.drainPendingTurn(sessionId);
            }
            catch {
                // drainPendingTurn logs capture errors internally.
            }
        }));
    }
    async drainPendingTurn(sessionId) {
        const pending = this.pendingTurns.get(sessionId);
        if (!pending)
            return undefined;
        if (pending.timer !== undefined) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
        }
        this.pendingTurns.delete(sessionId);
        if (this.closed || this.deleted.has(sessionId)) {
            for (const resolve of pending.waiters)
                resolve(undefined);
            return undefined;
        }
        this.lastTurnSeq.set(sessionId, Math.max(this.lastTurnSeq.get(sessionId) ?? -1, pending.input.eval.turnSequence));
        for (const superseded of pending.superseded) {
            await this.appendSkippedLog(sessionId, superseded, 'debounced');
        }
        const result = await this.captureNow(pending.input);
        for (const resolve of pending.waiters)
            resolve(result);
        return result;
    }
    cancelPendingTurn(sessionId) {
        const pending = this.pendingTurns.get(sessionId);
        if (!pending)
            return;
        if (pending.timer !== undefined) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
        }
        this.pendingTurns.delete(sessionId);
        for (const resolve of pending.waiters)
            resolve(undefined);
    }
    appendSkippedLog(sessionId, evalInfo, reason) {
        return this.appendLogLine(sessionId, {
            atMs: this.options.nowMs(),
            durationMs: 0,
            eval: evalInfo,
            status: 'skipped',
            reason,
        });
    }
    async appendLogLine(sessionId, record) {
        const sessionDir = this.sessionDir(sessionId);
        try {
            await mkdir(sessionDir, { recursive: true, mode: 0o700 });
            await appendFile(path.join(sessionDir, CAPTURE_LOG_NAME), `${JSON.stringify(record)}\n`, {
                mode: 0o600,
            });
        }
        catch {
            // The log is evidence, not state: a lost line never breaks the chain.
        }
        return record;
    }
    async captureNow(input, signal, getAbortReason) {
        const startedMs = this.options.nowMs();
        const sessionDir = this.sessionDir(input.sessionId);
        if (input.eval.trigger === 'session_created' && (await this.hasActiveChain(sessionDir))) {
            return undefined;
        }
        let line;
        try {
            await mkdir(sessionDir, { recursive: true, mode: 0o700 });
            line = await this.writeRevision(input, sessionDir, signal);
        }
        catch (error) {
            line = classifyCaptureFailure(error, signal, getAbortReason?.());
        }
        if (line.status === 'skipped' || line.status === 'failed') {
            this.recentScans.delete(input.sessionId);
        }
        return this.appendLogLine(input.sessionId, {
            atMs: startedMs,
            durationMs: this.options.nowMs() - startedMs,
            eval: input.eval,
            ...line,
        });
    }
    async writeRevision(input, sessionDir, signal) {
        signal?.throwIfAborted();
        const skipReason = await this.preflightSkipReason(input.workspaceDir, sessionDir);
        if (skipReason)
            return { status: 'skipped', reason: skipReason };
        const chain = await this.loadChainState(sessionDir);
        signal?.throwIfAborted();
        const scanStartedAtMs = this.options.nowMs();
        const scan = await this.options.scan(input.workspaceDir, signal);
        signal?.throwIfAborted();
        if (scan.status === 'skipped_limit')
            return { status: 'skipped', reason: scan.reason };
        // A Session moved to another Project starts a fresh baseline rather than diffing across projects.
        const previous = chain.latest?.workspaceId === scan.workspaceId ? chain.latest : undefined;
        if (previous && previous.rootHash === scan.rootHash) {
            this.recentScans.set(input.sessionId, {
                workspaceDir: path.resolve(input.workspaceDir),
                scanStartedAtMs,
                rootHash: scan.rootHash,
                revisionId: previous.revisionId,
            });
            return { status: 'unchanged', revisionId: previous.revisionId, rootHash: scan.rootHash };
        }
        return this.persistRevision({
            input,
            sessionDir,
            chain,
            scan,
            previous,
            scanStartedAtMs,
            ...(signal ? { signal } : {}),
        });
    }
    async persistRevision(params) {
        const { input, sessionDir, chain, scan, previous, scanStartedAtMs, signal } = params;
        const seq = chain.nextSeq;
        const seqDirName = String(seq).padStart(6, '0');
        const revisionId = this.options.makeId('eval_revision');
        const artifact = await this.options.createCapture({
            dataDir: this.options.dataDir,
            sessionId: input.sessionId,
            revisionId,
            workspaceDir: input.workspaceDir,
            scan,
            kind: previous ? 'revision' : 'initial',
            ...(previous ? { previousManifest: previous } : {}),
            createdAtMs: this.options.nowMs(),
            captureDir: path.join(sessionDir, seqDirName),
            eval: input.eval,
            ...(signal ? { signal } : {}),
        });
        this.recentScans.set(input.sessionId, {
            workspaceDir: path.resolve(input.workspaceDir),
            scanStartedAtMs,
            rootHash: scan.rootHash,
            revisionId,
        });
        return {
            status: 'captured',
            seq,
            revisionId,
            kind: artifact.manifest.kind,
            rootHash: scan.rootHash,
            fileCount: scan.files.length,
            changed: {
                added: artifact.changeSet.added.length,
                modified: artifact.changeSet.modified.length,
                deleted: artifact.changeSet.deleted.length,
            },
        };
    }
    async loadChainState(sessionDir) {
        const tarPath = path.join(sessionDir, COMPACTED_ARCHIVE_NAME);
        const hasTar = await fileExists(tarPath);
        const rawSequences = await this.listSequences(sessionDir);
        const head = await resolveVerifiedChainHead(sessionDir, tarPath, hasTar, rawSequences);
        const sequences = [];
        for (const seq of rawSequences) {
            if (hasTar && head && Number(seq) <= head.seq) {
                await safeRemoveChainPath(path.join(sessionDir, seq));
            }
            else {
                sequences.push(seq);
            }
        }
        const latestLooseSeq = sequences.at(-1);
        if (latestLooseSeq !== undefined) {
            const latest = await readWorkspaceCaptureManifest(path.join(sessionDir, latestLooseSeq, 'manifest.json'));
            return { hasTar, sequences, latest, nextSeq: Number(latestLooseSeq) + 1 };
        }
        if (hasTar && head) {
            return { hasTar, sequences, latest: head.manifest, nextSeq: head.seq + 1 };
        }
        return { hasTar, sequences, latest: undefined, nextSeq: 0 };
    }
    async hasActiveChain(sessionDir) {
        if (await fileExists(path.join(sessionDir, ABANDONED_MARKER_NAME)))
            return false;
        if ((await this.listSequences(sessionDir)).length > 0)
            return true;
        return fileExists(path.join(sessionDir, COMPACTED_ARCHIVE_NAME));
    }
    removeChain(dir) {
        return (this.options.removeChain ?? ((target) => rm(target, { recursive: true, force: true })))(dir);
    }
    async preflightSkipReason(workspaceDir, sessionDir) {
        if (await fileExists(path.join(sessionDir, ABANDONED_MARKER_NAME)))
            return 'chain_abandoned';
        const freeBytes = await (this.options.freeBytes ?? readFreeBytes)(sessionDir);
        if (freeBytes < EVAL_CAPTURE_MIN_FREE_BYTES)
            return 'low_disk';
        // Secret-path rules only see Workspace-relative paths; a secret tree as the root is never captured.
        if (await isSensitiveWorkspaceCaptureRoot(workspaceDir))
            return 'sensitive_workspace';
        return undefined;
    }
    async listSequences(sessionDir) {
        try {
            return (await readdir(sessionDir)).filter((name) => SEQUENCE_DIR.test(name)).sort();
        }
        catch {
            return [];
        }
    }
    root() {
        return path.join(resolveV2DirectoryContract(this.options.dataDir).workspaces, 'eval-turns');
    }
    sessionDir(sessionId) {
        return path.join(this.root(), sanitizeV2PathSegment(sessionId, 'session'));
    }
}
function isZip32OverflowFailure(line) {
    return line?.status === 'failed' && line.reason === 'workspace_archive_exceeds_zip32';
}
function classifyCaptureFailure(error, signal, abortReason) {
    if (abortReason !== undefined || signal?.aborted) {
        return { status: 'skipped', reason: abortReason ?? 'aborted' };
    }
    const code = error?.code;
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'failed', reason: (code ?? message).slice(0, 200) };
}
function coalescePendingTurn(pending, incoming) {
    if (incoming.eval.turnSequence >= pending.input.eval.turnSequence) {
        pending.superseded.push(pending.input.eval);
        pending.input = incoming;
    }
    else {
        pending.superseded.push(incoming.eval);
    }
}
async function copyCaptureLog(sessionDir, outputDir) {
    const logTarget = path.join(outputDir, CAPTURE_LOG_NAME);
    await mkdir(outputDir, { recursive: true });
    await copyFile(path.join(sessionDir, CAPTURE_LOG_NAME), logTarget);
    return logTarget;
}
async function fileExists(targetPath) {
    try {
        await stat(targetPath);
        return true;
    }
    catch {
        return false;
    }
}
async function readFreeBytes(dir) {
    try {
        const stats = await statfs(dir);
        return stats.bavail * stats.bsize;
    }
    catch {
        // Unknown free space does not block the capture; a full disk still fails the write.
        return Number.POSITIVE_INFINITY;
    }
}
async function linkOrCopy(source, outputDir, name) {
    const target = path.join(outputDir, ...name.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    try {
        await link(source, target);
    }
    catch {
        // Feedback queue and data dir may sit on different volumes (EXDEV).
        await copyFile(source, target);
    }
    return { name, path: target };
}
//# sourceMappingURL=eval-turn-captures.js.map