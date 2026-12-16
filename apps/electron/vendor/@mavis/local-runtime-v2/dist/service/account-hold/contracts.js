export { ACCOUNT_HOLD_QUERY_TIMEOUT_MS, ACCOUNT_HOLD_STATUS_PATH, } from '@mavis/shared/account-hold-status';
/** 本地确认的有效期：只有服务端在 60 秒内确认过封控才带标记。 */
export const ACCOUNT_HOLD_CONFIRMATION_TTL_MS = 60_000;
/**
 * 从发请求时读到的登录态构造一次被动上报的发送者。
 *
 * 插件云端通道、网关客户端和托管模型解析共用这一份。字段不是可选的装饰：
 * `senderIsCurrent` 优先比 `realUserID`，没有就比 `accessToken`。一份漏掉 `accessToken`
 * 的拷贝会让「只有 token、没有 realUserID」的迟到上报直接被判成当前身份，把上一个账号的
 * 封控记到新账号上；一份漏掉 `realUserID` 则会让同一个账号刷新 token 后的上报被丢弃。
 */
export function accountHoldSenderOf(auth) {
    return {
        ...(auth?.realUserID ? { realUserID: auth.realUserID } : {}),
        ...(auth?.accessToken ? { accessToken: auth.accessToken } : {}),
    };
}
/**
 * 共用的判断函数：登录态上有没有仍然有效的封控标记。
 *
 * 各判断点读到的登录态都已经过封控状态服务叠加，所以只要过期的标记在这里返回空，
 * 所有判断点的口径就一致。纯函数，不发请求、不改状态。
 */
export function accountHoldOf(authContext, nowMs = Date.now()) {
    const hold = authContext?.accountHold;
    if (!hold || !Number.isFinite(hold.endAt) || hold.endAt <= nowMs)
        return undefined;
    return hold;
}
//# sourceMappingURL=contracts.js.map