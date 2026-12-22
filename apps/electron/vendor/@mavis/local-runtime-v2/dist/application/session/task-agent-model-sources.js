import { hasConversationTaskModelSelection, } from '@mavis/conversation-contract';
import { AGENT_MODEL_MODE_FOLLOW } from '../../service/agent/index.js';
import { subagentSubstitutionSource, } from './subagent-model-rule-capture.js';
import { AgentModelSelectionError, canonicalSelectionModelKey, LocalModelProviderError, resolveEffectiveAgentModelSelection, savedSessionModel, } from '../../service/model-system/index.js';
export function modelSources(input) {
    if (input.requestedModel?.providerId === 'minimax' && input.requestedModel.modelId) {
        const model = input.requestedModel;
        return [
            {
                source: 'session-requested-model',
                requireCatalog: true,
                selection: {
                    model: `${model.providerId}/${model.modelId}`,
                    variant: model.variant,
                    reasoning: model.reasoning,
                    effort: model.thinking?.effort,
                    contextWindow: model.contextLimit,
                },
            },
        ];
    }
    const target = taskTargetModelSelection(input.profile);
    const parent = parentModelSelection(input);
    const session = input.ignoreSessionModel ? undefined : sessionModelSelection(input.session);
    const targetSource = target
        ? {
            source: 'session-target-agent',
            selection: target,
            requireCatalog: true,
            allowCustomProviderPrefixFallback: true,
            defaultMissingEffortOff: true,
            dropUnavailableContextWindow: true,
        }
        : undefined;
    const sources = [];
    if (input.legacyTaskCapture || input.session.sessionKind === 'task') {
        return taskModelSources(input, targetSource, parent);
    }
    if (session) {
        sources.push({ source: 'session-requested-model', selection: session, requireCatalog: false });
    }
    if (targetSource)
        sources.push(targetSource);
    if (parent) {
        sources.push({
            source: 'session-parent-model',
            selection: parent,
            requireCatalog: false,
            parameterSnapshot: parentModelSnapshot(input),
        });
    }
    return sources;
}
/**
 * 子对话按 task → 目标 Agent → 父会话的顺序选模型组。新建子对话时：
 * - task 给了父会话的模型：沿用父会话整组设置（包括强度），task 给了强度就只替换强度。
 *   父会话没保存模型时，它跑的 Runtime 默认模型（含替换后的模型）也算父会话的模型，
 *   沿用 Runtime 默认的整组设置。Goal verifier 每次都只传 worker 这一轮的模型，靠这条跟父会话的强度走。
 * - task 没换模型，目标 Agent 配的就是父会话的模型：保留目标 Agent 显式配的参数（窗口、强度等），
 *   没配的字段继续沿用父会话同模型的整组设置。
 * - task 给了别的模型：这个模型有可选强度时必须同时给强度，没给直接报错，不再当成关闭思考。
 * 补全已有会话的定义时保持原来的规则。
 */
function taskModelSources(input, targetSource, parent) {
    const task = hasConversationTaskModelSelection(input.taskModelSelection)
        ? input.taskModelSelection
        : undefined;
    const parentSource = parent ? taskParentSource(input, parent) : undefined;
    const substitution = subagentSubstitutionSource({
        config: input.config,
        historical: input.historical,
        taskToolEntry: input.taskToolEntry,
        rules: input.subagentModelRules,
        decisionSink: input.decisionSink,
        targetSource,
        targetAgentFollowsParent: input.profile.configSelection?.modelMode === AGENT_MODEL_MODE_FOLLOW,
        task,
        parent,
        resolveParentRunModel: () => parentRunModel(input, parent),
    });
    if (task && namesParentModel(input, task, parent)) {
        return parentModelTaskSources(task, parentSource);
    }
    const sources = [];
    if (task)
        sources.push(taskOverrideSource(input, task));
    const targetAgentSource = taskTargetAgentSource(input, task, targetSource, parent);
    if (targetAgentSource)
        sources.push(targetAgentSource);
    if (substitution)
        sources.push(substitution);
    if (parentSource)
        sources.push(parentSource);
    return sources;
}
/**
 * task 没换模型、目标 Agent 配的就是父会话的模型时：保留目标 Agent 显式配的参数，
 * 没配的字段继续沿用父会话同模型的整组设置（inheritSameModelSource）。
 */
