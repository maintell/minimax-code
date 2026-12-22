import { CONTEXT_USAGE_PROMPT_KINDS, } from '../preparation/contracts.js';
import { applyProcessLocalToolResultPolicy } from '../runner/policy/process-local-tool-result-policy.js';
import { isLightweightRootSession } from '../preparation/session-read.js';
import { readPromptOverrideTurnFacts } from '../preparation/prompt-override-turn-fields.js';
import { RESUMED_TASKS_REMINDER_TAG } from '../history/background/resumed-task-reminder.js';
import { hasTrackedStaticWindow, isStaticWindowLockedWithDifferentPtc, } from './model-hooks/static-first-user-message.js';
import { isCompleteSystemReminderBlock } from './model-hooks/system-reminder-tags.js';
import { isNativeTaskOutputTool, readPtcChildTools, readPtcTurnReminder } from './ptc/catalog.js';
/** @internal Exported for the provider-context regression test. */
export const LIGHTWEIGHT_SYSTEM_PROMPT = [
    'You are MiniMax Code in lightweight mode, optimized for conversation and general knowledge questions.',
    'Answer directly and concisely. Follow explicit user language and formatting requests.',
    '',
    'This mode exposes no tools and omits the full coding prompt, workspace and project instructions, Skills catalog, memory blocks, MCP schemas, and full environment block from provider context.',
    'Do not claim to inspect or change local files. If a request needs coding or tools, explain that the user must start a new standard session with `mcode --mode standard` or `mcode exec --mode standard`; standard is also the default when `--mode` is omitted.',
].join('\n');
export const LIGHTWEIGHT_TOOL_CALL_FALLBACK = 'This request needs tools, which are unavailable in lightweight mode. Start a new standard Session with `mcode --mode standard`; standard is also the default when `--mode` is omitted.';
export { isLightweightRootSession };
function validateRoutedTurnTools(tools) {
    return tools.reduce((catalog, tool) => {
        if (catalog.some((candidate) => candidate.def.name === tool.def.name)) {
            throw new Error(`Duplicate tool name '${tool.def.name}' after v2 tool routing.`);
        }
        return [...catalog, tool];
    }, []);
}
function admitRequestTools(assemblyTools, policy = {}, agentShell) {
    const cliProductPolicy = policy.cliProductPolicy === true;
    const admittedTools = applyProcessLocalToolResultPolicy(validateRoutedTurnTools(assemblyTools), cliProductPolicy);
    const rawPtcTools = readPtcChildTools(assemblyTools);
    const ptcTools = rawPtcTools
        ? applyProcessLocalToolResultPolicy(rawPtcTools, cliProductPolicy)
        : undefined;
    const canConsumeNativeTaskOutput = (ptcTools ?? admittedTools).some(isNativeTaskOutputTool);
    const prepareBashTools = policy.prepareBashTools ?? ((tools) => tools);
    const standardTools = prepareBashTools(admittedTools, canConsumeNativeTaskOutput, policy.nativeDelete?.() === true, agentShell);
    return {
        admittedTools,
        ptcTools,
        canConsumeNativeTaskOutput,
        standardTools,
    };
}
/**
 * Shared stateless request prefix builder for both Turn execution (including
 * automatic before-LLM compaction) and standalone manual `/compact`, keeping
 * system prompt, admitted tools, Bash capabilities and lightweight-mode gating
 * byte-identical across both paths.
 */
export function prepareRequestProviderContext(input) {
    const admitted = admitRequestTools(input.assembly.tools, input.policy, input.preparation.agentShell);
    const baseSystemPrompt = readPreparedSystemPrompt(input.preparation.agentConfig);
    const providerContext = resolveProviderContextMode(input.session, {
        ...sentSystemPrompt(input.preparation.agentConfig, input.assembly.systemPromptPrefix, baseSystemPrompt),
        tools: admitted.standardTools,
    });
    return {
        ...admitted,
        providerContext,
    };
}
/** @internal Exported for focused tests. */
export function resolveProviderContextMode(session, context) {
    if (!isLightweightRootSession(session))
        return context;
    return {
        systemPrompt: LIGHTWEIGHT_SYSTEM_PROMPT,
        tools: [],
    };
}
export function renderAgentRuntimeReminders(reminders) {
    return reminders
        .map(({ providerName, reminder }) => {
        const content = reminder.content.trim();
        if (!isCompleteSystemReminderBlock(content)) {
            throw new Error(`AgentRuntime reminder provider '${providerName}' must emit one non-empty complete <system-reminder> block.`);
        }
        return content;
    })
        .join('\n\n');
}
/** @internal Exported for focused tests. */
export function readPreparedSystemPrompt(agentConfig) {
    const value = agentConfig.system_prompt;
    if (typeof value !== 'string') {
        throw new TypeError('Prepared AgentConfig.system_prompt must be a string.');
    }
    return value;
}
/** @internal Exported for focused tests; requests use `sentSystemPrompt`. */
export function readPreparedContextUsagePromptRanges(agentConfig, systemPromptPrefix, baseSystemPrompt) {
    const value = agentConfig.contextUsagePromptRanges;
    if (!Array.isArray(value) || baseSystemPrompt !== baseSystemPrompt.trim())
        return undefined;
    const ranges = value.map((candidate) => readContextUsagePromptRange(candidate, baseSystemPrompt));
    if (!ranges.every((range) => range !== undefined)) {
        return undefined;
    }
    const prefix = systemPromptPrefix.trim();
    const offset = prefix ? prefix.length + 2 : 0;
    return ranges.map((range) => ({
        ...range,
        startOffset: range.startOffset + offset,
        endOffset: range.endOffset + offset,
    }));
}
/**
 * The system field a request sends, with its Context Usage ranges: the
 * extension prompts, unless the development override turned them off for the
 * Turn, then the prepared system prompt.
 */
