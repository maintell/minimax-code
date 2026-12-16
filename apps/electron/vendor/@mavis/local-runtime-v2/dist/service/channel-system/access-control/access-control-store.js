/**
 * Migration copy (MR1) of v1 `channels/access-control-store.ts`. Persists
 * `access-control.yaml`; allow rules and mention policy must be preserved
 * byte-compatibly (proposal §8).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { imLogger } from '@mavis/shared/local-runtime-logging/im-logger';
import { clonePolicy, defaultAccessControl, evaluatePolicy, isValidAccessControlKey, normalizePolicy, parseAccessControlKey, policySummary, } from './access-control-policy.js';
const ACCESS_CONTROL_LOG_TAG = '[access-control]';
/**
 * Build the YAML key for a `${platform}:${clientName}` policy entry.
 * Empty / missing parts return an empty string so callers can short-
 * circuit on it (the store treats an empty key as invalid and falls
 * back to the default policy for the read path; the write path throws).
 */
export function buildAccessControlKey(platform, clientName) {
    if (!platform || !clientName)
        return '';
    return `${platform}:${clientName}`;
}
/**
 * Defensive default applied when a `clientName` has no entry on disk
 * *or* the stored entry is partial / unparseable. Matches the
 * migration doc §"默认策略":
 *
 *   - `allowedUsers: []` → preserves dev's existing owner-only default.
 *   - `allowedGroups: []` → group traffic is closed by default; the
 *     operator must opt in explicitly with a list or `ALL`.
 *   - `groupMentionPolicy: 'mentionOnly'` → even with groups open an
 *     `@bot` mention is required.
 */
/**
 * Persistence + evaluation layer for the per-Agent-Channel
 * `AccessControl` policy. Mirrors `LocalChannelOwnerStore`: YAML on
 * disk under `<dataDir>/access-control.yaml`, lazy load on first
 * access, atomic rewrite on every `set` / `delete`.
 *
 * The store does NOT serialise per `clientName` for `set` / `delete`
 * (unlike the owner store): policy edits happen out-of-band from
 * inbound traffic, and a 100% loss-free reload is recoverable from
 * disk so a small race window is acceptable. `evaluate` is pure
 * apart from the owner-store side-effect (bootstrap) the caller
 * already paid for in `LocalChannelBridgeInfra.handleInbound`.
 */