function taskTargetAgentSource(input, task, targetSource, parent) {
    if (!targetSource)
        return undefined;
    const inheritSameModelSource = Boolean(!task?.model &&
        targetSource.selection &&
        namesParentModel(input, targetSource.selection, parent));
    return {
        ...targetSource,
        source: 'task-target-agent',
        dropUnavailableContextWindow: true,
        ...(inheritSameModelSource ? { inheritSameModelSource: true } : {}),
    };
}
/** task named the parent model: keep the parent group, task effort wins when given. */
function parentModelTaskSources(task, parentSource) {
    return [
        ...(task.effort === undefined
            ? []
            : [{ source: 'task-model-override', selection: { effort: task.effort } }]),
        ...(parentSource ? [parentSource] : []),
    ];
}
function taskParentSource(input, parent) {
    return {
        source: 'task-parent-session',
        selection: parent,
        requireCatalog: false,
        parameterSnapshot: parentModelSnapshot(input),
    };
}
function taskOverrideSource(input, task) {
    return {
        source: 'task-model-override',
        selection: task,
        requireCatalog: true,
        allowCustomProviderPrefixFallback: true,
        // 新建子对话要求换了的模型带上强度；补全已有会话时保持原来的"没写就当关闭"。
        ...(input.historical ? { defaultMissingEffortOff: true } : { requireExplicitEffort: true }),
    };
}
/** 新建子对话时这一级写的模型就是父会话正在用的模型。 */
function namesParentModel(input, selection, parent) {
    if (input.historical || selection.model === undefined)
        return false;
    return (isParentModel(input.config, selection.model, parent?.model) ||
        isParentModel(input.config, selection.model, parentRunModel(input, parent)));
}
/**
 * 父会话这一轮实际跑的模型：没保存模型时是 Runtime 默认模型，模型已不在目录里时是替换后的模型。
 * 用子对话不写模型时同一套选择规则得出，算不出来就当没有。
 */
function parentRunModel(input, parent) {
    if (!input.parent)
        return undefined;
    try {
        const resolved = resolveEffectiveAgentModelSelection({
            config: input.config,
            replaceRetired: true,
            sources: parent ? [taskParentSource(input, parent)] : [],
        });
        return resolved ? `${resolved.providerId}/${resolved.modelId}` : undefined;
    }
    catch (error) {
        if (error instanceof AgentModelSelectionError || error instanceof LocalModelProviderError) {
            return undefined;
        }
        throw error;
    }
}
/** task 给的模型是不是就是父会话正在用的模型（兼容不带 `custom_provider:` 前缀的旧写法）。 */
function isParentModel(config, taskModel, parentModel) {
    if (!parentModel)
        return false;
    const parent = canonicalSelectionModelKey(config, parentModel);
    return (parent !== undefined &&
        canonicalSelectionModelKey(config, taskModel, { allowCustomProviderPrefixFallback: true }) ===
            parent);
}
function parentModelSnapshot(input) {
    return (input.parentModel?.parameterSnapshot ?? savedSessionModel(input.parent ?? {})?.parameterSnapshot);
}
function parentModelSelection(input) {
    if (!input.parent)
        return undefined;
    if (!input.legacyTaskCapture && input.parent.sessionId === input.session.sessionId) {
        return undefined;
    }
    if (input.parentModel?.parameterSnapshot) {
        const model = input.parentModel;
        return {
            model: `${model.providerId}/${model.modelId}`,
            variant: model.variant,
            effort: model.thinking?.effort,
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxOutputTokens,
        };
    }
    return sessionModelSelection(input.parent);
}
function sessionModelSelection(session) {
    const model = session.effectiveModel?.trim();
    if (!model)
        return undefined;
    return {
        model,
        ...(session.effectiveModelVariant == null ? {} : { variant: session.effectiveModelVariant }),
        ...(session.effectiveModelThinking?.effort
            ? { effort: session.effectiveModelThinking.effort }
            : {}),
        ...(session.effectiveModelContextWindow !== undefined &&
            session.effectiveModelContextWindow !== null
            ? { contextWindow: session.effectiveModelContextWindow }
            : {}),
        ...(session.effectiveModelMaxOutputTokens !== undefined &&
            session.effectiveModelMaxOutputTokens !== null
            ? { maxOutputTokens: session.effectiveModelMaxOutputTokens }
            : {}),
    };
}
function taskTargetModelSelection(profile) {
    return profile.configSelection?.model ? profile.configSelection : undefined;
}
//# sourceMappingURL=task-agent-model-sources.js.map