function sentSystemPrompt(agentConfig, systemPromptPrefix, baseSystemPrompt) {
    const off = readPromptOverrideTurnFacts(agentConfig).extensionPromptsOff;
    const prefix = off ? '' : systemPromptPrefix;
    const ranges = readPreparedContextUsagePromptRanges(agentConfig, prefix, baseSystemPrompt);
    return {
        systemPrompt: joinPrompt(prefix, baseSystemPrompt),
        ...(ranges === undefined ? {} : { contextUsagePromptRanges: ranges }),
    };
}
/** @internal Exported for focused tests. */
export function joinPrompt(...contributions) {
    return contributions
        .map((value) => value.trim())
        .filter(Boolean)
        .join('\n\n');
}
export function joinUserPrompt(prefix, runtimeReminders, hostReminders, canonicalUserText) {
    const leading = joinPrompt(prefix, runtimeReminders, hostReminders);
    if (!leading)
        return canonicalUserText;
    return canonicalUserText ? `${leading}\n\n${canonicalUserText}` : leading;
}
function readContextUsagePromptRange(value, systemPrompt) {
    if (!value || typeof value !== 'object')
        return undefined;
    const kind = Reflect.get(value, 'kind');
    const startOffset = Reflect.get(value, 'startOffset');
    const endOffset = Reflect.get(value, 'endOffset');
    if (!isContextUsagePromptKind(kind))
        return undefined;
    if (!isValidPromptRange(startOffset, endOffset, systemPrompt.length))
        return undefined;
    return { kind, startOffset, endOffset };
}
function isContextUsagePromptKind(value) {
    return CONTEXT_USAGE_PROMPT_KINDS.some((kind) => kind === value);
}
function isValidPromptRange(startOffset, endOffset, promptLength) {
    if (typeof startOffset !== 'number' || typeof endOffset !== 'number')
        return false;
    return (Number.isInteger(startOffset) &&
        Number.isInteger(endOffset) &&
        startOffset >= 0 &&
        endOffset > startOffset &&
        endOffset <= promptLength);
}
function stripStaticPtcReminder(userPromptPrefix, ptcReminder) {
    const target = ptcReminder?.trim();
    if (!target || !userPromptPrefix)
        return userPromptPrefix;
    if (userPromptPrefix === target)
        return '';
    if (userPromptPrefix.startsWith(`${target}\n\n`)) {
        return userPromptPrefix.slice(target.length + 2);
    }
    if (userPromptPrefix.endsWith(`\n\n${target}`)) {
        return userPromptPrefix.slice(0, -(target.length + 2));
    }
    const middle = `\n\n${target}\n\n`;
    const idx = userPromptPrefix.indexOf(middle);
    if (idx >= 0) {
        return `${userPromptPrefix.slice(0, idx)}\n\n${userPromptPrefix.slice(idx + middle.length)}`;
    }
    return userPromptPrefix;
}
function shouldRoutePtcToStaticFirstMessage(input, staticReminderBlocks, lightweightMode) {
    if (lightweightMode)
        return false;
    if (staticReminderBlocks.length > 0)
        return true;
    const historyMessages = (input.runnerHistory ?? input.history)?.messages ?? [];
    return hasTrackedStaticWindow(input.lease.sessionId, historyMessages);
}
export function resolveTurnUserPrefixFacts(input, preparedExecution, lightweightMode) {
    const staticReminderBlocks = lightweightMode
        ? []
        : (preparedExecution.staticReminderBlocks ?? []);
    const staticPtcReminder = shouldRoutePtcToStaticFirstMessage(input, staticReminderBlocks, lightweightMode)
        ? readPtcTurnReminder(input.assembly.tools)
        : undefined;
    const keepDynamicPtcOverride = isStaticWindowLockedWithDifferentPtc({
        sessionId: input.lease.sessionId,
        messages: (input.runnerHistory ?? input.history)?.messages,
        currentPtcReminder: staticPtcReminder,
    });
    const userPromptPrefix = turnUserPromptPrefix(input, preparedExecution.reminderBlocks, {
        ...(staticPtcReminder && !keepDynamicPtcOverride ? { omitPtcReminder: staticPtcReminder } : {}),
    });
    // A round may only be marked announced once its block really reached this
    // Turn's user message, so an unplaced block yields no confirmation candidates.
    const resumedTaskReminderIds = userPromptPrefix.includes(RESUMED_TASKS_REMINDER_TAG)
        ? (preparedExecution.resumedTaskReminderIds ?? [])
        : [];
    return { staticReminderBlocks, staticPtcReminder, userPromptPrefix, resumedTaskReminderIds };
}
/**
 * The current user message prefix: assembly prefix, Runtime reminders, reminder blocks, plugin hook context and the skill-availability update.
 * @internal Exported for focused tests.
 */
export function turnUserPromptPrefix(input, reminderBlocks, options) {
    return joinUserPrompt(stripStaticPtcReminder(input.assembly.userPromptPrefix, options?.omitPtcReminder), renderAgentRuntimeReminders(input.assembly.reminders.filter(({ reminder }) => !reminder.requestOnly)), joinPrompt(joinPrompt(reminderBlocks.join('\n\n'), input.pluginHookContext
        ? `<plugin-hook-context>\n${input.pluginHookContext}\n</plugin-hook-context>`
        : ''), 
    // A lightweight root sends no <available_skills>, so an update about it has nothing to amend.
    isLightweightRootSession(input.session)
        ? ''
        : (input.preparation.skillAvailabilityNotice ?? '')), '');
}
//# sourceMappingURL=prompt.js.map