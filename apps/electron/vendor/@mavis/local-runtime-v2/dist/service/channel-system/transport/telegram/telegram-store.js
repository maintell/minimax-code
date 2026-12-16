/**
 * Telegram channel binding store and persisted-record codec.
 *
 * Migration copy (MR1): store half of v1 `channels/telegram.ts` (the v1 file
 * mixed Store + HTTP Api + outbound client; proposal §4 requires the split).
 * Owns `telegram-channel.yaml` persistence and record normalization. The
 * HTTP Api surface stays with v1 until MR3; the outbound client moves with
 * the transport adapter batch.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { readFirstString } from '../../record-read.js';
import { generateTelegramOwnerClaimCode, isTelegramOwnerClaimCode, telegramOwnerClaimCodeMatches, } from './telegram-claim-code.js';
/** A persisted disabled or disconnected SDK row is not a transport credential. */
export function isUsableTelegramBinding(record) {
    if (!record?.enabled || !record.connected || record.mode !== 'sdk')
        return false;
    return Boolean(record.botToken.trim());
}
export class LocalTelegramChannelStore {
    dataDir;
    nowMs;
    loaded = false;
    bindings = new Map();
    familyHook;
    constructor(dataDir, nowMs) {
        this.dataDir = dataDir;
        this.nowMs = nowMs;
    }
    /** Install the shared primary-family write seam (plan §5.2). */
    setFamilyMutationHook(hook) {
        this.familyHook = hook;
    }
    /** True only while the host has installed a trusted primary-family hook. */
    async isPrimaryFamilyAgent(agentName, kind = 'bind') {
        return (await this.familyHook?.isPrimaryFamilyAgent(agentName.trim(), kind)) === true;
    }
    async bind(input) {
        await this.load();
        const agentName = input.agentName.trim();
        const clientId = telegramClientId(agentName);
        const existing = this.bindings.get(clientId);
        const now = this.nowMs();
        // Staged disabled for the primary family — see `feishu.ts` bind().
        const primaryFamily = input.suppressFamilyMutation !== true && (await this.isPrimaryFamilyAgent(agentName));
        const record = buildTelegramBindingRecord({
            input,
            clientId,
            agentName,
            existing,
            now,
            primaryFamily,
        });
        this.bindings.set(clientId, record);
        await this.save();
        if (primaryFamily) {
            await this.familyHook?.afterMutation({ agentName, kind: 'bind' });
        }
        return { ...(this.bindings.get(clientId) ?? record) };
    }
    /**
     * Issue a fresh one-time claim code and revoke any previous proof, so a new
     * credential or a re-bound bot can never be driven by its former owner.
     */
    async resetOwnerClaim(agentName, input) {
        await this.load();
        const clientId = telegramClientId(agentName.trim());
        const existing = this.bindings.get(clientId);
        if (!existing)
            return undefined;
        const record = {
            ...existing,
            ...(input?.botId?.trim() ? { botId: input.botId.trim() } : {}),
            pendingOwnerClaimCode: generateTelegramOwnerClaimCode(),
            updatedAt: this.nowMs(),
        };
        delete record.verifiedOwner;
        this.bindings.set(clientId, record);
        await this.save();
        return { ...record };
    }
    /**
     * The binding's unconsumed claim code, generating one when the record has
     * none. Used to backfill a legacy binding that was bound before ownership
     * was decided at bind time.
     */
    async ensurePendingOwnerClaimCode(agentName) {
        await this.load();
        const clientId = telegramClientId(agentName.trim());
        const existing = this.bindings.get(clientId);
        if (!existing)
            return undefined;
        if (existing.pendingOwnerClaimCode)
            return existing.pendingOwnerClaimCode;
        const record = {
            ...existing,
            pendingOwnerClaimCode: generateTelegramOwnerClaimCode(),
            updatedAt: this.nowMs(),
        };
        this.bindings.set(clientId, record);
        await this.save();
        return record.pendingOwnerClaimCode;
    }
    /**
     * Consume the binding's claim code. `not_pending` means there is nothing to
     * claim (already claimed, or never issued); `mismatch` means the presented
     * code is wrong. Only a match clears the code and records the proof.
     */
    async claimOwnerWithCode(input) {
        await this.load();
        const clientId = telegramClientId(input.agentName.trim());
        const existing = this.bindings.get(clientId);
        const pending = existing?.pendingOwnerClaimCode;
        if (!existing || !pending)
            return { ok: false, reason: 'not_pending' };
        const presented = input.code.trim().toUpperCase();
        if (!telegramOwnerClaimCodeMatches(pending, presented)) {
            return { ok: false, reason: 'mismatch' };
        }
        const now = this.nowMs();
        const record = {
            ...existing,
            updatedAt: now,
            verifiedOwner: {
                source: 'telegram-claim',
                userId: input.userId,
                ...(input.botId ? { botId: input.botId } : {}),
                claimedAt: now,
            },
        };
        delete record.pendingOwnerClaimCode;
        this.bindings.set(clientId, record);
        await this.save();
        return { ok: true, record: { ...record } };
    }
    /**
     * Whether `ctx` is the verified owner of a Telegram binding. A BotFather
     * token says nothing about who owns the bot, so the only accepted proof is
     * the claim this binding itself issued.
     *
     * `_mode` keeps the shared `checkCoordinatorCreator` shape; Telegram stores
     * no creator chat id, so inbound / delivery / grant all need the same
     * private-chat + sender proof.
     */
    async checkCreator(ctx, _mode) {
        await this.load();
        if (ctx.platform !== 'telegram' || ctx.chatType !== 'private' || !ctx.chatId)
            return false;
        const record = this.bindings.get(ctx.clientName);
        if (!isUsableTelegramBinding(record))
            return false;
        const verified = record.verifiedOwner;
        if (verified?.source !== 'telegram-claim')
            return false;
        // A bot that changed identity since the claim cannot be driven by it.
        if (verified.botId && record.botId && verified.botId !== record.botId)
            return false;
        return ctx.senderId === verified.userId;
    }
    async unbind(agentName, options) {
        await this.load();
        const trimmed = agentName.trim();
        const existing = this.bindings.get(telegramClientId(trimmed));
        const deleted = this.bindings.delete(telegramClientId(trimmed));
        if (deleted)
            await this.save();
        if (existing &&
            deleted &&
            options?.suppressFamilyMutation !== true &&
            (await this.isPrimaryFamilyAgent(trimmed, 'unbind')) === true) {
            const identity = existing.botToken.trim();
            await this.familyHook?.afterMutation({
                agentName: trimmed,
                kind: 'unbind',
                unbound: { enabled: existing.enabled, ...(identity ? { identity } : {}) },
            });
        }
        return deleted;
    }
    /** Copy one binding's whole credential group onto another agentName. */
    async cloneBindingForAgent(input) {
        await this.load();
        const source = this.bindings.get(telegramClientId(input.fromAgentName.trim()));
        if (!source)
            return undefined;
        const toAgentName = input.toAgentName.trim();
        const clientId = telegramClientId(toAgentName);
        const existing = this.bindings.get(clientId);
        const record = {
            ...source,
            clientId,
            agentName: toAgentName,
            enabled: input.enabled,
            createdAt: existing?.createdAt ?? source.createdAt,
            updatedAt: this.nowMs(),
        };
        this.bindings.set(clientId, record);
        await this.save();
        return { ...record };
    }
    /** Flip one record's `enabled` flag without touching its credentials. */
    async setEnabled(agentName, enabled) {
        await this.load();
        const clientId = telegramClientId(agentName.trim());
        const existing = this.bindings.get(clientId);
        if (!existing)
            return undefined;
        if (existing.enabled === enabled)
            return { ...existing };
        const record = { ...existing, enabled, updatedAt: this.nowMs() };
        this.bindings.set(clientId, record);
        await this.save();
        return { ...record };
    }
    async get(agentName) {
        await this.load();
        const record = this.bindings.get(telegramClientId(agentName.trim()));
        return record ? { ...record } : undefined;
    }
    /**
     * Expose the configured data dir so peer components (e.g. the attachment
     * downloader) can scope their on-disk artefacts under the same root.
     * The accessor is read-only — direct mutation of the YAML store is the
     * store's responsibility.
     */
    getDataDir() {
        return this.dataDir();
    }
    async list() {
        await this.load();
        return [...this.bindings.values()]
            .sort((a, b) => a.clientId.localeCompare(b.clientId))
            .map((record) => ({ ...record }));
    }
    async load() {
        if (this.loaded)
            return;
        this.loaded = true;
        // v1 semantics: any read failure (first boot included) starts empty.
        let raw;
        try {
            raw = await readFile(this.filePath, 'utf8');
        }
        catch {
            return;
        }
        if (!raw)
            return;
        const parsed = yaml.load(raw);
        const bindings = parsed?.bindings;
        if (!bindings || typeof bindings !== 'object')
            return;
        for (const [clientId, value] of Object.entries(bindings)) {
            const record = normalizeTelegramBinding(clientId, value);
            if (record)
                this.bindings.set(record.clientId, record);
        }
    }
    async save() {
        const payload = {
            schemaVersion: 1,
            bindings: Object.fromEntries([...this.bindings.entries()].sort(([left], [right]) => left.localeCompare(right))),
        };
        await mkdir(dirname(this.filePath), { recursive: true });
        await writeFile(this.filePath, yaml.dump(payload, { lineWidth: 120, noRefs: true }), {
            encoding: 'utf8',
            mode: 0o600,
        });
        // Explicit chmod — on some filesystems (e.g. FAT32 mounts inside CI) the
        // `mode` option is silently ignored.
        await chmod(this.filePath, 0o600);
    }
    get filePath() {
        return join(this.dataDir(), 'telegram-channel.yaml');
    }
}
/**
 * Write-side record assembly for bind(). A re-bind of the same credential
 * keeps its claim state; the caller decides whether the owner has to be
 * re-proved (see {@link LocalTelegramChannelStore.resetOwnerClaim}).
 */
