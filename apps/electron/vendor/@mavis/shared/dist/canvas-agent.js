/** Structured data read, edited and exported by optional desktop canvas bindings.
 * Children of a frame use frame-relative coordinates in the tool contract.
 * The editor translates these to the absolute coordinates stored in the local document.
 */
/** Tool names. */
export const CANVAS_AGENT_TOOL_NAMES = {
    read: 'canvas_read',
    edit: 'canvas_edit',
    export: 'canvas_export',
};
export const CANVAS_AGENT_LIMITS = {
    maxEffectSize: 10_000,
    /** Atomic document edits in a batch. */
    maxOperations: 200,
    maxUpdateTargets: 400,
    /** Frames listed by one `canvas_read`; more set `truncated`. */
    maxReadFrames: 100,
    /** Layers listed by one `canvas_read`; more set `truncated`. */
    maxReadLayers: 400,
    defaultReadLimit: 50,
    /** Characters of plain text per text layer in summary reads. */
    maxReadTextChars: 120,
    maxReadNameChars: 80,
    /** Selected and visible layers carried in the per-turn canvas context. */
    maxTurnContextItems: 10,
    /** Longest edge of a `canvas_read` preview image. */
    maxPreviewEdgePx: 1600,
    /** Frames one `canvas_read` reads, and previews, through `frameIds`. */
    maxPreviewFrames: 6,
    /** Layers exported by one `canvas_export`. */
    maxExportItems: 20,
    /** Longest edge of an exported PNG (matches the existing frame export cap). */
    maxExportEdgePx: 4096,
    /** Base64 characters of one image in a response. */
    maxImageBase64Chars: 16 * 1024 * 1024,
    /** Base64 characters of all images in one response. */
    maxResponseBase64Chars: 48 * 1024 * 1024,
};
// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------
export const CANVAS_AGENT_LAYER_TYPES = [
    'frame',
    'group',
    'text',
    'rect',
    'ellipse',
    'line',
    'arrow',
    'pen',
    'file',
];
/** Layer kinds that can be created on the canvas. */
export const CANVAS_AGENT_CREATE_TYPES = [
    'frame',
    'text',
    'rect',
    'ellipse',
    'line',
    'arrow',
    'pen',
];
/** Font ids accepted for `fontFamily` besides a raw CSS font stack. */
export const CANVAS_AGENT_FONT_IDS = [
    'system',
    'helvetica',
    'georgia',
    'songti',
    'menlo',
    'cjk-sans',
    'humanist',
    'book-serif',
];
// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
export const CANVAS_AGENT_ERROR_CODES = [
    'CANVAS_UNAVAILABLE',
    'CANVAS_BUSY',
    'INVALID_OPERATION',
    'LAYER_NOT_FOUND',
    'FILE_UNAVAILABLE',
    'PERSISTENCE_FAILED',
    'TIMEOUT',
    'RESULT_TOO_LARGE',
];
export function isCanvasAgentErrorCode(value) {
    return (typeof value === 'string' && CANVAS_AGENT_ERROR_CODES.includes(value));
}
export function canvasFailureDetails(value) {
    if (!value ||
        typeof value !== 'object' ||
        !('code' in value) ||
        !isCanvasAgentErrorCode(value.code))
        return undefined;
    const step = 'step' in value ? value.step : undefined;
    return {
        code: value.code,
        ...(typeof step === 'number' &&
            Number.isInteger(step) &&
            step > 0 &&
            step <= CANVAS_AGENT_LIMITS.maxOperations
            ? { step }
            : {}),
    };
}
export function canvasAgentFailure(code, message, extra = {}) {
    return { ok: false, error: { code, message, ...extra } };
}
//# sourceMappingURL=canvas-agent.js.map