export class LocalAccessControlStore {
    dataDir;
    nowMs;
    options;
    loaded = false;
    loadedSignature;
    policies = new Map();
    /** Serializes every load/save, so a reload never reads a file a save is writing. */
    tail = Promise.resolve();
    logger;
    constructor(dataDir, nowMs, options = {}) {
        this.dataDir = dataDir;
        this.nowMs = nowMs;
        this.options = options;
        // Migration doc §6 (Audit / observability) hard-requires every
        // evaluate() call to emit an audit line. When the caller does not
        // inject a logger we bind the IM-subsystem engineering logger so the
        // production wire path always satisfies the spec even without
        // explicit host wiring. Tests that want a silent store still pass
        // `{ logInfo: () => {}, logWarn: () => {} }`.
        this.logger = options.logger ?? bindAccessControlAuditLogger(imLogger);
    }
    /**
     * Return the persisted policy for `${platform}:${clientName}` (a fresh
     * copy — callers cannot mutate the in-memory map). Falls back to
     * {@link defaultAccessControl} when nothing is on disk.
     */
    async get(platform, clientName) {
        if (!isValidKey(platform, clientName)) {
            return defaultAccessControl();
        }
        await this.load();
        const stored = this.policies.get(buildAccessControlKey(platform, clientName));
        return clonePolicy(stored ?? defaultAccessControl());
    }
    /**
     * True when `${platform}:${clientName}` has an explicit policy entry stored
     * in memory / on disk (including `{ allowedUsers: [] }`), false only when no
     * policy entry has ever been written for that key.
     */
    async hasExplicitPolicy(platform, clientName) {
        if (!isValidKey(platform, clientName))
            return false;
        await this.load();
        return this.policies.has(buildAccessControlKey(platform, clientName));
    }
    /**
     * Upsert the policy. Empty `clientName` is rejected (no-op) to avoid
     * a silent global key. Unknown platforms are also rejected so a typo
     * (`Telegarm`) does not end up persisted under a misspelled key.
     */
    async set(platform, clientName, patch) {
        if (!isValidKey(platform, clientName)) {
            throw new Error(`Invalid access-control key: ${platform}:${clientName}`);
        }
        return this.serialize(async () => {
            await this.refresh();
            const key = buildAccessControlKey(platform, clientName);
            const base = this.policies.get(key) ?? defaultAccessControl();
            const next = normalizePolicy({ ...base, ...patch });
            this.policies.set(key, next);
            await this.save();
            return clonePolicy(next);
        });
    }
    async delete(platform, clientName) {
        if (!isValidKey(platform, clientName))
            return false;
        return this.serialize(async () => {
            await this.refresh();
            const key = buildAccessControlKey(platform, clientName);
            const deleted = this.policies.delete(key);
            if (deleted)
                await this.save();
            return deleted;
        });
    }
    async list() {
        await this.load();
        return [...this.policies.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, policy]) => ({ key, policy: clonePolicy(policy) }));
    }
    /**
     * Initialise the default policy for `${platform}:${clientName}` if
     * (and only if) no entry already exists. Returns `true` when the
     * call actually wrote the default, `false` when an entry was
     * already present (the bind / restore path must NOT overwrite a
     * user-customised policy — that is the migration doc's explicit
     * "不替用户改" invariant).
     *
     * Silently no-ops on invalid keys so a transient bot-name like
     * `undefined` cannot crash a bind path.
     */
    async ensureDefaultPolicy(platform, clientName) {
        if (!isValidKey(platform, clientName))
            return false;
        return this.serialize(async () => {
            await this.refresh();
            const key = buildAccessControlKey(platform, clientName);
            if (this.policies.has(key))
                return false;
            const policy = defaultAccessControl();
            this.policies.set(key, policy);
            await this.save();
            return true;
        });
    }
    /**
     * Run the five gates against `ctx` + the owner resolver. Pure apart
     * from the owner lookup the caller supplies via
     * `resolveOwnerSenderId` — the bridge layer is expected to run
     * `ownerStore.checkAndBootstrap` before calling `evaluate`, so a
     * fresh binding's first DM is bootstrapped into the owner record
     * rather than denied by an un-recorded owner. When
     * owner-checking and no owner is recorded (the resolver returns
     * `undefined`), the gate denies with `owner_only` — same shape as a
     * senderId mismatch — so a caller that forgot to bootstrap fails
     * closed instead of accidentally admitting an un-owned sender.
     */
    async evaluate(input) {
        const { ctx, resolveOwnerSenderId } = input;
        const policy = await this.get(ctx.platform, ctx.clientName);
        const ownerSenderId = resolveOwnerSenderId
            ? await Promise.resolve(resolveOwnerSenderId(ctx.clientName))
            : undefined;
        const result = evaluatePolicy(policy, ctx, ownerSenderId, input.skipMentionPolicy ? { skipMentionPolicy: true } : undefined);
        this.logDecision({ decision: result.decision, policy, ctx, result, ownerSenderId });
        return result;
    }
    logDenyReply(input) {
        this.logger.logWarn(`${ACCESS_CONTROL_LOG_TAG} deny-reply`, {
            decision: 'deny',
            key: input.key,
            platform: input.ctx.platform,
            clientName: input.ctx.clientName,
            chatType: input.ctx.chatType,
            chatId: input.ctx.chatId,
            senderId: input.ctx.senderId,
            hasMention: input.ctx.hasMention === true,
            reason: `access-control:${input.reason}`,
            replyStatus: input.status,
            ...(input.error ? { error: input.error } : {}),
        });
    }
    logDecision(input) {
        const { decision, policy, ctx, result, ownerSenderId } = input;
        const key = buildAccessControlKey(ctx.platform, ctx.clientName);
        const baseFields = {
            decision,
            key,
            platform: ctx.platform,
            clientName: ctx.clientName,
            chatType: ctx.chatType,
            chatId: ctx.chatId,
            senderId: ctx.senderId,
            hasMention: ctx.hasMention === true,
        };
        if (decision === 'deny') {
            const reason = result.reason ? `access-control:${result.reason}` : 'access-control';
            this.logger.logWarn(`${ACCESS_CONTROL_LOG_TAG} decision=deny`, {
                ...baseFields,
                reason,
                policy: policySummary(policy),
                ...(policy.allowedUsers !== 'ALL' ? { ownerSenderId: ownerSenderId ?? null } : {}),
            });
            return;
        }
        // allow path: surface which list matched so the audit line answers
        // "why was this allowed?" without leaking the actual allowlist.
        this.logger.logInfo(`${ACCESS_CONTROL_LOG_TAG} decision=allow`, {
            ...baseFields,
            groupMentionPolicy: policy.groupMentionPolicy,
            allowedUsersMode: policy.allowedUsers === 'ALL' ? 'ALL' : `list(${policy.allowedUsers.length})`,
            allowedGroupsMode: policy.allowedGroups === 'ALL' ? 'ALL' : `list(${policy.allowedGroups.length})`,
            ...(policy.allowedUsers !== 'ALL'
                ? {
                    ownerSenderId: ownerSenderId ?? null,
                }
                : {}),
        });
    }
    /**
     * Re-read the file whenever its on-disk fingerprint changed, so an operator
     * editing `access-control.yaml` takes effect without a restart. An unchanged
     * fingerprint costs one `stat` and no parsing.
     */
    async load() {
        await this.serialize(() => this.refresh());
    }
    /** Run `task` after every earlier load/save settled. */
    async serialize(task) {
        const previous = this.tail;
        let release;
        this.tail = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await task();
        }
        finally {
            release();
        }
    }
    /** Stat, then re-read only when the fingerprint moved. The caller holds the queue. */
    async refresh() {
        const signature = await readFileSignature(this.filePath);
        if (this.loaded && signature === this.loadedSignature)
            return;
        await this.reload(signature);
        this.loaded = true;
    }
    /**
     * Re-read the file into a fresh map. `signature` is the fingerprint taken
     * BEFORE the read, so a write that lands while we read is not swallowed: the
     * next `refresh()` sees a different fingerprint and reads again.
     *
     * A missing file is the documented empty store. Any other read failure, or a
     * YAML that does not parse, keeps the last good policies and warns — an
     * operator's half-typed edit must not silently close every group. The bad
     * fingerprint is remembered so `get()` / `evaluate()` do not re-parse it on
     * every call; the next change to the file reloads.
     */
    async reload(signature) {
        let raw;
        try {
            raw = await readFile(this.filePath, 'utf8');
        }
        catch (err) {
            if (err.code === 'ENOENT') {
                this.policies.clear();
            }
            else {
                this.logger.logWarn(`${ACCESS_CONTROL_LOG_TAG} reload read failed; keeping last policies`, {
                    error: err instanceof Error ? err.message : String(err),
                });
            }
            this.loadedSignature = signature;
            return;
        }
        let next;
        try {
            next = parsePolicyFile(raw);
        }
        catch (err) {
            this.logger.logWarn(`${ACCESS_CONTROL_LOG_TAG} reload parse failed; keeping last policies`, {
                error: err instanceof Error ? err.message : String(err),
            });
            this.loadedSignature = signature;
            return;
        }
        // A fresh map, so a key deleted on disk really disappears instead of
        // lingering from the previous read.
        this.policies.clear();
        for (const [key, policy] of next)
            this.policies.set(key, policy);
        this.loadedSignature = signature;
    }
    /**
     * Rewrite the whole file. The caller holds the queue.
     *
     * Written to a unique temp file in the same directory and renamed over the
     * target, so a reader never sees a half-written file and a crash mid-write
     * cannot truncate the policies on disk.
     */
    async save() {
        const payload = {
            schemaVersion: 1,
            accessControl: Object.fromEntries([...this.policies.entries()]
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([key, policy]) => [key, policy])),
        };
        const dir = dirname(this.filePath);
        await mkdir(dir, { recursive: true });
        const tempPath = join(dir, `.access-control.${process.pid}.${randomUUID()}.tmp`);
        let writtenSignature;
        try {
            await writeFile(tempPath, yaml.dump(payload, { lineWidth: 120, noRefs: true }), 'utf8');
            // The fingerprint of what we wrote, taken before the rename: an external
            // edit that lands around the rename then still shows up as a change.
            writtenSignature = await readFileSignature(tempPath);
            await rename(tempPath, this.filePath);
        }
        catch (err) {
            try {
                await rm(tempPath, { force: true });
            }
            catch {
                // The temp file may never have existed; the original error wins.
            }
            throw err;
        }
        this.loadedSignature = writtenSignature;
        this.loaded = true;
    }
    get filePath() {
        return join(this.dataDir(), 'access-control.yaml');
    }
}
/** Every policy entry in the file; a YAML that does not parse throws. */
function parsePolicyFile(raw) {
    const next = new Map();
    const parsed = yaml.load(raw);
    const accessControl = parsed?.accessControl;
    if (!accessControl || typeof accessControl !== 'object')
        return next;
    for (const [key, value] of Object.entries(accessControl)) {
        if (!value || typeof value !== 'object')
            continue;
        const split = parseAccessControlKey(key);
        if (!split)
            continue;
        // Persisted rows may be partial/legacy shapes; normalizePolicy accepts the
        // raw record and fills defaults.
        next.set(buildAccessControlKey(split.platform, split.clientName), normalizePolicy(value));
    }
    return next;
}
/**
 * A fingerprint of the file on disk. Nanosecond mtime/ctime plus size, so two
 * writes inside the same millisecond are still told apart; `'missing'` when the
 * file is not there.
 */
async function readFileSignature(filePath) {
    try {
        const info = await stat(filePath, { bigint: true });
        const mtime = info.mtimeNs ?? info.mtimeMs;
        const ctime = info.ctimeNs ?? info.ctimeMs;
        return `${mtime}:${ctime}:${info.size}`;
    }
    catch {
        return 'missing';
    }
}
const isValidKey = isValidAccessControlKey;
export { defaultAccessControl } from './access-control-policy.js';
/**
 * Adapter that lifts a plain {@link LocalRuntimeLogger} into the shape
 * {@link LocalAccessControlStore} expects. Used both by the store's
 * default construction path (where the caller doesn't inject a logger)
 * and by explicit host wiring in `host-channels.ts`, which passes the
 * IM-subsystem logger through so AC audit lines land in
 * `im-runtime-*.log` alongside every other IM signal.
 *
 * Kept as a named export (not an inline construction) so a unit test can
 * assert the adapter forwards `chatId` / `senderId` field maps intact.
 */
export function bindAccessControlAuditLogger(localLogger) {
    return {
        logInfo: (message, fields = {}) => localLogger.info(fields, message),
        logWarn: (message, fields = {}) => localLogger.warn(fields, message),
    };
}
//# sourceMappingURL=access-control-store.js.map