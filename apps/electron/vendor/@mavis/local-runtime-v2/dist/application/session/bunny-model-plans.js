import { BunnyTaskModelInvalidError } from '../../service/bunny/index.js';
import { publishModelUpdated } from './lifecycle-application.js';
import { bunnyPresetViews, bunnyPresetFields, sessionMatchesBunnyPreset, modelSnapshot, } from './bunny-model-defaults.js';
export function createBunnyModelPlans(options) {
    return {
        activeTask: async () => {
            const task = (await options.activeRoot())?.bunnyModelPlan?.task;
            return task === undefined ? undefined : { task };
        },
        changeTask: async (model) => {
            const root = await options.activeRoot();
            if (!root?.bunnyModelPlan)
                return false;
            const updated = await options.records.mutateSession(root.sessionId, { bunnyModelPlan: { task: model ?? null } }, modelSnapshot(root));
            publishModelUpdated(options.publish, updated);
            return true;
        },
        view: async (sessionId) => {
            const config = options.config();
            const modelPresets = bunnyPresetViews(config, options.policy());
            const root = await options.records.requireSession(sessionId);
            const plan = root.bunnyModelPlan;
            const preset = modelPresets.find((p) => p.id === plan?.id);
            const fields = config && preset?.available && bunnyPresetFields(config, preset);
            const matches = fields && sessionMatchesBunnyPreset(root, fields);
            return { modelPresets, modelPresetId: matches ? preset?.id : undefined };
        },
        apply: async (sessionId, id) => {
            const root = await options.records.requireSession(sessionId);
            if (!id) {
                await options.records.mutateSession(sessionId, { bunnyModelPlan: { task: root.bunnyModelPlan?.task } }, modelSnapshot(root));
                return;
            }
            const config = options.config();
            const preset = bunnyPresetViews(config, options.policy()).find((p) => p.id === id);
            if (!config || !preset?.available)
                throw new BunnyTaskModelInvalidError('Model preset is unavailable');
            const check = options.validate;
            try {
                await Promise.all([check?.(preset.coordinator), check?.(preset.task)]);
            }
            catch (error) {
                throw new BunnyTaskModelInvalidError(error instanceof Error ? error.message : String(error));
            }
            const updated = await options.records.mutateSession(sessionId, bunnyPresetFields(config, preset), modelSnapshot(root));
            publishModelUpdated(options.publish, updated);
        },
    };
}
//# sourceMappingURL=bunny-model-plans.js.map