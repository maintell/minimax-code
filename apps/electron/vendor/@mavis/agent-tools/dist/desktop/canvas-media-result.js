import { CANVAS_AGENT_LIMITS } from '@mavis/shared/canvas-agent';
import { desktopToolOk } from './desktop-tool-result.js';
import { decodeCanvasPng, resolveCanvasExportDirectory, writeCanvasExportFiles, } from './local-canvas-export.js';
function record(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('Invalid canvas render response.');
    return input;
}
function readImage(value) {
    const image = record(value);
    if (image.mimeType !== 'image/png' ||
        typeof image.data !== 'string' ||
        image.data.length > CANVAS_AGENT_LIMITS.maxImageBase64Chars ||
        typeof image.width !== 'number' ||
        !(image.width > 0) ||
        typeof image.height !== 'number' ||
        !(image.height > 0)) {
        throw new Error('Invalid canvas PNG response.');
    }
    return { mimeType: 'image/png', data: image.data, width: image.width, height: image.height };
}
export async function canvasMediaResult(name, action, data, workspaceRoot, completeness = {}) {
    if (action === 'export_png') {
        if (!workspaceRoot)
            throw new Error('The canvas session has no workspace.');
        if (!Array.isArray(data.items) ||
            !data.items.length ||
            data.items.length > CANVAS_AGENT_LIMITS.maxExportItems)
            throw new Error('Invalid number of canvas exports.');
        const items = data.items.map((value) => {
            const { id, name: layerName, image, problems } = record(value);
            if (typeof id !== 'string' || typeof layerName !== 'string')
                throw new Error('Invalid canvas export layer.');
            return { id, name: layerName, image: readImage(image), problems };
        });
        const directory = await resolveCanvasExportDirectory(workspaceRoot, 'canvas-exports');
        const paths = await writeCanvasExportFiles(workspaceRoot, directory, items.map((item) => ({
            name: item.name,
            fallbackName: item.id,
            bytes: decodeCanvasPng(item.image.data),
        })));
        return desktopToolOk(name, {
            files: items.map(({ id, name: layerName, image, problems }, i) => ({
                id,
                name: layerName,
                path: paths[i],
                width: image.width,
                height: image.height,
                problems,
            })),
        });
    }
    const { image, previews, ...result } = data;
    const images = [];
    function attach(value) {
        const png = readImage(value);
        images.push(png);
        return { mimeType: png.mimeType, width: png.width, height: png.height };
    }
    if (image)
        result.image = attach(image);
    if (Array.isArray(previews))
        result.previews = previews.map((value) => {
            const preview = record(value);
            return { frameId: preview.frameId, image: attach(preview.image) };
        });
    const reply = desktopToolOk(name, result, completeness);
    return {
        ...reply,
        content: [
            ...(reply.content ?? []),
            ...images.map((png) => ({ type: 'image', data: png.data, mimeType: png.mimeType })),
        ],
    };
}
//# sourceMappingURL=canvas-media-result.js.map