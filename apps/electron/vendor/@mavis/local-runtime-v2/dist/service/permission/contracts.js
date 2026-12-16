import { ACCOUNT_ON_HOLD_CODE } from '@mavis/agent-tools/desktop';
/**
 * 封控期不能切到智能授权。和 `PERMISSION_MODE_INVALID` 并列的本机接口错误码。
 *
 * 值的唯一来源是 `packages/agent-tools` 的 `ACCOUNT_ON_HOLD_CODE`：改码值时漏掉任何一处，
 * 客户端就认不出封控拒绝，退回通用错误。
 */
export const ACCOUNT_ON_HOLD_PERMISSION_MODE_CODE = ACCOUNT_ON_HOLD_CODE;
/** 给用户看的英文文案；TUI 和界面都显示这一句。 */
export const ACCOUNT_ON_HOLD_PERMISSION_MODE_MESSAGE = 'Your account is on hold. Auto permission mode is unavailable during the hold.';
//# sourceMappingURL=contracts.js.map