function buildTelegramBindingRecord(build) {
    const { input, clientId, agentName, existing, now, primaryFamily } = build;
    const botId = (input.botId ?? existing?.botId)?.trim();
    return {
        clientId,
        agentName,
        botToken: input.botToken.trim(),
        ...(input.botName?.trim() ? { botName: input.botName.trim() } : {}),
        ...(botId ? { botId } : {}),
        ...(existing?.pendingOwnerClaimCode
            ? { pendingOwnerClaimCode: existing.pendingOwnerClaimCode }
            : {}),
        ...(existing?.verifiedOwner ? { verifiedOwner: existing.verifiedOwner } : {}),
        connected: true,
        enabled: !primaryFamily,
        mode: input.mode ?? 'sdk',
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
    };
}
export function telegramClientId(agentName) {
    return `telegram:${agentName.trim() || 'mavis'}`;
}
function normalizeTelegramBinding(fallbackClientId, value) {
    if (!isRecord(value))
        return undefined;
    const agentName = readFirstString(value, ['agentName', 'agentId', 'agent']);
    const botToken = readFirstString(value, ['botToken', 'token']);
    if (!agentName || !botToken)
        return undefined;
    return {
        clientId: readFirstString(value, ['clientId']) ?? fallbackClientId,
        agentName,
        botToken,
        ...(readFirstString(value, ['botName'])
            ? { botName: readFirstString(value, ['botName']) }
            : {}),
        ...(readFirstString(value, ['botId']) ? { botId: readFirstString(value, ['botId']) } : {}),
        ...readPersistedOwnerClaim(value),
        ...normalizePersistedTelegramState(value),
        createdAt: readNumber(value.createdAt) ?? Date.now(),
        updatedAt: readNumber(value.updatedAt) ?? Date.now(),
    };
}
/**
 * Persisted claim state. Both halves are validated strictly: a code outside
 * the alphabet is dropped rather than compared, and a `verifiedOwner` row is
 * only read when it carries `source: 'telegram-claim'` plus a sender and a
 * claim timestamp, so a hand-edited or legacy YAML cannot invent a proof.
 */
