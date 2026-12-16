import { createHash } from 'node:crypto';
import { isChannelEnglishLocale } from '../../delivery/receipt-locale.js';
function permissionCode(requestId) {
    return createHash('sha256').update(requestId).digest('hex').slice(0, 12);
}
export function makeQQPermission(request) {
    const code = permissionCode(request.requestId);
    const isEnglish = isChannelEnglishLocale();
    const choices = [
        { behavior: 'allow', label: isEnglish ? 'Allow once' : '允许本次' },
        { behavior: 'deny', label: isEnglish ? 'Deny' : '拒绝' },
    ];
    const text = [
        isEnglish ? '[Permission request]' : '【权限请求】',
        request.toolName,
        request.toolDescription,
        request.reason,
        ...request.ruleContents,
        isEnglish
            ? `Reply /allow ${code} or /deny ${code}.`
            : `回复 /allow ${code} 允许本次，或 /deny ${code} 拒绝。`,
    ]
        .filter(Boolean)
        .join('\n');
    return {
        text,
        keyboard: {
            content: {
                rows: [
                    {
                        buttons: choices.map(({ behavior, label }) => {
                            const id = `permit-${code}-${behavior}`;
                            return {
                                id,
                                render_data: { label, visited_label: label, style: 1 },
                                action: {
                                    type: 1,
                                    permission: { type: 2 },
                                    data: id,
                                    unsupport_tips: isEnglish
                                        ? 'Reply using the command shown above.'
                                        : '请按消息里的命令回复。',
                                },
                            };
                        }),
                    },
                ],
            },
        },
    };
}
export function isQQPermissionCommand(text) {
    return /^\/(?:allow|deny)(?:\s|$)/iu.test(text.trim());
}
export function parseQQPermission(raw, requestId) {
    const code = permissionCode(requestId);
    if (typeof raw === 'string') {
        if (raw === `permit-${code}-allow`)
            return 'allow';
        if (raw === `permit-${code}-deny`)
            return 'deny';
        return undefined;
    }
    if (!raw || typeof raw !== 'object' || !('qqMessageText' in raw))
        return undefined;
    if (raw.qqMessageText === `/allow ${code}`)
        return 'allow';
    if (raw.qqMessageText === `/deny ${code}`)
        return 'deny';
    return undefined;
}
//# sourceMappingURL=qq-permission.js.map