/**
 * Work Share publish limits enforced by archon_server `CreateWorkShare`; the client
 * checks them at pack time so an oversized work never reaches the upload.
 */
/** Compressed Skill package (`pkg.go` `skillMaxBytes`). */
export const WORK_SHARE_SKILL_ARCHIVE_MAX_BYTES = 10 * 1024 * 1024;
/** Compressed Plugin package (`digest.go` `MaxArchiveBytes`). */
export const WORK_SHARE_PLUGIN_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
/** UTF-8 byte length of `summary_json` (`create.go` `maxSummaryJSONBytes`). */
export const WORK_SHARE_SUMMARY_JSON_MAX_BYTES = 256 * 1024;
//# sourceMappingURL=limits.js.map