function readPersistedOwnerClaim(value) {
    const pendingOwnerClaimCode = value.pendingOwnerClaimCode;
    const proof = value.verifiedOwner;
    const userId = isRecord(proof) ? readFirstString(proof, ['userId']) : undefined;
    const claimedAt = isRecord(proof) ? readNumber(proof.claimedAt) : undefined;
    const botId = isRecord(proof) ? readFirstString(proof, ['botId']) : undefined;
    return {
        ...(isTelegramOwnerClaimCode(pendingOwnerClaimCode) ? { pendingOwnerClaimCode } : {}),
        ...(isRecord(proof) && proof.source === 'telegram-claim' && userId && claimedAt !== undefined
            ? {
                verifiedOwner: {
                    source: 'telegram-claim',
                    userId,
                    ...(botId ? { botId } : {}),
                    claimedAt,
                },
            }
            : {}),
    };
}
function normalizePersistedTelegramState(value) {
    const mode = value.mode === 'sdk' ? 'sdk' : 'mock';
    if (mode === 'mock')
        return { mode, connected: false, enabled: false };
    return { mode, connected: value.connected !== false, enabled: value.enabled !== false };
}
function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function readNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string') {
        const parsed = Number(value);
        if (Number.isFinite(parsed))
            return parsed;
    }
    return undefined;
}
//# sourceMappingURL=telegram-store.js.map