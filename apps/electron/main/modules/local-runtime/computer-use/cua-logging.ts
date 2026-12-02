export function createCuaStructuredLogger(sink = defaultSink, base = {}) {
    const emit = (level, event, context = {}) => sink(level, {
        schema: 'computer-use.v1',
        ts: Date.now(),
        event,
        ...base,
        ...context,
    });
    return {
        emit,
        debug: (event, context) => emit('debug', event, context),
        info: (event, context) => emit('info', event, context),
        warn: (event, context) => emit('warn', event, context),
        error: (event, context) => emit('error', event, context),
    };
}
/** Set by the Electron host from its build mode; unset is production-safe. */
export function cuaDiagnosticsEnabled() {
    return process.env.MAVIS_CUA_DIAGNOSTICS === '1';
}
/**
 * Background desktop outcomes kept in production logs. Each happens at most a few times per
 * control session, and together they show whether a fallback was retried and recovered.
 */
const PRODUCTION_SHADOW_DESKTOP_OUTCOMES = new Set([
    'ready',
    'retry',
    'rearm',
    'idle_logoff',
    'takeover',
    'handback',
]);
export function shouldEmitCuaLog(level, event, diagnostics, outcome) {
    if (diagnostics || level === 'warn' || level === 'error')
        return true;
    if (level === 'info' &&
        event === 'shadow_desktop' &&
        PRODUCTION_SHADOW_DESKTOP_OUTCOMES.has(String(outcome)))
        return true;
    return [
        'utility_spawn',
        'utility_ready',
        'utility_exit',
        'channel_open',
        'channel_close',
        // A replaced driver connection: rare, and it explains every later cold start.
        'driver_retire',
    ].includes(String(event));
}
function defaultSink(level, record) {
    if (!shouldEmitCuaLog(level, record.event, cuaDiagnosticsEnabled(), record.outcome))
        return;
    const line = `[ComputerUse] ${JSON.stringify(record)}`;
    if (level === 'error')
        console.error(line);
    else if (level === 'warn')
        console.warn(line);
    else
        console.log(line);
}
