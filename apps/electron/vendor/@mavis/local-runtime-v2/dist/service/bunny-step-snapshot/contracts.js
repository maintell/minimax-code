/**
 * Bunny step snapshots: what Bunny's prompt-facing state looked like at each of its recent turns,
 * kept for the last N turns only, so a light fork can rerun Bunny from a past turn with the
 * memory, space briefs, ledger and task list it had then.
 *
 * On-disk layout (outside dataDir, next to the shadow runs):
 *   meta.json                  {schemaVersion, dataDir, createdAtMs}
 *   steps/<stepId>.json        one StepManifest per Bunny turn (stepId = zero-padded seq)
 *   blobs/<aa>/<sha256>.gz     gzip of a file or a JSON table dump, shared between steps
 *
 * Blobs are content-addressed and read-only (0444): a file or table that did not change between
 * turns costs nothing. Pruning drops the oldest manifests and every blob no kept manifest uses.
 */
export const STEP_SNAPSHOT_SCHEMA_VERSION = 1;
export const TABLE_CHUNK_ROWS = 64;
//# sourceMappingURL=contracts.js.map