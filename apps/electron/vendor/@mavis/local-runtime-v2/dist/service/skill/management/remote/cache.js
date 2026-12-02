import { normalizeRepoPath } from './archive.js';
import { resolveRemoteArchiveCandidates } from './github.js';
const REMOTE_SKILL_PREVIEW_CACHE_TTL_MS = 10 * 60 * 1000;
const REMOTE_SKILL_PREVIEW_CACHE_MAX = 8;
export class RemoteSkillPreviewCache {
    nowMs;
    entries = new Map();
    constructor(nowMs) {
        this.nowMs = nowMs;
    }
    read(lookups) {
        const now = this.nowMs();
        for (const lookup of lookups) {
            const entry = this.entries.get(lookup.key);
            if (!entry)
                continue;
            if (entry.expiresAtMs <= now) {
                this.entries.delete(lookup.key);
                continue;
            }
            if (!lookup.scope)
                return { promise: entry.promise };
            if (scopeCovers(entry.scope, lookup.scope)) {
                return { promise: entry.promise, scope: lookup.scope };
            }
        }
        return undefined;
    }
    write(keys, promise, scope) {
        const entry = {
            expiresAtMs: this.nowMs() + REMOTE_SKILL_PREVIEW_CACHE_TTL_MS,
            promise,
            ...(scope ? { scope } : {}),
        };
        for (const key of keys)
            this.entries.set(key, entry);
        this.trim();
        return entry;
    }
    deleteEntry(entry) {
        for (const [key, cached] of this.entries) {
            if (cached === entry)
                this.entries.delete(key);
        }
    }
    trim() {
        const uniqueEntries = new Set(this.entries.values());
        if (uniqueEntries.size <= REMOTE_SKILL_PREVIEW_CACHE_MAX)
            return;
        const oldestEntries = [...uniqueEntries].sort((a, b) => a.expiresAtMs - b.expiresAtMs);
        for (const entry of oldestEntries.slice(0, uniqueEntries.size - REMOTE_SKILL_PREVIEW_CACHE_MAX)) {
            this.deleteEntry(entry);
        }
    }
}
/**
 * Probes for a request: its own URL key first, then the repository keys of every ref/path
 * split the URL could mean, each with the sub-path that split would scan.
 */
export function remoteSkillCacheLookups(sourceUrl, ref) {
    const lookups = [{ key: remoteSkillUrlCacheKey(sourceUrl, ref) }];
    for (const archive of resolveRemoteArchiveCandidates(sourceUrl, ref)) {
        const scope = {
            hintSubPath: archive.scanHintSubPath ?? archive.repoInfo.hint_sub_path,
            exact: archive.exactHintSubPath ?? false,
        };
        for (const key of repoInfoCacheKeys(archive.repoInfo))
            lookups.push({ key, scope });
    }
    return lookups;
}
/**
 * Keys for a finished scan. Repository keys come only from the ref the download actually
 * resolved, never from unverified ref/path splits of the URL: two URLs whose branches share a
 * leading segment (`feat/a/...` and `feat/b/...`) would otherwise share `branch:feat`.
 */
export function remoteSkillResolvedCacheKeys(sourceUrl, repoInfo, ref) {
    return [remoteSkillUrlCacheKey(sourceUrl, ref), ...repoInfoCacheKeys(repoInfo)];
}
/** Sub-path a finished scan of `sourceUrl` covered. */
export function remoteSkillResolvedScope(sourceUrl, repoInfo, ref) {
    return {
        hintSubPath: repoInfo.hint_sub_path,
        exact: resolveRemoteArchiveCandidates(sourceUrl, ref)[0]?.exactHintSubPath ?? false,
    };
}
/**
 * Projects a cached scan of a covering sub-path onto the request: keep only candidates inside
 * `scope` and describe the request's own URL and sub-path. Returns undefined when nothing is
 * left, so the caller downloads instead of reusing another URL's candidates.
 */
export function narrowRemoteSkillScan(result, sourceUrl, scope) {
    const hint = normalizeRepoPath(scope.hintSubPath);
    const candidates = result.candidates.filter((candidate) => {
        const subPath = normalizeRepoPath(candidate.sub_path);
        if (scope.exact)
            return subPath === hint;
        return isWithinRepoPath(subPath, hint);
    });
    if (candidates.length === 0)
        return undefined;
    const repoInfo = { ...result.repoInfo, source_url: sourceUrl };
    delete repoInfo.hint_sub_path;
    if (scope.hintSubPath)
        repoInfo.hint_sub_path = scope.hintSubPath;
    return { candidates, repoInfo };
}
export function remoteSkillUrlCacheKey(sourceUrl, ref) {
    return `url:${sourceUrl}|ref:${ref ?? ''}`;
}
export function remoteSkillInstallHint(sourceUrl, ref) {
    return resolveRemoteArchiveCandidates(sourceUrl, ref)[0]?.scanHintSubPath;
}
function scopeCovers(covered, requested) {
    if (!covered)
        return false;
    const coveredHint = normalizeRepoPath(covered.hintSubPath);
    const requestedHint = normalizeRepoPath(requested.hintSubPath);
    // Exact scans skip nested skill directories, so they only stand in for the identical scan.
    if (covered.exact || requested.exact) {
        return covered.exact === requested.exact && coveredHint === requestedHint;
    }
    return isWithinRepoPath(requestedHint, coveredHint);
}
function isWithinRepoPath(path, root) {
    if (root === undefined)
        return true;
    return path !== undefined && (path === root || path.startsWith(`${root}/`));
}
function repoInfoCacheKeys(repoInfo) {
    const repoUrl = normalizeRepoUrl(repoInfo.repo_url ?? repoInfo.source_url);
    if (!repoUrl)
        return [];
    return [
        ...(repoInfo.sha ? [`repo:${repoUrl}|sha:${repoInfo.sha}`] : []),
        ...(repoInfo.branch ? [`repo:${repoUrl}|branch:${repoInfo.branch}`] : []),
    ];
}
function normalizeRepoUrl(value) {
    if (!value)
        return undefined;
    try {
        const url = new URL(value);
        const hostname = url.hostname.toLowerCase();
        if (hostname === 'github.com' || hostname === 'www.github.com') {
            const [owner, repo] = url.pathname.split('/').filter(Boolean);
            if (owner && repo)
                return `https://github.com/${owner}/${repo.replace(/\.git$/iu, '')}`;
        }
    }
    catch {
        // Fall through to conservative string normalization.
    }
    return value.replace(/\/+$/u, '').replace(/\.git$/iu, '');
}
//# sourceMappingURL=cache.js.map