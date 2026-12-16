import { markToolRejection } from '@mavis/agent-core/tools';
import { LocalMavisCronValidationError } from '../../shared/cron-schedule-input.js';
import { ENTITLEMENT_DENIED_PROTOCOL_KEY } from '../../shared/entitlement.js';
import { MavisBaseToolDef } from './mavis-tool-def.js';
const ARCHON_CONTENT_VIOLATION_CODE = 1_406_010_081;
/**
 * Fallback set of registered NON_FATAL status codes in product/status_code for
 * mixed-version rollouts or unit tests where `X-Archon-Result-Status` is absent.
 */
const KNOWN_NON_FATAL_ARCHON_CODES = new Set([
    1_400_010_361, // STORAGE_IS_FULL
    1_400_010_431, // CRON_TASK_NOT_FOUND
    1_400_010_901, // CRON_JOB_DUPLICATE
    1_406_010_011, // INVALID_PARAMS
    1_406_010_051, // SESSION_NOT_FOUND
    1_406_010_061, // SESSION_OWNERSHIP_DENIED
    ARCHON_CONTENT_VIOLATION_CODE, // CONTENT_VIOLATION
    1_406_010_091, // QUESTIONNAIRE_SESSION_NOT_RUNNING
    1_406_010_101, // HAS_QUEUED_MESSAGES
    1_406_010_111, // DRIVE_NODE_NOT_FOUND
    1_406_010_281, // DRIVE_NAME_CONFLICT
    1_406_010_291, // DRIVE_FILE_TOO_LARGE
    1_406_010_301, // DRIVE_OPERATION_NOT_ALLOWED
    1_406_010_321, // DRIVE_DEPTH_EXCEEDED
]);
export function isKnownNonFatalArchonStatusCode(code) {
    return typeof code === 'number' && KNOWN_NON_FATAL_ARCHON_CODES.has(code);
}
export function classifyArchonRejectionReason(verdict, statusCode) {
    if (verdict === 'error')
        return undefined;
    if (verdict === 'biz_reject' || isKnownNonFatalArchonStatusCode(statusCode)) {
        return statusCode === ARCHON_CONTENT_VIOLATION_CODE ? 'safety_block' : 'business';
    }
    return undefined;
}
export function isArchonBusinessVerdict(verdict, statusCode) {
    return classifyArchonRejectionReason(verdict, statusCode) !== undefined;
}
const archonResponseVerdicts = new WeakMap();
const dofldRejectionDecisions = new WeakMap();
/** Records archon-server's authoritative X-Archon-Result-Status verdict on a parsed RPC body. */
export function markArchonResponseVerdict(response, verdict) {
    archonResponseVerdicts.set(response, verdict);
    const baseResp = response.base_resp;
    if (baseResp !== null && typeof baseResp === 'object') {
        archonResponseVerdicts.set(baseResp, verdict);
    }
    return response;
}
export function readArchonResponseVerdict(response) {
    return response !== null && typeof response === 'object'
        ? archonResponseVerdicts.get(response)
        : undefined;
}
export function markDofldBusinessRejection(output, reason = 'business') {
    dofldRejectionDecisions.set(output, reason);
    return output;
}
export function markDofldFatalError(output) {
    dofldRejectionDecisions.set(output, 'fatal');
    return output;
}
export function success(command, response) {
    return { ok: true, command, response };
}
export function failure(command, kind, message, extra = {}) {
    return { ok: false, command, error: { kind, message, ...extra } };
}
/**
 * 业务错误:archon-server 返 `base_resp.status_code != 0` 时构造统一 failure。
 * 部分 RPC 把额外错误信息塞在 `base_resp.status_msg`,展平到 error 顶层方便
 * LLM 直接读。
 */
export function archonBusinessFailure(command, baseResp, path, verdict = readArchonResponseVerdict(baseResp)) {
    const out = failure(command, 'archon_server', baseResp?.status_msg ?? 'archon-server returned non-zero status', {
        status_code: baseResp?.status_code,
        path,
    });
    if (verdict === 'error') {
        return markDofldFatalError(out);
    }
    const reason = classifyArchonRejectionReason(verdict, baseResp?.status_code);
    return reason ? markDofldBusinessRejection(out, reason) : out;
}
/**
 * 把 DofldOutput 包成 LLM 可见的 ToolResult。`text` / `content[0].text` 用纯
 * JSON(无 markdown 转义);`details.output` 通过 JSON 往返剥离任何非纯对象原型,
 * 避免污染同 Turn 的语义快照。
 */
function containsNonPlainObject(value) {
    if (value === null || typeof value !== 'object')
        return false;
    if (Array.isArray(value))
        return value.some(containsNonPlainObject);
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
        return true;
    return Object.values(value).some(containsNonPlainObject);
}
export function toToolResult(output, toolName = MavisBaseToolDef.name) {
    const text = JSON.stringify(output, null, 2);
    const safeOutput = containsNonPlainObject(output) ? JSON.parse(text) : output;
    const result = {
        tool_name: toolName,
        text,
        content: [{ type: 'text', text }],
        details: { command: output.command, output: safeOutput },
    };
    if (!output.ok) {
        const reason = classifyDofldRejection(output);
        if (reason)
            markToolRejection(result, reason);
    }
    return result;
}
function classifyDofldRejection(output) {
    if (output.error.kind === 'validation')
        return 'validation';
    if (output.error.kind === 'workspace')
        return 'business';
    if (output.error.kind !== 'archon_server')
        return undefined;
    const decision = dofldRejectionDecisions.get(output);
    if (decision === 'fatal')
        return undefined;
    if (decision)
        return decision;
    if (output.error.error_code === ENTITLEMENT_DENIED_PROTOCOL_KEY)
        return 'business';
    return classifyArchonRejectionReason(undefined, output.error.status_code);
}
/**
 * Caller 抛出的任意 Error → DofldFailure。`AbortError` 单独识别为 `unknown` +
 * 标记 aborted,方便 LLM 知道是 turn-level cancel 而非 archon-server 拒绝。
 */
export function errorToFailure(command, error) {
    if (error instanceof LocalMavisCronValidationError)
        return failure(command, 'validation', error.message, { error_code: error.code });
    if (error instanceof Error && error.name === 'AbortError') {
        return failure(command, 'unknown', 'aborted', { aborted: true });
    }
    return failure(command, 'unknown', 'MAVIS_COMMAND_FAILED: Mavis command failed.', {
        error_code: 'MAVIS_COMMAND_FAILED',
    });
}
//# sourceMappingURL=output.js.map