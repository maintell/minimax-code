/**
 * Session partitions of the embedded browser surfaces. Kept dependency-free so
 * callers that only need the names (e.g. Settings > Storage) do not load the
 * browser controller.
 */
export let EMBEDDED_BROWSER_PARTITION = 'persist:mavis-browser';
/** Mini App pages get their own storage and the only webRequest hook that adds loopback auth. */
export let MINIAPP_BROWSER_PARTITION = 'persist:mavis-miniapp';
