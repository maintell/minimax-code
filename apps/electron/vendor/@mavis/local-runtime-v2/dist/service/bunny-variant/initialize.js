/**
 * The "多版本对比" feature exists only in dev and test builds; an inside build or a production
 * package never composes it, and its routes answer 404 there.
 *
 * Its replay engine (BunnyVariantService) is also composed where only 影子 Bunny is open (an
 * internal build), because 「先看第一步」 replays through it. The 多版本对比 routes and Developer
 * Tools card still follow isBunnyVariantEnabled, so an internal build answers them with 404.
 */
import { join } from 'node:path';
import { bunnyPromptSwitchesInConfig, getRuntimeBuildEnv } from '@mavis/config';
import { isBunnyShadowEnabledAtStartup } from '../../infra/config/bunny-shadow-gate.js';
import { resolveBuiltinPromptAssetsDir } from '../prompt-config/index.js';
import { gitPromptRevisions } from './bunny-anchor.js';
import { createVariantModelRunner } from './model-runner.js';
import { BunnyVariantService } from './service.js';
import { createBunnySessionDirectory, createInspectorCallSource, } from './sources.js';
export function isBunnyVariantEnabled(env = process.env) {
    return ['dev', 'test'].includes(getRuntimeBuildEnv()) && env.__MAVIS_BUILD_INSIDE !== 'true';
}
export function composeBunnyVariant(input) {
    const shadowOpen = isBunnyShadowEnabledAtStartup(input.config);
    if (!(isBunnyVariantEnabled() || shadowOpen) || !input.inspector)
        return {};
    return {
        bunnyVariant: new BunnyVariantService({
            calls: createInspectorCallSource(input.inspector.service),
            sessions: createBunnySessionDirectory(input.sessionSystem.repositories),
            runner: createVariantModelRunner({ resolver: input.resolver, nowMs: input.nowMs }),
            bunnyAgentDir: async () => join(await resolveBuiltinPromptAssetsDir(), 'bunny'),
            promptRevisions: gitPromptRevisions,
            bunnyPromptSwitches: () => bunnyPromptSwitchesInConfig(input.config?.()),
            nowMs: input.nowMs,
            bunnyCaptureEnabled: () => input.inspector?.service.captureState(true).enabled ?? false,
        }),
    };
}
//# sourceMappingURL=initialize.js.map