import { createDecipheriv, randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { settleInBackground } from '../../../../infra/async/settle.js';
import { LocalImConnectionError } from '../../binding/im-connection-types.js';
// QQ's scan protocol is based on Tencent Connect's MIT-licensed onboarding SDK.
// See packages/local-runtime-v2/THIRD_PARTY_NOTICES.md.
const QQ_PORTAL = 'https://q.qq.com';
async function requestBindTask(path, body, signal) {
    const response = await fetch(`${QQ_PORTAL}/lite/${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok)
        throw scanError();
    const result = (await response.json());
    if (result.retcode !== 0 || !result.data)
        throw scanError();
    return result.data;
}
export async function requestQQScan(signal, onAuthorized, onError) {
    const key = randomBytes(32);
    const task = await requestBindTask('create_bind_task', { key: key.toString('base64') }, signal);
    if (typeof task.task_id !== 'string' || !task.task_id)
        throw scanError();
    signal.throwIfAborted();
    const url = new URL('/qqbot/openclaw/connect.html', QQ_PORTAL);
    url.searchParams.set('task_id', task.task_id);
    url.searchParams.set('_wv', '2');
    settleInBackground(pollBindTask(task.task_id, key, { signal, onAuthorized, onError }));
    return url.href;
}
async function pollBindTask(taskId, key, options) {
    const { signal, onAuthorized, onError } = options;
    try {
        while (!signal.aborted) {
            const result = await requestBindTask('poll_bind_result', { task_id: taskId }, signal);
            signal.throwIfAborted();
            if (result.status === 3) {
                onError('QQ_QR_EXPIRED');
                return;
            }
            if (result.status === 2) {
                onAuthorized(decodeCredentials(result, key));
                return;
            }
            await setTimeout(2000, undefined, { signal, ref: false });
        }
    }
    catch {
        if (!signal.aborted)
            onError('QQ_SCAN_FAILED');
    }
}
function decodeCredentials(result, key) {
    if (!result.bot_appid || typeof result.bot_encrypt_secret !== 'string')
        return undefined;
    const payload = Buffer.from(result.bot_encrypt_secret, 'base64');
    if (payload.length <= 28)
        throw scanError();
    const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, 12));
    decipher.setAuthTag(payload.subarray(-16));
    return {
        appId: String(result.bot_appid),
        appSecret: Buffer.concat([decipher.update(payload.subarray(12, -16)), decipher.final()]).toString('utf8'),
        ...(typeof result.user_openid === 'string' ? { userOpenid: result.user_openid } : {}),
    };
}
function scanError() {
    return new LocalImConnectionError(502, 'QQ_SCAN_FAILED', 'Could not complete QQ scan.');
}
//# sourceMappingURL=qq-scan.js.map