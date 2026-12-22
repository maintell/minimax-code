/**
 * Foreground budget of a main conversation on the segment context profile, in tokens.
 * Pure so the Desktop settings and the runtime compute the same segment growth room G.
 */
/** Share of S for the rebuilt content B (handoff header + kept text): B = floor(0.2 * S) = floor(0.12 * E). */
const SEGMENT_REBUILD_SOFT_LINE_RATIO = 0.2;
const SEGMENT_SOFT_LINE_WINDOW_RATIO = 0.6;
/** Estimate of layer ① (system prompt and tool definitions) where the real size is unknown. */
export const SEGMENT_SYSTEM_LAYER_ESTIMATE_TOKENS = 20_000;
/** Layer ②: the rendered memory summary is capped at about 2.5k tokens. */
export const SEGMENT_MEMORY_LAYER_TOKENS = 2_500;
/** Below this growth room a model makes a poor coordinator (spec 3.10, 7.4). */
export const COORDINATOR_MIN_GROWTH_TOKENS = 24_000;
export function resolveSegmentContextBudget(input) {
    const window = Math.max(0, input.contextWindow);
    const quarter = Math.floor(window / 4);
    // Same output reserve as the automatic compaction trigger: min(configured output, window / 4).
    const outputReserve = input.maxOutputTokens !== undefined && input.maxOutputTokens > 0
        ? Math.min(input.maxOutputTokens, quarter)
        : quarter;
    const effectiveWindow = window - outputReserve;
    // Both S = floor(0.6 E) and B = floor(0.2 S) = floor(0.12 E) scale dynamically with E.
    const softLine = Math.floor(SEGMENT_SOFT_LINE_WINDOW_RATIO * effectiveWindow);
    const rebuildBudget = Math.floor(SEGMENT_REBUILD_SOFT_LINE_RATIO * softLine);
    const segmentGrowth = softLine -
        (input.systemTokens ?? SEGMENT_SYSTEM_LAYER_ESTIMATE_TOKENS) -
        (input.memoryTokens ?? SEGMENT_MEMORY_LAYER_TOKENS) -
        rebuildBudget;
    return { effectiveWindow, softLine, rebuildBudget, segmentGrowth };
}
/** True when the model's growth room G is below 24k: suitable only with a warning. */
export function isWeakCoordinatorModel(input) {
    return resolveSegmentContextBudget(input).segmentGrowth < COORDINATOR_MIN_GROWTH_TOKENS;
}
//# sourceMappingURL=segment-context-budget.js.map