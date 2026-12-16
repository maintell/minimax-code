import { validateToolArguments } from '@earendil-works/pi-ai';
import { repairRuntimeToolInput } from '@mavis/agent-core/tools';
import { readPtcMavisChildTarget } from '@mavis/agent-tools/ptc';
import { isMavisBackedTool } from '@mavis/agent-tools/namespaced-tools';
/**
 * The tool's own argument preparation, then the repair, then the schema
 * validation Pi runs next. Throws only what the tool's own preparation throws.
 *
 * A mavis_* tool is refused here even with valid arguments. It stands for a
 * mavis command, and only run_code runs it as that mavis call; run as itself,
 * the permission gate and Plugin hooks would see `mavis_<command>` instead of
 * `mavis`, and rules written for mavis would not apply. The model gets the
 * run_code line, as for any call whose arguments stay invalid, and the
 * command was refused at the top level before it had a tool of its own.
 */
export function prepareDirectCallArguments(tool, args) {
    const prepared = tool.def.prepareArguments ? tool.def.prepareArguments(args) : args;
    const repaired = repairRuntimeToolInput(tool.def.schema, prepared).value;
    const normalized = { value: repaired, repaired: repaired !== prepared };
    const runCodeOnly = readPtcMavisChildTarget(tool) || isMavisBackedTool(tool)
        ? `${tool.def.name} runs only inside run_code in this turn.`
        : undefined;
    try {
        validateToolArguments({
            name: tool.def.name,
            description: tool.def.description,
            parameters: tool.def.schema,
        }, { type: 'toolCall', id: '', name: tool.def.name, arguments: normalized.value });
        if (runCodeOnly) {
            return {
                ...normalized,
                valid: false,
                error: `${runCodeOnly}\n${runCodeHint(tool.def.name)}`,
            };
        }
        return { ...normalized, valid: true };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...normalized, valid: false, error: `${message}\n${runCodeHint(tool.def.name)}` };
    }
}
/**
 * The same tool with the repair in front of Pi's validation. Pi keeps one
 * resolved tool per name for a batch, so this depends on the arguments only.
 */
export function withDirectCallArguments(tool) {
    return {
        ...tool,
        def: {
            ...tool.def,
            prepareArguments: (args) => {
                const prepared = prepareDirectCallArguments(tool, args);
                if (prepared.error !== undefined)
                    throw new Error(prepared.error);
                return prepared.value;
            },
        },
    };
}
/** English like the other host lines the model reads; same call forms as the v10 rejection. */
function runCodeHint(toolName) {
    return toolName === 'bash'
        ? 'Call it inside run_code instead: await tools.bash({ command: ... }).'
        : `Call it inside run_code instead: await tools[${JSON.stringify(toolName)}]({ ... }).`;
}
//# sourceMappingURL=direct-call-arguments.js.map