import { composeStreamFn, } from '@mavis/agent-core/pi-turn-runner';
export async function capturedCompletion(capture, context, signal) {
    const transform = capture.payloadFactory(signal);
    const level = capture.thinkingLevel;
    const stream = await composeStreamFn(capture.resolved)(capture.model, context, {
        ...(level && level !== 'off' ? { reasoning: level } : {}),
        apiKey: capture.resolved.apiKey,
        headers: capture.resolved.headers,
        maxRetries: 0,
        signal,
        onPayload: async (payload, model) => (await transform(payload, model)) ?? payload,
    });
    return stream.result();
}
export function completionText(message) {
    return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}
export function isTextCompletion(message) {
    return (message.stopReason === 'stop' &&
        !message.errorMessage &&
        message.content.every((part) => part.type === 'text' || part.type === 'thinking'));
}
//# sourceMappingURL=captured-completion.js.map