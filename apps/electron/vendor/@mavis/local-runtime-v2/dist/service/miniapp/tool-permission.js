import { homedir } from 'node:os';
import { miniAppPermissionId } from '@mavis/shared/miniapp-surface';
import { createToolPermissionContext, PermissionEngine, } from '@mavis/permission';
import { emitPermissionCheckMetric, engineDecisionSource, } from '../permission/index.js';
import { MINIAPP_TOOL_CALL_PERMISSION, MiniAppToolError, } from './contracts.js';
const ARGUMENTS_PREVIEW_MAX_CHARS = 2_000;
/**
 * The Agent permission rules as they apply to `context.tool`: the same rule file and engine, but
 * only global rules and the global mode, read and never written. `auto` has no classifier here,
 * so its asks reach the Host prompt; `off` and `bypassPermissions` never ask, and only a deny
 * survives them. Only per-call checks reach `permission_check_total`: `snapshot()` previews
 * tools for `list()` / `request()`.
 */
export function createMiniAppToolPermissions(rules) {
    const engine = new PermissionEngine();
    const readJudge = async (mode) => {
        if (mode === 'off') {
            const judge = () => ({ verdict: 'allow', source: 'mode_off' });
            return judge;
        }
        const dataDir = rules.readDataDir();
        const context = createToolPermissionContext({
            mode: mode === 'acceptEdits' ? 'default' : mode,
            rules: (await rules.listGlobalRules()),
            // No workspace: path arguments outside the Host data dir ask, as outside a workspace.
            workingDirectory: dataDir,
            dataDir,
            homeDir: homedir(),
        });
        const policyOwner = rules.readPolicyOwner();
        const judge = (name, input) => {
            const decision = engine.checkPermission(name, { ...input }, context, { policyOwner });
            if (decision.behavior === 'ask' && mode === 'bypassPermissions') {
                return { verdict: 'allow', source: 'ask_gate_bypass' };
            }
            return { verdict: decision.behavior, source: engineDecisionSource(decision) };
        };
        return judge;
    };
    const currentMode = () => readPermissionMode(rules.readPermissionMode());
    const report = (mode, toolName, judged) => emitPermissionCheckMetric(rules.readMetricsClient?.(), {
        mode,
        result: judged.verdict,
        source: judged.source,
        toolName,
        platform: process.platform,
    });
    return {
        check: async (name, input) => {
            const mode = currentMode();
            let judged;
            try {
                judged = (await readJudge(mode))(name, input);
            }
            catch (error) {
                // The caller turns an unreadable rule store into an ask.
                report(mode, name, { verdict: 'ask', source: 'store_unhealthy' });
                throw error;
            }
            report(mode, name, judged);
            return judged.verdict;
        },
        snapshot: async () => {
            const judge = await readJudge(currentMode());
            return { check: (name, input) => judge(name, input).verdict };
        },
    };
}
/**
 * The rule a call to `target` meets now. Without a rules port every call counts as `ask`; a
 * rule store that cannot be read also asks, as on the Agent path.
 */
async function currentMiniAppToolRule(target, permissions, input = {}) {
    if (target.builtin)
        return 'allow';
    if (!permissions)
        return 'ask';
    try {
        return await permissions.check(target.name, input);
    }
    catch {
        return 'ask';
    }
}
/**
 * A Connector this Mini App was denied stays closed through `tool.call` too. An allow of the
 * Connector is not passed on: its tools are still judged one by one. Read again at dispatch.
 */
export function connectorDenied(grants, pluginId, target) {
    return (target.kind === 'connector' &&
        grants?.judge(pluginId, miniAppPermissionId('connector', target.owner)) === 'deny');
}
/** This Mini App's grant for a tool the global rules leave at `ask`; `ask` when it has none. */
function toolGrant(grants, pluginId, target) {
    return grants?.judge(pluginId, MINIAPP_TOOL_CALL_PERMISSION, target.name) ?? 'ask';
}
/**
 * One call's permission step, after the `tool:call` switch: a denied Connector, then the Agent
 * rules (global only), then this Mini App's grant for the tool, then the Host prompt. "Always
 * allow" is stored for this Mini App only. Throws a not-dispatched `MiniAppToolError` when the
 * call may not run; without a prompt an `ask` cannot be answered and fails closed.
 */
