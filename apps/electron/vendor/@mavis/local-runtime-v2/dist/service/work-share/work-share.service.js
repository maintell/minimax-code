import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_PLUGIN_MARKETPLACE, pluginIdKey } from '@mavis/shared';
import { hasMiniAppCapability, isValidWorkShareExamples, normalizeWorkShareCode, normalizeWorkShareImages, parseWorkShareSummary, WORK_SHARE_PLUGIN_ARCHIVE_MAX_BYTES, WORK_SHARE_SKILL_ARCHIVE_MAX_BYTES, WORK_SHARE_SUMMARY_JSON_MAX_BYTES, } from '@mavis/shared/work-share';
import { WorkShareConflictKind, WorkShareCreateResult, WorkShareKind, WorkSharePackDiagnosticCode, WorkShareStatus, } from '@mavis/thrift-gen/generated/desktop-service/types';
import { PluginSystemError, settleInBackground, } from '../plugin-system/index.js';
import { isPersonalSkill } from '../skill/index.js';
import { WorkShareError } from './errors.js';
import { pluginConsent, skillConsent } from './install/consent.js';
import { analyzePluginConflict, readStagedPlugin } from './install/plugin-install.js';
import { analyzeSkillConflict, isSameDirectory, readStagedSkillName, writeSharedSkill, } from './install/skill-install.js';
import { downloadVerifiedPackage } from './install/staging.js';
import { SharePackStore, SHARE_PACK_TTL_MS } from './pack/pack-store.js';
import { buildSharePackage, packFailure, toPackDiagnostic } from './pack/packer.js';
import { pluginShareCapabilities, readPluginForShare } from './pack/plugin-pack.js';
import { readSkillDirectoryForShare } from './pack/skill-pack.js';
export const DEFAULT_INSTALL_REPORT_DELAYS_MS = [2_000, 10_000, 30_000];
/** The installed `<name>@local` Plugin no longer matches the conflict the user confirmed. */
const CHANGED_PLUGIN_TARGET = {
    PLUGIN_ALREADY_EXISTS: true,
    PLUGIN_NOT_FOUND: true,
    PLUGIN_UPDATE_UNSUPPORTED: true,
};
const INVALID_PLUGIN_PACKAGE = {
    PLUGIN_IMPORT_INVALID: true,
    PLUGIN_NO_SUPPORTED_CAPABILITY: true,
};
/** Packs, publishes and installs shared works; every byte stays inside the runtime. */
export class WorkShareService {
    options;
    packs;
    staged = new Map();
    reportTimers = new Set();
    closed = false;
    constructor(options) {
        this.options = options;
        this.packs = new SharePackStore(path.join(options.dataDir, 'v2', 'share-pack'), options.nowMs);
    }
    /**
     * Adds the connector catalog name, icon and description to declared Apps. A missing
     * catalog keeps the provider ids; labels never change what the package can do.
     */
    async labelApplications(summary) {
        if (!summary.applications?.length)
            return summary;
        let catalog;
        try {
            catalog = await this.options.cloud.listConnectorCatalog();
        }
        catch {
            return summary;
        }
        const byProvider = new Map(catalog.map((entry) => [entry.provider, entry]));
        return {
            ...summary,
            applications: summary.applications.map((app) => {
                const info = byProvider.get(app.name);
                if (!info)
                    return app;
                const icon = info.logoUrl ? normalizeWorkShareImages([{ url: info.logoUrl }])[0] : undefined;
                return {
                    name: info.displayName || app.name,
                    ...(info.description ? { description: info.description.slice(0, 1000) } : {}),
                    ...(icon ? { iconUrl: icon.url } : {}),
                };
            }),
        };
    }
    async packShareWork(req) {
        this.assertOpen();
        const kind = kindName(req.kind);
        let shareKind = packedShareKind(kind);
        let prepared;
        try {
            const source = kind === 'plugin'
                ? await readPluginForShare(this.options.plugin.pluginsRoot, required(req.pluginName))
                : await readSkillDirectoryForShare(await this.resolvePersonalSkill(req));
            shareKind = packedShareKind(kind, source.summary);
            const summary = await this.labelApplications(source.summary);
            const name = summary.name;
            const built = await buildSharePackage(source.files);
            const maxArchiveBytes = kind === 'plugin'
                ? WORK_SHARE_PLUGIN_ARCHIVE_MAX_BYTES
                : WORK_SHARE_SKILL_ARCHIVE_MAX_BYTES;
            if (built.archive.length > maxArchiveBytes) {
                throw packFailure(WorkSharePackDiagnosticCode.LIMIT_EXCEEDED, `Packed ${kind} archive exceeds ${maxArchiveBytes} bytes`);
            }
            const summaryJson = JSON.stringify(summary);
            if (Buffer.byteLength(summaryJson, 'utf8') > WORK_SHARE_SUMMARY_JSON_MAX_BYTES) {
                throw packFailure(WorkSharePackDiagnosticCode.LIMIT_EXCEEDED, `Work summary exceeds ${WORK_SHARE_SUMMARY_JSON_MAX_BYTES} bytes`);
            }
            if (built.secretHits.length > 0) {
                return { kind, shareKind, name, secretHits: built.secretHits, diagnostics: [] };
            }
            prepared = {
                name,
                archive: built.archive,
                archiveSha256: built.archiveSha256,
                contentDigest: built.contentDigest,
                summaryJson,
            };
        }
        catch (error) {
            if (error instanceof WorkShareError)
                throw error;
            const diagnostic = toPackDiagnostic(error);
            this.options.logger?.warn({
                kind,
                shareKind,
                code: diagnostic.code,
                ...(diagnostic.path ? { path: diagnostic.path } : {}),
                detail: diagnostic.message,
            }, 'Work Share package failed preflight check');
            return { kind, shareKind, secretHits: [], diagnostics: [diagnostic] };
        }
        const pack = await this.stagePreparedPack({ kind, shareKind, ...prepared });
        return { kind, shareKind, name: prepared.name, pack, secretHits: [], diagnostics: [] };
    }
    /** Stages an archive in the local pack store without misreporting storage errors as `UNREADABLE`. */
    async stagePreparedPack(input) {
        try {
            return await this.packs.put(input);
        }
        catch (error) {
            this.options.logger?.warn({
                kind: input.kind,
                shareKind: input.shareKind,
                name: input.name,
                ...extractErrorDiagnostics(error),
            }, 'Work Share pack store write failed');
            throw new WorkShareError('WORK_SHARE_PACK_STORE_FAILED', 'Failed to stage share package', {
                cause: error,
            });
        }
    }
    /**
     * `examples` are the author-confirmed prompts; they replace the manifest prefill in the
     * stored summary. Absent (an older UI) keeps the packed summary as is.
     */
    async publishShareWork(input) {
        this.assertOpen();
        if (!input.requestId.trim()) {
            throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'request_id is required');
        }
        const examples = input.examples?.map((example) => example.trim());
        if (examples && !isValidWorkShareExamples(examples)) {
            throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'Share examples are invalid');
        }
        const { pack, archive } = await this.packs.read(input.packId);
        const summaryJson = examples ? withExamples(pack.summaryJson, examples) : pack.summaryJson;
        const objectKey = await this.options.cloud.uploadPackage(archive, `${pack.name}.zip`);
        const created = await this.options.cloud.createWorkShare({
            requestId: input.requestId,
            kind: pack.shareKind,
            name: pack.name,
            objectKey,
            archiveSha256: pack.archiveSha256,
            contentDigest: pack.contentDigest,
            summaryJson,
        });
        if (created.result === WorkShareCreateResult.OK ||
            created.result === WorkShareCreateResult.UNCHANGED) {
            await this.packs.discard(pack.packId);
        }
        return {
            result: created.result,
            ...(created.item ? { item: created.item } : {}),
            ...(created.secretHits ? { secretHits: created.secretHits } : {}),
        };
    }
    async prepareSharedInstall(input) {
        this.assertOpen();
        const code = requireShareCode(input.code);
        if (!input.versionId.trim()) {
            throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'version_id is required');
        }
        const view = await this.options.cloud.getPublicWorkShare(code);
        if (view.status === WorkShareStatus.REVOKED) {
            throw new WorkShareError('WORK_SHARE_REVOKED', 'The author revoked this share');
        }
        if (view.status === WorkShareStatus.TAKEN_DOWN) {
            throw new WorkShareError('WORK_SHARE_TAKEN_DOWN', 'This share was taken down');
        }
        const grant = await this.options.cloud.authorizeDownload(code, input.versionId);
        const kind = kindName(grant.kind);
        const verified = await downloadVerifiedPackage({
            kind,
            importRoot: this.importRoot(kind),
            expectedArchiveSha256: grant.archiveSha256,
            expectedContentDigest: grant.contentDigest,
            expectedSizeBytes: grant.sizeBytes,
            download: (target) => this.options.cloud.downloadPackage(grant.downloadUrl, target),
        });
        try {
            const { name, consent, conflict } = await this.inspectStaged(grant.kind, verified);
            const stagedId = randomUUID();
            const timer = setTimeout(() => void this.discardSharedInstall(stagedId), SHARE_PACK_TTL_MS);
            timer.unref?.();
            this.staged.set(stagedId, {
                stagedId,
                kind,
                shareKind: grant.kind,
                name,
                code,
                versionId: grant.versionId,
                contentDigest: grant.contentDigest,
                sharerProfileId: view.author?.profileId ?? '',
                verified,
                expiresAtMs: this.options.nowMs() + SHARE_PACK_TTL_MS,
                timer,
            });
            return { stagedId, kind, shareKind: grant.kind, name, consent, conflict };
        }
        catch (error) {
            await rm(verified.container, { recursive: true, force: true });
            throw error;
        }
    }
    async commitSharedInstall(input) {
        this.assertOpen();
        const staged = this.takeStaged(input.stagedId);
        try {
            const localKey = staged.kind === 'plugin'
                ? await this.commitPlugin(staged, input.overwrite)
                : await this.commitSkill(staged, input.overwrite);
            this.reportInstall(staged.code, staged.versionId);
            return { kind: staged.kind, shareKind: staged.shareKind, name: staged.name, localKey };
        }
        finally {
            await rm(staged.verified.container, { recursive: true, force: true });
        }
    }
    async discardSharedInstall(stagedId) {
        const staged = this.staged.get(stagedId);
        if (!staged)
            return;
        this.staged.delete(stagedId);
        clearTimeout(staged.timer);
        await rm(staged.verified.container, { recursive: true, force: true });
    }
    /** Local provenance; records whose work no longer exists are pruned on read. */
    async listShareInstallations() {
        this.assertOpen();
        const installations = [];
        const records = this.options.installations.list();
        // Plugin provenance is keyed by name; the install directory may differ (a replaced
        // `<name>@local` keeps its original directory), so existence is by PluginId.
        const localPluginKeys = records.some((record) => record.kind === 'plugin')
            ? new Set((await this.options.plugin.listInstalledLocalPlugins()).map((plugin) => pluginIdKey(plugin.id)))
            : new Set();
        for (const record of records) {
            const exists = record.kind === 'plugin'
                ? localPluginKeys.has(pluginIdKey({ name: record.localKey, marketplace: LOCAL_PLUGIN_MARKETPLACE }))
                : await skillFileExists(record.localKey);
            if (!exists) {
                this.options.installations.delete(record.kind, record.localKey);
                continue;
            }
            installations.push({
                // Provenance keeps the install layout only, so a Mini App install reads back as PLUGIN.
                kind: record.kind === 'plugin' ? WorkShareKind.PLUGIN : WorkShareKind.SKILL,
                localKey: record.localKey,
                shareCode: record.shareCode,
                versionId: record.versionId,
                contentDigest: record.contentDigest,
                sharerProfileId: record.sharerProfileId,
                installedAtMs: record.installedAtMs,
            });
        }
        return { installations };
    }
    async close() {
        if (this.closed)
            return;
        this.closed = true;
        for (const timer of this.reportTimers)
            clearTimeout(timer);
        this.reportTimers.clear();
        await Promise.allSettled([...this.staged.keys()].map((id) => this.discardSharedInstall(id)));
        await this.packs.close();
    }
    async resolvePersonalSkill(req) {
        const locationUri = required(req.skillLocationUri);
        const entry = (await this.options.skill.listEntries()).find((candidate) => candidate.locationUri === locationUri);
        if (!entry) {
            throw packFailure(WorkSharePackDiagnosticCode.NOT_SHAREABLE, 'Skill was not found');
        }
        const officialHub = await this.options.skill.officialHubInstalledLocationUris();
        if (!isPersonalSkill({
            rootKind: entry.rootKind,
            ...(entry.rootScope ? { rootScope: entry.rootScope } : {}),
            officialHubInstall: officialHub.has(locationUri),
        })) {
            throw packFailure(WorkSharePackDiagnosticCode.NOT_SHAREABLE, 'SHARE_SKILL_NOT_PERSONAL');
        }
        return entry;
    }
    async inspectStaged(shareKind, verified) {
        if (kindName(shareKind) === 'plugin') {
            const plugin = await readStagedPlugin(verified.root, this.options.dataDir);
            // A Mini App label needs a Mini App entry; consent still lists every other capability.
            if (shareKind === WorkShareKind.MINI_APP &&
                !hasMiniAppCapability(pluginShareCapabilities(plugin))) {
                throw new WorkShareError('WORK_SHARE_PACKAGE_INVALID', 'Shared Mini App package has no Mini App entry');
            }
            return {
                name: plugin.name,
                consent: { ...pluginConsent(plugin), kind: shareKind },
                conflict: await analyzePluginConflict({
                    name: plugin.name,
                    pluginsRoot: this.options.plugin.pluginsRoot,
                    installed: await this.options.plugin.listInstalledLocalPlugins(),
                }),
            };
        }
        const { name } = readStagedSkillName(verified.files);
        return {
            name,
            consent: skillConsent(verified.files),
            conflict: await analyzeSkillConflict({
                name,
                globalSkillsRoot: this.options.skill.globalSkillsRoot,
                entries: await this.options.skill.listEntries(),
            }),
        };
    }
    async commitPlugin(staged, overwrite) {
        let undo;
        try {
            const installed = await this.options.plugin.installSharedPlugin({
                stagingRoot: staged.verified.root,
                plugin: await readStagedPlugin(staged.verified.root, this.options.dataDir),
                overwrite,
                commit: async () => {
                    undo = this.options.installations.replace(this.record(staged, 'plugin', staged.name));
                },
                rollback: async () => {
                    undo?.();
                    undo = undefined;
                },
            });
            return installed.name;
        }
        catch (error) {
            if (error instanceof PluginSystemError && CHANGED_PLUGIN_TARGET[error.code] === true) {
                throw new WorkShareError('WORK_SHARE_CONFLICT', 'The installed Plugin with this name changed; prepare the install again', { cause: error });
            }
            if (error instanceof PluginSystemError && INVALID_PLUGIN_PACKAGE[error.code] === true) {
                throw new WorkShareError('WORK_SHARE_PACKAGE_INVALID', error.message, { cause: error });
            }
            throw error;
        }
    }
    async commitSkill(staged, overwrite) {
        const conflict = await analyzeSkillConflict({
            name: staged.name,
            globalSkillsRoot: this.options.skill.globalSkillsRoot,
            entries: await this.options.skill.listEntries(),
        });
        if (conflict.kind === WorkShareConflictKind.BLOCKED ||
            (conflict.kind === WorkShareConflictKind.OVERWRITABLE && !overwrite)) {
            throw new WorkShareError('WORK_SHARE_CONFLICT', 'A Skill with this name already exists');
        }
        const hubInstalled = await this.options.skill.hubInstalledLocationUris();
        const write = await writeSharedSkill({
            stagedRoot: staged.verified.root,
            globalSkillsRoot: this.options.skill.globalSkillsRoot,
            quarantineRoot: path.join(this.importRoot('skill'), 'quarantine'),
            name: staged.name,
            overwrite,
        });
        let undo;
        let locationUri;
        try {
            await this.options.skill.refreshAfterWrite();
            locationUri = await this.writtenSkillLocation(staged.name, write.skillDir);
            undo = this.options.installations.replace(this.record(staged, 'skill', locationUri));
        }
        catch (error) {
            undo?.();
            await write.rollback();
            await ignoreFailure(() => this.options.skill.refreshAfterWrite());
            throw error;
        }
        await write.finalize();
        if (hubInstalled.has(locationUri)) {
            // The Skill Hub copy was replaced; its Market identity no longer describes it.
            try {
                await this.options.skill.forgetHubInstall(staged.name);
            }
            catch (error) {
                this.options.logger?.warn({ errorType: error instanceof Error ? error.name : typeof error }, 'Work Share could not clear the replaced Skill Hub record');
            }
        }
        return locationUri;
    }
    /** The refreshed global entry whose directory is the one just written. */
    async writtenSkillLocation(name, skillDir) {
        for (const entry of await this.options.skill.listEntries()) {
            if (entry.rootKind === 'global' &&
                entry.name === name &&
                (await isSameDirectory(entry.skillDir, skillDir))) {
                return entry.locationUri;
            }
        }
        throw new WorkShareError('WORK_SHARE_PACKAGE_INVALID', 'Shared Skill was not readable');
    }
    record(staged, kind, localKey) {
        return {
            kind,
            localKey,
            shareCode: staged.code,
            versionId: staged.versionId,
            contentDigest: staged.contentDigest,
            sharerProfileId: staged.sharerProfileId,
            installedAtMs: this.options.nowMs(),
        };
    }
    /** Install counting is best-effort and never blocks or fails the local install. */
    reportInstall(code, versionId, attempt = 0) {
        settleInBackground((async () => {
            try {
                await this.options.cloud.recordInstall(code, versionId);
            }
            catch {
                const delay = this.options.installReportDelaysMs[attempt];
                if (delay === undefined || this.closed)
                    return;
                const timer = setTimeout(() => {
                    this.reportTimers.delete(timer);
                    if (!this.closed)
                        this.reportInstall(code, versionId, attempt + 1);
                }, delay);
                timer.unref?.();
                this.reportTimers.add(timer);
            }
        })());
    }
    takeStaged(stagedId) {
        const staged = this.staged.get(stagedId);
        if (staged) {
            this.staged.delete(stagedId);
            clearTimeout(staged.timer);
        }
        if (!staged || staged.expiresAtMs <= this.options.nowMs()) {
            if (staged)
                settleInBackground(rm(staged.verified.container, { recursive: true, force: true }));
            throw new WorkShareError('WORK_SHARE_STAGED_EXPIRED', 'Install preview expired; reopen it');
        }
        return staged;
    }
    importRoot(kind) {
        return kind === 'plugin'
            ? this.options.plugin.importRoot
            : path.join(this.options.dataDir, 'v2', 'skill-import');
    }
    assertOpen() {
        if (this.closed) {
            throw new WorkShareError('WORK_SHARE_CLOUD_UNAVAILABLE', 'Work Share is closed');
        }
    }
}
function requireShareCode(value) {
    const code = normalizeWorkShareCode(value);
    if (!code)
        throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'Share code is invalid');
    return code;
}
/** A Plugin entry with a Mini App entry shares as a Mini App; its content, not the entry, decides. */
function packedShareKind(kind, summary) {
    if (kind === 'skill')
        return WorkShareKind.SKILL;
    return hasMiniAppCapability(summary?.capabilities)
        ? WorkShareKind.MINI_APP
        : WorkShareKind.PLUGIN;
}
/** The packed summary with the author-confirmed examples; the local work is never touched. */
function withExamples(summaryJson, examples) {
    if (!parseWorkShareSummary(summaryJson)) {
        throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'Packed summary is unreadable');
    }
    const summary = JSON.parse(summaryJson);
    const merged = JSON.stringify({ ...summary, examples });
    if (Buffer.byteLength(merged, 'utf8') > WORK_SHARE_SUMMARY_JSON_MAX_BYTES) {
        throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'Work summary is too large');
    }
    return merged;
}
/** Install layout by resource kind; an unknown (newer) kind is never installed as a Plugin. */
function kindName(kind) {
    if (kind === WorkShareKind.PLUGIN || kind === WorkShareKind.MINI_APP)
        return 'plugin';
    if (kind === WorkShareKind.SKILL)
        return 'skill';
    throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'Work kind is unsupported');
}
function required(value) {
    const trimmed = value?.trim();
    if (!trimmed)
        throw new WorkShareError('WORK_SHARE_INVALID_REQUEST', 'Work is not specified');
    return trimmed;
}
async function skillFileExists(locationUri) {
    try {
        await lstat(fileURLToPath(locationUri.replace(/^files:/u, 'file:')));
        return true;
    }
    catch {
        return false;
    }
}
function extractErrorDiagnostics(error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    return {
        ...(typeof code === 'string' ? { errorCode: code } : {}),
        detail: error instanceof Error ? error.message : String(error),
    };
}
async function ignoreFailure(operation) {
    try {
        await operation();
    }
    catch {
        // Best-effort cleanup; the primary failure is already being reported.
    }
}
//# sourceMappingURL=work-share.service.js.map