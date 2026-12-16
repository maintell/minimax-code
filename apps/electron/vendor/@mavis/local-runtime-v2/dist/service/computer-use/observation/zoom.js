import { withProgrammaticResult } from '@mavis/agent-core/tools';
import { decodeImage, encodeJpegWithinLimit, MODEL_IMAGE_MAX_BYTES, resizeAndFlattenToWhite, } from '../../../infra/util/model-image-preprocess.js';
/** Long edge of a zoomed image; the request image encoder keeps up to 1920 px. */
const ZOOM_MAX_EDGE_PX = 1600;
/** Upscaling further only blurs: the screenshot has no more detail to show. */
const ZOOM_MAX_SCALE = 4;
export const ZOOM_DESCRIPTION = 'Zoom into a region of an exact window to read small text, icons or dense controls. x, y, width and height are pixels of the window screenshot from computer_app_state with include_screenshot:true. The host takes a fresh screenshot of the window, crops the region and enlarges it up to 4x (long edge at most 1600 px). The result states how to convert a point in the zoomed image back to window screenshot pixels: click with the converted x/y, never with zoomed-image pixels. Read-only.';
/** Flat numbers only: models wrap a nested array argument as {"item": [...]}. */
export const ZOOM_PROPERTIES = {
    pid: { type: 'integer' },
    window_ref: { type: 'string' },
    x: {
        type: 'number',
        minimum: 0,
        description: 'Left edge of the region, in pixels of the latest window screenshot.',
    },
    y: {
        type: 'number',
        minimum: 0,
        description: 'Top edge of the region, in the same window screenshot pixels.',
    },
    width: { type: 'number', minimum: 1, description: 'Region width in window screenshot pixels.' },
    height: { type: 'number', minimum: 1, description: 'Region height in window screenshot pixels.' },
};
/**
 * The part of a `screenshot`-sized image a zoom shows and how large it gets:
 * up to 4x, with the long edge at most 1600 px. Undefined when the region lies
 * outside the screenshot.
 * @internal Exported only for focused geometry tests.
 */
export function planZoom(requested, screenshot) {
    const { x, y, width, height } = requested;
    if (![x, y, width, height].every(Number.isFinite))
        return undefined;
    const left = clamp(Math.floor(x), 0, screenshot.width);
    const top = clamp(Math.floor(y), 0, screenshot.height);
    const right = clamp(Math.ceil(x + width), 0, screenshot.width);
    const bottom = clamp(Math.ceil(y + height), 0, screenshot.height);
    if (right <= left || bottom <= top)
        return undefined;
    const region = { x: left, y: top, width: right - left, height: bottom - top };
    const scale = Math.min(ZOOM_MAX_SCALE, ZOOM_MAX_EDGE_PX / Math.max(region.width, region.height));
    return {
        region,
        width: Math.max(1, Math.round(region.width * scale)),
        height: Math.max(1, Math.round(region.height * scale)),
    };
}
/** @internal Exported only to verify screenshot coordinate mapping in focused tests. */
export function zoomText(plan, screenshot, requested) {
    const { region } = plan;
    const adjusted = ['x', 'y', 'width', 'height'].some((key) => region[key] !== requested[key]);
    const scaleX = factor(plan.width / region.width);
    const scaleY = factor(plan.height / region.height);
    const scale = scaleX === scaleY ? `${scaleX}x` : `${scaleX}x by ${scaleY}x`;
    return `Zoomed region x=${region.x} y=${region.y} width=${region.width} height=${region.height} of the ${screenshot.width}x${screenshot.height} window screenshot${adjusted ? ' (the requested region, clipped to the screenshot in whole pixels)' : ''}, scaled ${scale} to ${plan.width}x${plan.height}. A point (zx, zy) in this image is window screenshot pixel x = ${region.x} + zx / ${scaleX}, y = ${region.y} + zy / ${scaleY}; click with that x/y, never with zoomed-image pixels.`;
}
/**
 * computer_zoom from a fresh computer_app_state result with a screenshot:
 * the zoomed JPEG and the region it shows. A failed or imageless observation
 * becomes a failed zoom; the region is never guessed.
 */
export function zoomWindowObservation(observation, requested) {
    if (observation.isError) {
        return zoomFailure(observation.text, 'computer_zoom_no_screenshot');
    }
    const image = observation.content.find((item) => item.type === 'image');
    const decoded = image && 'data' in image ? decodeImage(Buffer.from(image.data, 'base64')) : undefined;
    if (!decoded) {
        return zoomFailure('No window screenshot was captured for this window, so there is nothing to zoom. Read the window with computer_app_state include_screenshot:true to see why.', 'computer_zoom_no_screenshot');
    }
    const screenshot = screenshotSize(observation) ?? decoded;
    const plan = planZoom(requested, screenshot);
    if (!plan) {
        return zoomFailure(`The region x=${requested.x} y=${requested.y} width=${requested.width} height=${requested.height} lies outside the ${screenshot.width}x${screenshot.height} window screenshot. Use pixels of the latest window screenshot.`, 'computer_zoom_region_outside');
    }
    const zoomed = resizeAndFlattenToWhite(crop(decoded, plan.region, {
        x: decoded.width / screenshot.width,
        y: decoded.height / screenshot.height,
    }), plan.width, plan.height);
    const jpeg = encodeJpegWithinLimit(zoomed, MODEL_IMAGE_MAX_BYTES);
    if (!jpeg) {
        return zoomFailure('The zoomed image could not be encoded within the image size limit; zoom into a smaller region.', 'computer_zoom_encode_failed');
    }
    const text = zoomText(plan, screenshot, requested);
    const { region } = plan;
    return withProgrammaticResult({
        tool_name: 'computer_zoom',
        text,
        content: [
            { type: 'text', text },
            { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
        ],
    }, {
        data: {
            region: { ...region },
            screenshot: { width: screenshot.width, height: screenshot.height },
            image: { width: zoomed.width, height: zoomed.height, mimeType: 'image/jpeg' },
        },
        completeness: { truncated: false },
    });
}
/** The pixel space of x/y: the size the driver reported, which the attached image normally has. */
function screenshotSize(observation) {
    const screenshot = observation.programmatic?.data?.screenshot;
    if (!screenshot || typeof screenshot !== 'object')
        return undefined;
    const { width, height } = screenshot;
    return isPositiveInteger(width) && isPositiveInteger(height) ? { width, height } : undefined;
}
/** The region of `source`, whose pixels are `scale` times the screenshot pixels of the region. */
function crop(source, region, scale) {
    const left = clamp(Math.round(region.x * scale.x), 0, source.width - 1);
    const top = clamp(Math.round(region.y * scale.y), 0, source.height - 1);
    const width = clamp(Math.round(region.width * scale.x), 1, source.width - left);
    const height = clamp(Math.round(region.height * scale.y), 1, source.height - top);
    const data = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row += 1) {
        const start = ((top + row) * source.width + left) * 4;
        data.set(source.data.subarray(start, start + width * 4), row * width * 4);
    }
    return { width, height, data };
}
function zoomFailure(text, code) {
    return withProgrammaticResult({ tool_name: 'computer_zoom', text, content: [{ type: 'text', text }], isError: true }, { data: { code } });
}
/** Three decimals keep the converted point well within one pixel of a 1600 px image. */
function factor(value) {
    return Number(value.toFixed(3));
}
function isPositiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}
//# sourceMappingURL=zoom.js.map