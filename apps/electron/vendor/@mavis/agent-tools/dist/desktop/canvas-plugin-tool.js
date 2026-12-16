import { defineRuntimeTool } from '@mavis/agent-core/tools';
import { desktopToolOk, desktopToolFailure, desktopToolErrorCode, desktopToolErrorMessage, } from './desktop-tool-result.js';
import { CANVAS_AGENT_LIMITS } from '@mavis/shared/canvas-agent';
import { canvasMediaResult } from './canvas-media-result.js';
import { canvasLayerArguments, oneOf } from './canvas-layer-schemas.js';
import { compactCanvasBatchSchema } from './canvas-batch-schema.js';
import { CANVAS_HOST_OPERATIONS, } from '@mavis/shared/plugin-mention';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { callerSessionId } from './desktop-tool-factory.js';
const id = Type.String({ minLength: 1 });
const newId = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' });
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positive = Type.Number({ exclusiveMinimum: 0 });
const node = { nodeId: id };
const nodeIds = Type.Array(id, { minItems: 1, uniqueItems: true });
const point = { x: Type.Number(), y: Type.Number() };
const size = { width: positive, height: positive };
const comment = Type.String({ minLength: 1 });
const closed = { additionalProperties: false };
const normalizedRect = Type.Object({
    x: Type.Number({ minimum: 0, maximum: 1 }),
    y: Type.Number({ minimum: 0, maximum: 1 }),
    width: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
    height: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
}, { ...closed, description: 'Rectangle in fractions of the content width and height.' });
function tool(description, properties) {
    return { description, schema: Type.Object(properties, closed) };
}
const edits = {
    create_layer: tool('Create an editable layer. Coordinates inside a frame are relative to its top left.', canvasLayerArguments.create_layer),
    update_layer: tool('Change the named fields of one layer.', canvasLayerArguments.update_layer),
    update_layers: tool('Apply one patch to every named layer.', canvasLayerArguments.update_layers),
    translate_layers: tool('Move layers by a canvas delta.', canvasLayerArguments.translate_layers),
    duplicate_layer: tool('Duplicate a layer and its contents.', canvasLayerArguments.duplicate_layer),
    remove_layers: tool('Remove layers and their descendants.', canvasLayerArguments.remove_layers),
    reparent_layers: tool('Move layers into a frame or group, or back to the root.', canvasLayerArguments.reparent_layers),
    group_layers: tool('Group layers.', canvasLayerArguments.group_layers),
    ungroup_layers: tool('Dissolve groups, retaining their children.', canvasLayerArguments.ungroup_layers),
    reorder_layers: tool('Change the paint order within the same parent.', canvasLayerArguments.reorder_layers),
    align_layers: tool('Align selected layers.', canvasLayerArguments.align_layers),
    distribute_layers: tool('Space layers evenly.', canvasLayerArguments.distribute_layers),
    arrange_layers: tool('Lay out selected layers using their measured sizes.', canvasLayerArguments.arrange_layers),
    add_file: tool('Add a workspace file to the canvas.', {
        relativePath: id,
        position: Type.Optional(Type.Object(point, closed)),
        nodeId: Type.Optional(newId),
    }),
    move: tool('Move a node from its last read position to absolute coordinates.', {
        ...node,
        ...point,
        fromX: Type.Number(),
        fromY: Type.Number(),
    }),
    reorder_node: tool('Change the stacking order of one canvas node, from its last read zIndex.', {
        ...node,
        direction: Type.Union([
            Type.Literal('forward'),
            Type.Literal('backward'),
            Type.Literal('front'),
            Type.Literal('back'),
        ]),
        fromZIndex: Type.Integer(),
    }),
    resize_node: tool('Resize a node from its last read dimensions.', {
        ...node,
        ...size,
        fromWidth: positive,
        fromHeight: positive,
    }),
    duplicate_node: tool('Duplicate a file node like the canvas Duplicate action.', {
        ...node,
        newNodeId: Type.Optional(newId),
    }),
    remove_node: tool('Remove a file reference from the canvas.', node),
    add_annotation: tool('Annotate a rectangle on an image.', {
        ...node,
        rect: normalizedRect,
        comment,
        mode: Type.Optional(Type.Union([Type.Literal('comment'), Type.Literal('erase')])),
    }),
    update_annotation: tool('Edit an image annotation comment.', {
        ...node,
        annotationId: id,
        comment,
    }),
    remove_annotation: tool('Remove one image annotation.', { ...node, annotationId: id }),
    set_html_preview: tool('Expand or collapse the HTML preview on its card.', {
        ...node,
        expanded: Type.Boolean(),
    }),
};
function batchTool() {
    const actions = Object.keys(edits);
    const items = Type.Union(actions.map((action) => Type.Object({ action: Type.Literal(action), ...edits[action].schema.properties }, closed)));
    const definition = tool('Commit ordered canvas document edits together as one undo step.', {
        edits: Type.Array(items, { minItems: 1, maxItems: CANVAS_AGENT_LIMITS.maxOperations }),
        expectedChangeSeq: Type.Optional(count),
    });
    return {
        ...definition,
        schema: compactCanvasBatchSchema(definition.schema),
        validationSchema: definition.schema,
    };
}
const definitions = {
    export_png: tool('Export named layers as PNGs to canvas-exports in the current workspace.', {
        ids: Type.Array(id, { minItems: 1, maxItems: 20 }),
        scale: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
    }),
    add_comment: tool('Comment on selected layers, a canvas region or a point.', {
        target: Type.Union([
            Type.Object({
                kind: Type.Literal('layers'),
                nodeIds: Type.Array(id, { minItems: 1, maxItems: 400, uniqueItems: true }),
            }, closed),
            Type.Object({ kind: Type.Literal('region'), rect: Type.Object({ ...point, ...size }, closed) }, closed),
            Type.Object({ kind: Type.Literal('point'), point: Type.Object(point, closed) }, closed),
        ]),
        comment,
    }),
    update_comment: tool('Edit a pending canvas comment.', { commentId: id, comment }),
    remove_comment: tool('Remove a pending canvas comment.', { commentId: id }),
    read_comments: tool('List pending numbered comments for the current canvas.', {}),
    read: tool('Read overview, selection, layers with ids, or frame with frameId. Default: overview summary. Summary keeps identity, geometry, text previews and basic appearance; full returns complete layer details. Continue with nextOffsets and the same scope/targets. image:true previews frame, selection or layers.', {
        offset: Type.Optional(count),
        frameOffset: Type.Optional(count),
        scope: Type.Optional(oneOf(['overview', 'frame', 'selection', 'layers'])),
        detail: Type.Optional(oneOf(['summary', 'full'])),
        limit: Type.Optional(Type.Integer({
            minimum: 1,
            maximum: CANVAS_AGENT_LIMITS.maxReadLayers,
            description: 'Items per list; default 50. Frames return at most 100.',
        })),
        frameId: Type.Optional(id),
        frameIds: Type.Optional(Type.Array(id, { maxItems: CANVAS_AGENT_LIMITS.maxPreviewFrames })),
        ids: Type.Optional(Type.Array(id, { maxItems: 400 })),
        image: Type.Optional(Type.Boolean()),
    }),
    read_annotations: tool('Read the image annotations on one node.', node),
    layers_at_point: tool('Find nodes under a canvas coordinate, front to back, including obscured nodes.', {
        ...point,
        offset: Type.Optional(count),
    }),
    apply_batch: batchTool(),
    open: tool('Open the canvas for this conversation.', {}),
    close: tool('Close this canvas tab after pending saves complete.', {}),
    retry_load: tool('Retry reading the canvas after a loading error.', {}),
    retry_save: tool('Retry the save offered by the canvas error banner.', {}),
    discard_html_draft: tool('Discard an unrestorable HTML comment draft.', node),
    read_view: tool('Read the open canvas viewport, selection and history availability.', {}),
    select: tool('Select node IDs, an empty list to clear, or all nodes.', {
        nodeIds: Type.Union([Type.Literal('all'), Type.Array(id, { uniqueItems: true })]),
    }),
    set_mode: tool('Choose the canvas selection or pan tool.', {
        mode: oneOf(['select', 'pan', 'comment', 'text', 'rect', 'arrow', 'frame']),
    }),
    pan: tool('Pan the canvas viewport to an absolute translation in screen pixels.', point),
    zoom: tool('Set the zoom factor around the viewport center.', {
        zoom: Type.Number({ minimum: 0.2, maximum: 5 }),
    }),
    fit_view: tool('Fit all nodes or the current selection in the viewport.', {
        target: oneOf(['all', 'selection']),
    }),
    undo: tool('Undo one canvas edit.', {}),
    redo: tool('Redo one canvas edit.', {}),
    pick_files: tool('Open the canvas file picker for the user to choose local files.', {}),
    preview: tool('Open one file or preview several media nodes together.', { nodeIds }),
    close_preview: tool('Close the canvas media preview.', {}),
    select_preview_item: tool('Go to a zero-based item in the canvas media preview.', {
        index: count,
    }),
    refresh_preview: tool('Reload an expanded HTML preview.', node),
    reveal_file: tool('Show the file belonging to a node in the system file manager.', node),
    add_to_chat: tool('Add a node and its annotations to the conversation draft.', {
        ...node,
        draft: Type.Optional(Type.String()),
    }),
    set_annotation_mode: tool('Start annotating a node, or omit the node ID to finish.', {
        nodeId: Type.Optional(id),
    }),
    enhance_image: tool('Enhance an image and place the result beside it.', node),
    remove_background: tool('Remove an image background and place the result beside it.', node),
    set_video_playing: tool('Play or pause a video on the canvas.', {
        ...node,
        playing: Type.Boolean(),
    }),
    seek_video: tool('Seek a canvas video to a time in seconds.', {
        ...node,
        seconds: Type.Number({ minimum: 0 }),
    }),
    set_video_muted: tool('Mute or unmute a canvas video.', { ...node, muted: Type.Boolean() }),
    read_html_comments: tool('Read element and region comments on an HTML node.', node),
    set_html_comment: tool('Add or edit a comment on a region of the rendered HTML preview.', {
        ...node,
        commentId: Type.Optional(count),
        rect: Type.Optional(normalizedRect),
        comment,
        selector: Type.Optional(id),
    }),
    remove_html_comment: tool('Remove a comment from the HTML preview.', {
        ...node,
        commentId: count,
    }),
};
/** Only bound host capabilities are registered; document edits have one transaction entry. */
export function buildCanvasPluginTools(adapter, admitted, workspaceRoot, documentOnly = false) {
    return Object.keys(definitions)
        .filter((action) => !admitted || admitted.has(CANVAS_HOST_OPERATIONS[action].capabilityId))
        .map((action) => {
        const { description, schema } = definitions[action];
        return createCanvasHostTool(action, { name: CANVAS_HOST_OPERATIONS[action].toolName, description, schema }, adapter, workspaceRoot, documentOnly, action === 'apply_batch' ? definitions.apply_batch.validationSchema : schema);
    });
}
function createCanvasHostTool(action, def, adapter, workspaceRoot, documentOnly, validationSchema) {
    return defineRuntimeTool({
        ...def,
        loading: 'on_demand',
        execute: async (ctx, args, signal) => {
            try {
                if (!Value.Check(validationSchema, args))
                    return desktopToolFailure(def.name, 'INVALID_ARGUMENT', 'Invalid canvas tool arguments.');
                const target = {
                    ...(action === 'read' ? { offset: 0 } : {}),
                    ...args,
                    action,
                };
                const result = await adapter.request({
                    sessionId: callerSessionId(ctx),
                    operation: 'canvas.edit',
                    target: documentOnly ? { ...target, documentOnly: true } : target,
                }, signal);
                if (!result.ok) {
                    const failure = desktopToolFailure(def.name, result.code, result.message);
                    if (!result.canvasError)
                        return failure;
                    const error = { ...result.canvasError, message: result.message };
                    const text = JSON.stringify({ ok: false, command: def.name, error });
                    return {
                        ...failure,
                        text,
                        content: [{ type: 'text', text }],
                        details: { ...failure.details, canvasError: error },
                    };
                }
                const completeness = {
                    hasMore: (action === 'read' && result.data.truncated === true) ||
                        (action === 'layers_at_point' && typeof result.data.nextOffset === 'number'),
                };
                if (action === 'export_png' || (action === 'read' && args.image === true))
                    return await canvasMediaResult(def.name, action, result.data, workspaceRoot, completeness);
                const response = desktopToolOk(def.name, result.data, completeness);
                if (result.data.canvasEdit)
                    return {
                        ...response,
                        details: { ...response.details, canvasEdit: result.data.canvasEdit },
                    };
                return response;
            }
            catch (error) {
                return desktopToolFailure(def.name, desktopToolErrorCode(error), desktopToolErrorMessage(error));
            }
        },
    });
}
//# sourceMappingURL=canvas-plugin-tool.js.map