export async function judgeMiniAppToolCall(ports, input) {
    const { target, judgement, pluginId } = input;
    const verdict = await verdictBeforePrompt(ports, input);
    if (verdict === 'allow')
        return;
    if (verdict === 'deny')
        throw new MiniAppToolError('PERMISSION_DENIED');
    const answer = ports.approvals
        ? await ports.approvals.request({
            mode: 'call',
            pluginId,
            tools: [{ ...promptItem(target), argumentsPreview: previewArguments(input.arguments) }],
            signal: input.signal,
        })
        : 'unavailable';
    const decision = answer === 'unavailable' ? answer : answer.decision;
    judgement.decision = decision;
    if (decision === 'unavailable')
        throw new MiniAppToolError('TOOL_APPROVAL_REQUIRED');
    if (decision === 'deny')
        throw new MiniAppToolError('PERMISSION_DENIED');
    if (decision === 'allowAlways') {
        judgement.ruleWriteFailed = !rememberAllow(ports.grants, pluginId, target.name);
    }
}
/** Every step before the prompt, recording the global rule and the grant that decided. */
async function verdictBeforePrompt(ports, input) {
    const { target, judgement, pluginId } = input;
    if (connectorDenied(ports.grants, pluginId, target))
        return 'deny';
    const rule = await currentMiniAppToolRule(target, ports.permissions, input.arguments);
    judgement.rule = target.builtin ? 'builtin' : rule;
    if (rule !== 'ask')
        return rule;
    const grant = toolGrant(ports.grants, pluginId, target);
    if (grant !== 'ask')
        judgement.grant = grant;
    return grant;
}
/**
 * `request()`: tools already allowed or denied stay out of the prompt; the user ticks which of
 * the rest to always allow for this Mini App. Returns the state of every target afterwards.
 */
export async function requestMiniAppToolPermissions(ports, input) {
    const before = await currentRules(ports, input.pluginId, input.targets);
    const pending = input.targets.filter((target) => before[target.name] === 'ask');
    if (pending.length === 0)
        return { permissions: before, approvalRequired: false };
    const answer = ports.approvals
        ? await ports.approvals.request({
            mode: 'request',
            pluginId: input.pluginId,
            tools: pending.map(promptItem),
            signal: input.signal,
        })
        : 'unavailable';
    if (answer === 'unavailable')
        return { permissions: before, approvalRequired: true };
    if (answer.decision !== 'allowAlways')
        return { permissions: before, approvalRequired: false };
    const ticked = new Set(answer.names ?? []);
    for (const target of pending) {
        if (ticked.has(target.name) && !rememberAllow(ports.grants, input.pluginId, target.name)) {
            input.judgement.ruleWriteFailed = true;
        }
    }
    return {
        permissions: await currentRules(ports, input.pluginId, input.targets),
        approvalRequired: false,
    };
}
/**
 * What a call to each of `targets` would meet now, after the `tool:call` switch and before the
 * prompt, in the order `judgeMiniAppToolCall` judges. The rules are judged against one read of
 * the rule file: `list()` and `request()` judge many tools at once, while each call keeps its
 * own read. Same fallbacks as `currentMiniAppToolRule`.
 */
export async function currentMiniAppToolRules(ports, pluginId, targets) {
    const snapshot = targets.some((target) => !target.builtin)
        ? await readRuleSnapshot(ports.permissions)
        : undefined;
    return targets.map((target) => {
        if (connectorDenied(ports.grants, pluginId, target))
            return 'deny';
        if (target.builtin)
            return 'allow';
        const rule = snapshotRule(snapshot, target.name);
        return rule === 'ask' ? toolGrant(ports.grants, pluginId, target) : rule;
    });
}
function snapshotRule(snapshot, name) {
    if (!snapshot)
        return 'ask';
    try {
        return snapshot.check(name, {});
    }
    catch {
        return 'ask';
    }
}
async function readRuleSnapshot(permissions) {
    try {
        return await permissions?.snapshot();
    }
    catch {
        return undefined;
    }
}
async function currentRules(ports, pluginId, targets) {
    const verdicts = await currentMiniAppToolRules(ports, pluginId, targets);
    return Object.fromEntries(targets.map((target, index) => [target.name, verdicts[index] ?? 'ask']));
}
/**
 * "Always allow" for this Mini App only; the user's global rules are never written. A grant that
 * cannot be stored only costs a future prompt; the user's answer still holds.
 */
function rememberAllow(grants, pluginId, name) {
    if (!grants)
        return false;
    try {
        grants.allowTool(pluginId, name);
        return true;
    }
    catch {
        return false;
    }
}
const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'auto', 'off'];
/** As the Agent path reads it: an unknown stored mode counts as `auto`. */
function readPermissionMode(value) {
    return PERMISSION_MODES.find((mode) => mode === value) ?? 'auto';
}
function promptItem(target) {
    return { name: target.name, kind: target.kind, owner: target.owner, tool: target.tool };
}
function previewArguments(value) {
    let json;
    try {
        json = JSON.stringify(value, null, 2) ?? '{}';
    }
    catch {
        json = '{}';
    }
    return json.length > ARGUMENTS_PREVIEW_MAX_CHARS
        ? `${json.slice(0, ARGUMENTS_PREVIEW_MAX_CHARS)}…`
        : json;
}
//# sourceMappingURL=tool-permission.js.map