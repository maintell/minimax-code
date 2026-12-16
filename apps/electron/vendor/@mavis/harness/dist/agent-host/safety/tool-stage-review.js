import { createSafetyMetrics } from './observability.js';
import { boundedSafetyCheck, resolveSafetyPolicy, safetyRetryDelay } from './policy.js';
/**
 * 参数审核没放行时给模型的说明。
 *
 * 不能只说「未执行」：模型会去排查为什么，常把触发拦截的那串原文（参数里的变量名、注释、字符串）
 * 复述进下一段思考，思考随后同样被拦，一次参数拦截变成整轮被撤。所以这里说明是内容策略拦截，
 * 并要求不要复述参数。文案面向模型，不要写命中词。
 */
export const TOOL_CALL_NOT_EXECUTED = 'This tool call was blocked by the content safety policy and did not run. ' +
    'Do not repeat or quote its arguments in your reply or reasoning. ' +
    'Rewrite the call another way, for example with different identifiers or wording.';
/** 结果被拦时给模型的说明，理由同上：说明是内容策略拦截，不复述内容。 */
export const TOOL_RESULT_UNAVAILABLE = 'This tool result was blocked by the content safety policy. ' +
    'The call ran, but its output cannot be shown. Do not try to reconstruct it; ' +
    'take a different approach.';
/** `undefined` when the policy enables no tool stage, so no hook is installed. */
export function createToolContentReview(options) {
    const policy = resolveSafetyPolicy(options.safety?.policy);
    const argsEnabled = policy.enabledStages.includes('tool-args');
    const resultEnabled = policy.enabledStages.includes('tool-result');
    if (!argsEnabled && !resultEnabled)
        return undefined;
    const runner = {
        check: options.check,
        policy,
        metrics: createSafetyMetrics(options.metrics, options.safety?.host),
        retryDelay: options.retryDelay ?? safetyRetryDelay,
    };
    const reviewArgs = async (args, signal) => !argsEnabled ? 'pass' : evaluateStage(runner, 'tool-args', serializeToolContent(args), signal);
    const reviewResult = async (result, signal) => !resultEnabled
        ? 'pass'
        : evaluateStage(runner, 'tool-result', serializeToolContent(result), signal);
    return {
        allowsArgs: async (args, signal) => (await reviewArgs(args, signal)) === 'pass',
        allowsResult: async (result, signal) => (await reviewResult(result, signal)) === 'pass',
        reviewArgs,
        reviewResult,
        // Only a stage this policy enables could have reviewed the child call.
        childCallSkipped: (stage) => {
            if (stage === 'tool-args' ? argsEnabled : resultEnabled)
                runner.metrics.childCallSkipped(stage);
        },
    };
}
async function evaluateStage(runner, stage, content, signal) {
    if (content === undefined)
        return 'unavailable';
    for (let attempt = 0; !signal.aborted; attempt += 1) {
        const verdict = await boundedSafetyCheck(runner.check, { stage, content }, signal, runner.policy.timeoutMs);
        if (signal.aborted)
            return 'unavailable';
        runner.metrics.check(stage, verdict.kind);
        if (verdict.kind !== 'unavailable') {
            return verdict.kind === 'pass' ? 'pass' : 'blocked';
        }
        if (attempt >= runner.policy.maxRetries) {
            runner.metrics.unavailable(stage);
            return 'unavailable';
        }
        await runner.retryDelay(signal);
    }
    return 'unavailable';
}
/** v1 content: a string as is, anything else as JSON; unserializable content fails closed. */
function serializeToolContent(value) {
    if (typeof value === 'string')
        return value;
    try {
        return JSON.stringify(value) ?? '';
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=tool-stage-review.js.map