/** The host owns canvas primitives. The optional marketplace package chooses which to bind. */
export const CANVAS_PLUGIN_NAME = 'canvas';
export const CANVAS_LAYER_ACTIONS = {
    create_layer: 'create',
    update_layer: 'update',
    update_layers: 'update_many',
    translate_layers: 'move',
    duplicate_layer: 'duplicate',
    remove_layers: 'remove',
    reparent_layers: 'reparent',
    group_layers: 'group',
    ungroup_layers: 'ungroup',
    reorder_layers: 'reorder',
    align_layers: 'align',
    distribute_layers: 'distribute',
    arrange_layers: 'arrange',
};
export function isCanvasLayerCommand(command) {
    return Object.hasOwn(CANVAS_LAYER_ACTIONS, command.action);
}
function operation(name) {
    return { capabilityId: `canvas.${name}`, toolName: `canvas_${name}` };
}
export const CANVAS_HOST_OPERATIONS = {
    export_png: operation('export_png'),
    read_comments: operation('read_comments'),
    add_comment: operation('add_comment'),
    update_comment: operation('update_comment'),
    remove_comment: operation('remove_comment'),
    open: operation('open'),
    close: operation('close'),
    retry_load: operation('retry_load'),
    retry_save: operation('retry_save'),
    discard_html_draft: operation('discard_html_draft'),
    read: operation('read'),
    layers_at_point: operation('layers_at_point'),
    read_annotations: operation('read_annotations'),
    apply_batch: operation('apply_batch'),
    read_view: operation('read_view'),
    select: operation('select'),
    set_mode: operation('set_mode'),
    pan: operation('pan'),
    zoom: operation('zoom'),
    fit_view: operation('fit_view'),
    undo: operation('undo'),
    redo: operation('redo'),
    pick_files: operation('pick_files'),
    preview: operation('preview'),
    close_preview: operation('close_preview'),
    select_preview_item: operation('select_preview_item'),
    refresh_preview: operation('refresh_preview'),
    reveal_file: operation('reveal_file'),
    add_to_chat: operation('add_to_chat'),
    set_annotation_mode: operation('set_annotation_mode'),
    enhance_image: operation('enhance_image'),
    remove_background: operation('remove_background'),
    set_video_playing: operation('set_video_playing'),
    seek_video: operation('seek_video'),
    set_video_muted: operation('set_video_muted'),
    read_html_comments: operation('read_html_comments'),
    set_html_comment: operation('set_html_comment'),
    remove_html_comment: operation('remove_html_comment'),
};
export function isCanvasHostCapability(id) {
    return Object.values(CANVAS_HOST_OPERATIONS).some((op) => op.capabilityId === id);
}
/** Operations on the addressed document that can run without steering the foreground window. */
const canvasDocumentActions = new Set([
    ...Object.keys(CANVAS_LAYER_ACTIONS),
    'read',
    'layers_at_point',
    'read_annotations',
    'add_file',
    'move',
    'reorder_node',
    'resize_node',
    'duplicate_node',
    'remove_node',
    'add_annotation',
    'update_annotation',
    'remove_annotation',
    'set_html_preview',
    'apply_batch',
    'export_png',
]);
const canvasDocumentCapabilities = new Set(Object.entries(CANVAS_HOST_OPERATIONS)
    .filter(([action]) => canvasDocumentActions.has(action))
    .map(([, op]) => op.capabilityId));
export function isCanvasDocumentCapability(capability) {
    return canvasDocumentCapabilities.has(capability);
}
export function isCanvasDocumentAction(action) {
    return canvasDocumentActions.has(action);
}
//# sourceMappingURL=canvas-plugin.js.map