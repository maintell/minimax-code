import { isEventStreamResponse, toHeaderMap } from './runtime-transport-response.js';
import { createRuntimeTransportWriter, } from './runtime-transport-writer.js';
function isAbortError(error) {
    return error instanceof Error && error.name === 'AbortError';
}
export function errorMessage(error) {
    if (error instanceof Error)
        return error.message || error.name;
    return String(error);
}
function createFetchRequest(frame, url, signal) {
    const init = {
        method: frame.method,
        headers: frame.headers,
        signal,
    };
    if (frame.body !== undefined) {
        // Node's BodyInit needs an owned ArrayBuffer view at the fetch boundary.
        init.body = typeof frame.body === 'string' ? frame.body : new Uint8Array(frame.body);
        init.duplex = 'half';
    }
    return new Request(url, init);
}
async function cancelResponseBody(body) {
    try {
        await body?.cancel();
    }
    catch {
        // Cancellation is best-effort after abort or loss of the delivery channel.
    }
}
function configureResponseFlow(entry, method, response) {
    entry.deliveryOnly = method.toUpperCase() === 'GET' && isEventStreamResponse(response);
    entry.finiteResponse = !isEventStreamResponse(response);
    // Only long-lived SSE responses use the v2 credit window. Ordinary
    // JSON/binary fetches preserve native buffering semantics, and legacy
    // raw clients that omit streamWindow remain wire-compatible.
    if (!isEventStreamResponse(response))
        entry.streamCredits = null;
}
/** Hands response bytes to the writer, waiting for wire room when the host supplies a gate. */
function createWireFeeder(options) {
    const { entry, writer, isClosed, maxFrameBytes, waitForOutputCapacity } = options;
    const stopped = () => entry.clientAborted || isClosed();
    // Only finite responses wait for wire room. An event stream is already paced by its credit
    // window, and stalling its reader would let the Runtime subscriber queue behind it overflow
    // and drop the live turn while a large finite response shares the connection.
    const gate = entry.finiteResponse === true ? waitForOutputCapacity : undefined;
    const waitForRoom = async () => {
        if (!gate)
            return !stopped();
        entry.awaitingWire = true;
        try {
            await gate(entry.controller.signal);
        }
        finally {
            entry.awaitingWire = false;
        }
        return !stopped();
    };
    // Before each further slice a finite response waits for wire room, an event stream for credit.
    const beforeNextSlice = async () => gate ? waitForRoom() : (await writer.waitForReadCapacity()) && !stopped();
    const feed = async (value) => {
        if (!waitForOutputCapacity) {
            writer.enqueueChunk(value);
            return true;
        }
        // One read can hold a whole serialized response or one huge event. Hand it over a frame at a
        // time so no single wire message outgrows the connection's frame limit.
        for (let offset = 0; offset < value.byteLength; offset += maxFrameBytes) {
            if (offset > 0 && !(await beforeNextSlice()))
                return false;
            writer.enqueueChunk(value.subarray(offset, offset + maxFrameBytes));
        }
        return true;
    };
    return { stopped, waitForRoom, feed };
}
async function readResponseBody(body, options) {
    const { entry, writer } = options;
    const wire = createWireFeeder(options);
    const reader = body.getReader();
    entry.cancelBody = () => {
        entry.cancellation ??= cancelResponseBody(reader);
    };
    for (;;) {
        if (!(await writer.waitForReadCapacity()) || !(await wire.waitForRoom()))
            return false;
        const { done, value } = await reader.read();
        if (wire.stopped())
            return false;
        if (done)
            return true;
        if (value && !(await wire.feed(value)))
            return false;
    }
}
export async function serveRuntimeTransportRequest(options) {
    const { frame, url, entry, handleRequest, post, isClosed, isActive, onFinalize, warn, coalesceIntervalMs, maxFrameBytes, waitForOutputCapacity, } = options;
    const { id, method, streamWindow } = frame;
    /** seq 0 is response-start; chunk/done/error frames continue from it. */
    let seq = 0;
    const writer = createRuntimeTransportWriter({
        state: entry,
        isClosed,
        postChunk: (payload) => {
            seq += 1;
            postFrame({ type: 'stream-chunk', id, seq, payload });
        },
        streamWindow,
        coalesceIntervalMs,
        maxFrameBytes,
    });
    const finalize = () => {
        writer.dispose();
        onFinalize();
        entry.releaseStream?.();
        entry.releaseStream = undefined;
    };
    /**
     * Posts one response frame for THIS request. A postMessage failure here
     * means the client can no longer receive completion frames — leaving the
     * request "live" would strand the renderer's fetch forever, so the
     * request is aborted and dropped instead of warning-and-continuing.
     */
    const postFrame = (outgoing) => {
        if (isClosed() || entry.clientAborted)
            return false;
        try {
            post(outgoing);
            return true;
        }
        catch (error) {
            warn(`runtime transport post failed (dropping request ${id}): ${errorMessage(error)}`);
            entry.clientAborted = true;
            entry.controller.abort();
            entry.cancelBody?.();
            finalize();
            return false;
        }
    };
    entry.abortAsSuperseded = () => {
        if (entry.clientAborted || !isActive())
            return;
        writer.dispose();
        postFrame({
            type: 'stream-error',
            id,
            seq: seq + 1,
            message: 'runtime transport stream superseded by a newer request',
            code: 'aborted',
        });
        entry.clientAborted = true;
        entry.controller.abort();
        entry.cancelBody?.();
        finalize();
    };
    try {
        const response = await handleRequest(createFetchRequest(frame, url, entry.controller.signal));
        configureResponseFlow(entry, method, response);
        if (entry.clientAborted) {
            entry.cancellation = cancelResponseBody(response.body);
            finalize();
            return;
        }
        const started = postFrame({
            type: 'response-start',
            id,
            seq,
            status: response.status,
            ...(response.statusText ? { statusText: response.statusText } : {}),
            headers: toHeaderMap(response.headers),
        });
        if (!started) {
            entry.cancellation = cancelResponseBody(response.body);
            return;
        }
        if (!response.body) {
            finalize();
            postFrame({ type: 'stream-done', id, seq: seq + 1 });
            return;
        }
        if (!(await readResponseBody(response.body, {
            entry,
            writer,
            isClosed,
            maxFrameBytes,
            waitForOutputCapacity,
        }))) {
            finalize();
            return;
        }
        writer.flush();
        finalize();
        postFrame({ type: 'stream-done', id, seq: seq + 1 });
    }
    catch (error) {
        const aborted = entry.clientAborted || isClosed();
        writer.flush();
        finalize();
        if (aborted)
            return;
        postFrame({
            type: 'stream-error',
            id,
            seq: seq + 1,
            message: errorMessage(error),
            ...(isAbortError(error) ? { code: 'aborted' } : {}),
        });
    }
}
//# sourceMappingURL=runtime-transport-request.js.map