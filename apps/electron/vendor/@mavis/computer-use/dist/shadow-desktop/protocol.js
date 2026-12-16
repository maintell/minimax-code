/**
 * Line protocol of ShadowDesktopHost (native/shadow-desktop-host). UTF-8 lines, TAB fields:
 *   request : <id> TAB <command> [TAB <arg>]...
 *   response: <id> TAB ok [TAB key=value]...  |  <id> TAB err TAB <code> TAB <message>
 *   event   : 0 TAB event TAB <name> [TAB key=value]...
 */
export const SHADOW_HOST_PROTOCOL = 2;
export function parseShadowHostLine(line) {
    const parts = line.replace(/\r$/, '').split('\t');
    const [id, status] = parts;
    if (!id || !status)
        return undefined;
    if (id === '0' && status === 'event' && parts[2])
        return { kind: 'event', name: parts[2], fields: keyValues(parts.slice(3)) };
    if (status === 'ok')
        return { kind: 'ok', id, fields: keyValues(parts.slice(2)) };
    if (status === 'err')
        return { kind: 'err', id, code: parts[2] || 'unknown', message: parts.slice(3).join(' ') };
    return undefined;
}
function keyValues(parts) {
    const fields = {};
    for (const part of parts) {
        const separator = part.indexOf('=');
        if (separator > 0)
            fields[part.slice(0, separator)] = part.slice(separator + 1);
    }
    return fields;
}
export function formatShadowHostRequest(id, command, args = []) {
    for (const value of [command, ...args]) {
        // Fields cannot be escaped in this protocol; refuse instead of splitting a path or argument.
        if (/[\t\r\n\0]/.test(value))
            throw new TypeError('Shadow desktop host fields cannot contain TAB, CR, LF or NUL.');
    }
    return `${[String(id), command, ...args].join('\t')}\n`;
}
/** Quotes one argument for CommandLineToArgvW / the MSVC runtime parser. */
export function quoteWindowsArgument(value) {
    if (value && !/[\s"]/.test(value))
        return value;
    let result = '"';
    let backslashes = 0;
    for (const char of value) {
        if (char === '\\') {
            backslashes++;
            continue;
        }
        if (char === '"') {
            result += `${'\\'.repeat(backslashes * 2 + 1)}"`;
        }
        else {
            result += `${'\\'.repeat(backslashes)}${char}`;
        }
        backslashes = 0;
    }
    return `${result}${'\\'.repeat(backslashes * 2)}"`;
}
export function windowsCommandLine(args) {
    return args.map(quoteWindowsArgument).join(' ');
}
/** Host process exit codes (see wWinMain) mapped to fallback reasons. */
export function shadowHostExitReason(code) {
    switch (code) {
        case 4:
            return 'shadow_busy';
        case 6:
            return 'shadow_registry_failed';
        case 8:
            return 'shadow_unsupported';
        case 10:
            return 'shadow_unsupported_edition';
        case 11:
            return 'shadow_not_enabled';
        case 12:
            return 'shadow_child_session_foreign';
        case 16:
            return 'shadow_policy_blocked';
        case 17:
            return 'shadow_relogon_required';
        default:
            return 'shadow_host_exited';
    }
}
/** Host `launch` error codes mapped to fallback reasons. */
export function shadowLaunchFailureReason(code, message) {
    // The host's signer did not sign the driver: a packaging fact, not something a retry fixes.
    if (code === 'untrusted_target')
        return 'shadow_driver_untrusted';
    // Exhausted launch retries while the child session still had no signed-in user (LogonUI prompt).
    if (code === 'session_not_ready' &&
        typeof message === 'string' &&
        message.includes('unauthenticated'))
        return 'shadow_credentials_required';
    return 'shadow_launch_failed';
}
//# sourceMappingURL=protocol.js.map