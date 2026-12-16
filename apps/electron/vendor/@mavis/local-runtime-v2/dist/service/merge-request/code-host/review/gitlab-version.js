/**
 * Which GitLab release a host runs, read once in a while from GET /version. The
 * only version-dependent behaviour is asking for changes in a review: the draft
 * notes API takes `reviewer_state` from GitLab 19.2 on (lib/api/draft_notes.rb
 * has no such parameter in v19.1.11-ee and earlier tags), and GraphQL has no
 * mutation that records it.
 */
import { asRecord, asString, callApi, jsonBody } from '../adapter.js';
import { CodeHostRequestError } from '../cli-runner.js';
/** The first GitLab release whose draft_notes/bulk_publish takes reviewer_state. */
const REVIEWER_STATE_SINCE = { major: 19, minor: 2 };
/** The first GitLab release with GET /projects/:id/uploads/:secret/:filename. */
const UPLOADS_API_SINCE = { major: 17, minor: 4 };
/** A host upgrades rarely; a day-old answer only delays a new feature showing up. */
const VERSION_TTL_MS = 6 * 3_600_000;
/** A failed read counts as an old release, and is tried again sooner. */
const FAILED_READ_TTL_MS = 10 * 60_000;
const MAX_HOSTS = 50;
/**
 * The release of each GitLab host. The one piece of state kept across requests
 * besides the gateway's caches; a read that fails answers `undefined`.
 */
export class GitLabVersions {
    nowMs;
    known = new Map();
    reading = new Map();
    constructor(nowMs) {
        this.nowMs = nowMs;
    }
    /** Whether the host's draft notes API records "changes requested". False when unknown. */
    async canRequestChanges(host, call) {
        const release = await this.release(host, call);
        return release !== undefined && atLeast(release, REVIEWER_STATE_SINCE);
    }
    /**
     * Whether the host exposes the Markdown uploads download API (GitLab 17.4+).
     * `'unknown'` means `GET /version` failed, so callers keep retryable failure
     * semantics instead of mistaking a transient outage for an older release.
     */
    async uploadSupport(host, call) {
        const release = await this.release(host, call);
        if (!release)
            return 'unknown';
        return atLeast(release, UPLOADS_API_SINCE) ? 'supported' : 'unsupported';
    }
    async release(host, call) {
        const known = this.known.get(host);
        const now = this.nowMs();
        if (known && now - known.atMs < (known.release ? VERSION_TTL_MS : FAILED_READ_TTL_MS))
            return known.release;
        let reading = this.reading.get(host);
        if (!reading) {
            reading = this.read(host, call);
            this.reading.set(host, reading);
        }
        return reading;
    }
    async read(host, call) {
        let release;
        try {
            release = parseGitLabVersion(asString(asRecord(jsonBody(await callApi(call, { host, path: 'version' })))?.['version']));
        }
        catch (error) {
            // A rate limit is the host's to enforce on every request; it is not an old release.
            if (error instanceof CodeHostRequestError && error.kind === 'rate_limited') {
                this.reading.delete(host);
                throw error;
            }
            release = undefined;
        }
        this.known.delete(host);
        this.known.set(host, { ...(release ? { release } : {}), atMs: this.nowMs() });
        while (this.known.size > MAX_HOSTS) {
            const oldest = this.known.keys().next().value;
            if (oldest === undefined)
                break;
            this.known.delete(oldest);
        }
        this.reading.delete(host);
        return release;
    }
}
/**
 * Major and minor of a GitLab version such as "17.1.8-jh" or "19.2.0-ee".
 * @internal Exported only for focused tests.
 */
export function parseGitLabVersion(value) {
    const match = /^(\d+)\.(\d+)/u.exec(value ?? '');
    if (!match)
        return undefined;
    return { major: Number(match[1]), minor: Number(match[2]) };
}
function atLeast(release, wanted) {
    return (release.major > wanted.major ||
        (release.major === wanted.major && release.minor >= wanted.minor));
}
//# sourceMappingURL=gitlab-version.js.map