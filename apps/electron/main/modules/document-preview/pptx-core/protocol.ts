export { decodeBoundPptxCoreWorkerMessageV1 as decodeBoundWorkerMessage, isPptxCoreAckMessageV1 as isAckMessage, PPTX_CORE_RUNTIME_CSP_V1, PPTX_CORE_STREAM_CHUNK_BYTES_V1, PPTX_CORE_STREAM_MAX_UNACKNOWLEDGED_V1, PPTX_CORE_STREAM_SCHEMA_V1, pptxCoreAbortMessageV1 as abortMessage, pptxCoreChunkMessageV1 as chunkMessage, pptxCoreEndMessageV1 as endMessage, pptxCoreHelloMessageV1 as helloMessage } from "@mavis/shared/pptx-core-source-stream";

export let PPTX_CORE_RUNTIME_TERMINAL_DIAGNOSTIC_CODE_V1 = 'PPTX-S10-RUNTIME-ASSET-INTEGRITY';
export function pptxCoreRuntimeTerminalResponseV1(error) {
    return Object.freeze({
        error,
        diagnosticCode: PPTX_CORE_RUNTIME_TERMINAL_DIAGNOSTIC_CODE_V1,
        disposition: 'deck-terminal',
    });
}
