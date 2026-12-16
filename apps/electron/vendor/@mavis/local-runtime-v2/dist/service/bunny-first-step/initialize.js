/**
 * 「先看第一步」 exists wherever the replay engine and the LLM Context Inspector are composed: it
 * is the 多版本对比 replay pointed at a fork point. Its route follows the 影子 Bunny build gate
 * (dev, test and internal builds; see infra/config/bunny-shadow-gate.ts).
 */
import { join } from 'node:path';
import { createInspectorCallSource, } from '../bunny-variant/index.js';
import { resolveBuiltinPromptAssetsDir } from '../prompt-config/index.js';
import { BunnyFirstStepService } from './service.js';
/** Passes `bunnyVariant` through, so the composition root spreads one call for both. */
export function composeBunnyFirstStep(input) {
    if (!input.bunnyVariant || !input.inspector)
        return {};
    return {
        bunnyVariant: input.bunnyVariant,
        bunnyFirstStep: new BunnyFirstStepService({
            messages: input.sessionSystem.repositories.messages,
            calls: createInspectorCallSource(input.inspector.service),
            variant: input.bunnyVariant,
            bunnyAgentDir: async () => join(await resolveBuiltinPromptAssetsDir(), 'bunny'),
            nowMs: input.nowMs,
        }),
    };
}
//# sourceMappingURL=initialize.js.map