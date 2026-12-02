import { httpServiceContextFromHeaders } from '@mavis/thrift-gen/runtime';
import { isRemoteControlRequest } from '../infra/transport/remote-control-request.js';
export function buildRequestContext(request, deps) {
    const base = httpServiceContextFromHeaders(request.headers);
    const requestId = deps.newRequestId();
    return {
        ...base,
        traceId: base.traceId ?? requestId,
        signal: request.signal,
        logger: deps.logger,
        requestId,
        startedAtMs: deps.nowMs(),
        requestHeaders: new Headers(request.headers),
        fromRemoteControl: isRemoteControlRequest(request.headers),
        observationHeaders: new Headers(),
    };
}
//# sourceMappingURL=context.js.map