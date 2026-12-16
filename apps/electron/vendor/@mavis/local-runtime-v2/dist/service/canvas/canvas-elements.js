import { CANVAS_AGENT_LIMITS } from '@mavis/shared/canvas-agent';
import { CanvasServiceError, isCanvasElementType, isCanvasTextAlign, } from './contracts.js';
/** Longest rich-text HTML accepted for one text element. */
const MAX_TEXT_HTML_LENGTH = 200_000;
/** Most points accepted for one pen stroke. */
const MAX_PEN_POINTS = 20_000;
const MAX_COLOR_LENGTH = 64;
const MAX_FONT_FAMILY_LENGTH = 256;
const MAX_LAYER_NAME_LENGTH = 1_000;
const MAX_FONT_WEIGHT = 1_000;
/** Largest shadow offset or blur radius, in Canvas units. */
const CANVAS_GRADIENT_KINDS = ['linear', 'radial'];
const CANVAS_MEDIA_FITS = ['contain', 'cover'];
/**
 * Fields this version reads from each stored struct. Anything else was written by a newer
 * version and is kept as it is, so editing a layer here never drops styles added later.
 */
const KNOWN_FIELDS = {
    element: ['id', 'type', 'layout', 'layer', 'text', 'shape', 'line', 'pen', 'frame'],
    layer: [
        'parentId',
        'hidden',
        'locked',
        'opacity',
        'rotation',
        'name',
        'shadow',
        'blur',
        'cornerRadius',
        'fit',
    ],
    text: [
        'html',
        'fontFamily',
        'fontSize',
        'fontWeight',
        'italic',
        'underline',
        'color',
        'align',
        'lineHeight',
        'letterSpacing',
    ],
    shape: ['fill', 'stroke', 'strokeWidth', 'cornerRadius', 'gradient'],
    line: ['start', 'end', 'stroke', 'strokeWidth'],
    pen: ['points', 'stroke', 'strokeWidth'],
    frame: ['background', 'gradient'],
};
/**
 * Element types whose layout may collapse to zero width or height: straight lines,
 * single-point strokes and groups whose bounding box only covers such shapes.
 */
const EMPTY_SIZE_ELEMENT_TYPES = new Set([
    'line',
    'arrow',
    'pen',
    'group',
]);
const CONTAINER_ELEMENT_TYPES = new Set(['frame', 'group']);
const ELEMENT_PAYLOAD_KEYS = ['text', 'shape', 'line', 'pen', 'frame'];
/** The only payload each element type may carry; a group carries none. */
const ELEMENT_PAYLOAD_KEY = {
    text: 'text',
    rect: 'shape',
    ellipse: 'shape',
    line: 'line',
    arrow: 'line',
    pen: 'pen',
    frame: 'frame',
    group: undefined,
};
const REQUIRED_PAYLOAD_KEYS = new Set([
    'text',
    'line',
    'pen',
]);
/** Validates add_element, update_element and update_layer payloads before persistence. */
export function validateCanvasLayerMutation(mutation) {
    switch (mutation.kind) {
        case 'add_element':
        case 'update_element':
            validateCanvasElement(mutation.element);
            if (mutation.element.id !== mutation.nodeId) {
                throw invalidOperation(`${mutation.kind} element id must match nodeId`);
            }
            return;
        case 'update_layer':
            if (mutation.layer !== undefined)
                validateCanvasLayer(mutation.layer);
            return;
        default:
            throw unsupportedMutation(mutation);
    }
}
export function validateCanvasLayout(layout, allowEmptySize) {
    if (!isRecord(layout) || !hasValidLayoutValues(layout, allowEmptySize)) {
        throw invalidOperation('Canvas node layout is invalid');
    }
}
function hasValidLayoutValues(layout, allowEmptySize) {
    const sizes = [layout.width, layout.height];
    return ([layout.x, layout.y, ...sizes].every(Number.isFinite) &&
        sizes.every((size) => (allowEmptySize ? size >= 0 : size > 0)) &&
        Number.isSafeInteger(layout.zIndex));
}
function validateCanvasLayer(layer) {
    if (!isRecord(layer) || !hasValidLayerValues(layer)) {
        throw invalidOperation('Canvas layer is invalid');
    }
}
function hasValidLayerValues(layer) {
    return (optional(layer.parentId, isNonBlankString) &&
        optional(layer.hidden, isBoolean) &&
        optional(layer.locked, isBoolean) &&
        optional(layer.opacity, isUnitInterval) &&
        optional(layer.rotation, Number.isFinite) &&
        optional(layer.name, (name) => isBoundedString(name, MAX_LAYER_NAME_LENGTH)) &&
        optional(layer.shadow, isShadow) &&
        optional(layer.blur, isEffectRadius) &&
        optional(layer.cornerRadius, isNonNegativeNumber) &&
        optional(layer.fit, (fit) => typeof fit === 'string' && CANVAS_MEDIA_FITS.includes(fit)));
}
function isEffectRadius(value) {
    return isNonNegativeNumber(value) && value <= CANVAS_AGENT_LIMITS.maxEffectSize;
}
function isShadow(value) {
    return (isRecord(value) &&
        [value['x'], value['y']].every((offset) => Number.isFinite(offset) && Math.abs(offset) <= CANVAS_AGENT_LIMITS.maxEffectSize) &&
        isEffectRadius(value['blur']) &&
        isColor(value['color']));
}
function isGradient(value) {
    return (isRecord(value) &&
        typeof value['kind'] === 'string' &&
        CANVAS_GRADIENT_KINDS.includes(value['kind']) &&
        isColor(value['from']) &&
        isColor(value['to']) &&
        optional(value['angle'], Number.isFinite));
}
function validateCanvasElement(element) {
    if (!isRecord(element) || !isNonBlankString(element.id) || !isCanvasElementType(element.type)) {
        throw invalidOperation('Canvas element identity or type is invalid');
    }
    validateCanvasLayout(element.layout, EMPTY_SIZE_ELEMENT_TYPES.has(element.type));
    if (element.layer !== undefined)
        validateCanvasLayer(element.layer);
    validateElementLimits(element);
    validateElementPayload(element);
}
/** Size limits are checked first so oversized payloads fail with a precise message. */
function validateElementLimits(element) {
    const html = element.text?.html;
    if (typeof html === 'string' && html.length > MAX_TEXT_HTML_LENGTH) {
        throw invalidOperation(`Canvas text exceeds ${String(MAX_TEXT_HTML_LENGTH)} characters`);
    }
    const points = element.pen?.points;
    if (Array.isArray(points) && points.length > MAX_PEN_POINTS) {
        throw invalidOperation(`Canvas pen stroke exceeds ${String(MAX_PEN_POINTS)} points`);
    }
}
function validateElementPayload(element) {
    const payloadKey = ELEMENT_PAYLOAD_KEY[element.type];
    const foreignKey = ELEMENT_PAYLOAD_KEYS.find((key) => key !== payloadKey && element[key] !== undefined);
    if (foreignKey) {
        throw invalidOperation(`Canvas ${element.type} element does not allow ${foreignKey}`);
    }
    if (payloadKey === undefined)
        return;
    if (element[payloadKey] === undefined) {
        if (!REQUIRED_PAYLOAD_KEYS.has(payloadKey))
            return;
        throw invalidOperation(`Canvas ${element.type} element requires ${payloadKey}`);
    }
    if (!hasValidPayload(element, payloadKey)) {
        throw invalidOperation(`Canvas ${element.type} element ${payloadKey} is invalid`);
    }
}
function hasValidPayload(element, key) {
    switch (key) {
        case 'text':
            return isValidText(element.text);
        case 'shape':
            return isValidShape(element.shape);
        case 'line':
            return isValidLine(element.line);
        case 'pen':
            return isValidPen(element.pen);
        case 'frame':
            return isValidFrame(element.frame);
    }
}
function isValidText(text) {
    return (isRecord(text) &&
        typeof text.html === 'string' &&
        hasValidTextFont(text) &&
        hasValidTextStyle(text));
}
function hasValidTextFont(text) {
    return (optional(text.fontFamily, (family) => isBoundedString(family, MAX_FONT_FAMILY_LENGTH)) &&
        optional(text.fontSize, isPositiveNumber) &&
        optional(text.fontWeight, isFontWeight) &&
        optional(text.lineHeight, isPositiveNumber) &&
        optional(text.letterSpacing, Number.isFinite));
}
function hasValidTextStyle(text) {
    return (optional(text.italic, isBoolean) &&
        optional(text.underline, isBoolean) &&
        optional(text.color, isColor) &&
        optional(text.align, isCanvasTextAlign));
}
function isValidShape(shape) {
    return (isRecord(shape) &&
        optional(shape.fill, isColor) &&
        optional(shape.stroke, isColor) &&
        optional(shape.strokeWidth, isNonNegativeNumber) &&
        optional(shape.cornerRadius, isNonNegativeNumber) &&
        optional(shape.gradient, isGradient));
}
function isValidLine(line) {
    return isRecord(line) && isPoint(line.start) && isPoint(line.end) && hasValidStroke(line);
}
function isValidPen(pen) {
    return (isRecord(pen) && Array.isArray(pen.points) && pen.points.every(isPoint) && hasValidStroke(pen));
}
function isValidFrame(frame) {
    return (isRecord(frame) && optional(frame.background, isColor) && optional(frame.gradient, isGradient));
}
function hasValidStroke(value) {
    return optional(value.stroke, isColor) && optional(value.strokeWidth, isNonNegativeNumber);
}
/**
 * Validates frame/group membership on the final document of a batch, so one operation may
 * remove, update and add related layers in any order.
 */
export function validateCanvasHierarchy(draft) {
    const elementsById = new Map(draft.elements.map((element) => [element.id, element]));
    const identities = new Set([...draft.nodes.map((node) => node.id), ...elementsById.keys()]);
    if (identities.size !== draft.nodes.length + draft.elements.length) {
        throw invalidOperation('Canvas node identities must be unique');
    }
    for (const node of draft.nodes)
        validateParent(node.id, node.layer, elementsById);
    for (const element of draft.elements) {
        validateParent(element.id, element.layer, elementsById);
    }
    rejectParentCycles(elementsById);
}
function validateParent(id, layer, elementsById) {
    const parentId = layer?.parentId;
    if (parentId === undefined)
        return;
    const parent = elementsById.get(parentId);
    if (!parent) {
        throw invalidOperation(`Canvas layer ${id} references a missing parent: ${parentId}`);
    }
    if (!CONTAINER_ELEMENT_TYPES.has(parent.type)) {
        throw invalidOperation(`Canvas layer parent must be a frame or group: ${parentId}`);
    }
}
function rejectParentCycles(elementsById) {
    const acyclic = new Set();
    for (const start of elementsById.values()) {
        const path = new Set();
        let current = start;
        while (current && !acyclic.has(current.id)) {
            if (path.has(current.id)) {
                throw invalidOperation(`Canvas layer hierarchy contains a cycle: ${current.id}`);
            }
            path.add(current.id);
            current = parentOf(current, elementsById);
        }
        for (const id of path)
            acyclic.add(id);
    }
}
function parentOf(element, elementsById) {
    const parentId = element.layer?.parentId;
    return parentId === undefined ? undefined : elementsById.get(parentId);
}
/** Identities are shared by file nodes and elements. */
export function requireUnusedCanvasId(draft, id) {
    if (draft.nodes.some((node) => node.id === id) ||
        draft.elements.some((element) => element.id === id)) {
        throw new CanvasServiceError('NODE_ALREADY_EXISTS', `Canvas node already exists: ${id}`);
    }
}
export function requireFileNode(draft, id, kind) {
    const found = findIndexed(draft.nodes, id);
    if (found)
        return found;
    if (draft.elements.some((element) => element.id === id)) {
        throw invalidOperation(`${kind} applies only to file nodes: ${id}`);
    }
    throw nodeNotFound(id);
}
function requireElement(draft, id, kind) {
    const found = findIndexed(draft.elements, id);
    if (found)
        return found;
    if (draft.nodes.some((node) => node.id === id)) {
        throw invalidOperation(`${kind} applies only to Canvas elements: ${id}`);
    }
    throw nodeNotFound(id);
}
function findIndexed(items, id) {
    const index = items.findIndex((item) => item.id === id);
    const item = items[index];
    return item ? { index, item } : undefined;
}
/** Moves or resizes a file node or an element; the target decides whether an empty size is valid. */
export function updateCanvasLayout(draft, id, layout) {
    const node = findIndexed(draft.nodes, id);
    if (node) {
        validateCanvasLayout(layout, false);
        draft.nodes[node.index] = { ...node.item, layout: cloneLayout(layout) };
        return;
    }
    const element = requireElement(draft, id, 'update_layout');
    validateCanvasLayout(layout, EMPTY_SIZE_ELEMENT_TYPES.has(element.item.type));
    draft.elements[element.index] = { ...element.item, layout: cloneLayout(layout) };
}
/** Removes a file node or an element; children left behind fail the final hierarchy check. */
export function removeCanvasItem(draft, id) {
    const node = findIndexed(draft.nodes, id);
    if (node) {
        draft.nodes.splice(node.index, 1);
        return;
    }
    const element = findIndexed(draft.elements, id);
    if (!element)
        throw nodeNotFound(id);
    draft.elements.splice(element.index, 1);
}
export function applyCanvasLayerMutation(draft, mutation) {
    switch (mutation.kind) {
        case 'add_element':
            requireUnusedCanvasId(draft, mutation.element.id);
            draft.elements.push(cloneCanvasElement(mutation.element));
            return;
        case 'update_element':
            replaceCanvasElement(draft, mutation.element);
            return;
        case 'update_layer': {
            const node = requireFileNode(draft, mutation.nodeId, mutation.kind);
            draft.nodes[node.index] = withFileNodeLayer(node.item, mutation.layer);
            return;
        }
        default:
            throw unsupportedMutation(mutation);
    }
}
function replaceCanvasElement(draft, element) {
    const existing = requireElement(draft, element.id, 'update_element');
    const previousType = existing.item.type;
    const shapeConversion = (previousType === 'rect' && element.type === 'arrow') ||
        (previousType === 'arrow' && element.type === 'rect');
    if (previousType !== element.type && !shapeConversion) {
        throw invalidOperation(`Canvas element type cannot change: ${element.id}`);
    }
    draft.elements[existing.index] = cloneCanvasElement(withCarriedUnknownFields(element, existing.item));
}
function withFileNodeLayer(node, layer) {
    const { layer: previous, ...rest } = node;
    if (!layer)
        return rest;
    return {
        ...rest,
        layer: cloneCanvasLayer(previous ? { ...unknownFields(previous, KNOWN_FIELDS.layer), ...layer } : layer),
    };
}
/**
 * An update replaces the whole element, but the caller only knows the fields of its own
 * version. Fields a newer version stored, on the element and on each payload, are carried
 * over from the stored element so they survive edits made here.
 */
function withCarriedUnknownFields(element, stored) {
    const carried = (key) => {
        const next = element[key];
        const previous = stored[key];
        if (!next || !previous)
            return {};
        return { [key]: { ...unknownFields(previous, KNOWN_FIELDS[key]), ...next } };
    };
    return {
        ...unknownFields(stored, KNOWN_FIELDS.element),
        ...element,
        ...carried('layer'),
        ...carried('text'),
        ...carried('shape'),
        ...carried('line'),
        ...carried('pen'),
        ...carried('frame'),
    };
}
/** Fields of a stored struct this version does not read. */
function unknownFields(value, known) {
    return Object.fromEntries(Object.entries(value).filter(([key, field]) => !known.includes(key) && field !== undefined));
}
/**
 * Canonical deep copy that drops absent optional values. Fields this version does not know
 * were written by a newer one and are kept as they are.
 */
export function cloneCanvasElement(element) {
    return {
        ...unknownFields(element, KNOWN_FIELDS.element),
        id: element.id,
        type: element.type,
        layout: cloneLayout(element.layout),
        ...definedFields({
            layer: element.layer && cloneCanvasLayer(element.layer),
            text: element.text && cloneText(element.text),
            shape: element.shape && cloneShape(element.shape),
            line: element.line && cloneLine(element.line),
            pen: element.pen && clonePen(element.pen),
            frame: element.frame && cloneFrame(element.frame),
        }),
    };
}
export function cloneCanvasLayer(layer) {
    return {
        ...unknownFields(layer, KNOWN_FIELDS.layer),
        ...definedFields({
            parentId: layer.parentId,
            hidden: layer.hidden,
            locked: layer.locked,
            opacity: layer.opacity,
            rotation: layer.rotation,
            name: layer.name,
            shadow: layer.shadow && cloneShadow(layer.shadow),
            blur: layer.blur,
            cornerRadius: layer.cornerRadius,
            fit: layer.fit,
        }),
    };
}
function cloneShadow(shadow) {
    return { x: shadow.x, y: shadow.y, blur: shadow.blur, color: shadow.color };
}
function cloneGradient(gradient) {
    return {
        kind: gradient.kind,
        from: gradient.from,
        to: gradient.to,
        ...definedFields({ angle: gradient.angle }),
    };
}
function cloneLayout(layout) {
    return {
        x: layout.x,
        y: layout.y,
        width: layout.width,
        height: layout.height,
        zIndex: layout.zIndex,
    };
}
function cloneText(text) {
    return {
        ...unknownFields(text, KNOWN_FIELDS.text),
        html: text.html,
        ...definedFields({
            fontFamily: text.fontFamily,
            fontSize: text.fontSize,
            fontWeight: text.fontWeight,
            italic: text.italic,
            underline: text.underline,
            color: text.color,
            align: text.align,
            lineHeight: text.lineHeight,
            letterSpacing: text.letterSpacing,
        }),
    };
}
function cloneShape(shape) {
    return {
        ...unknownFields(shape, KNOWN_FIELDS.shape),
        ...definedFields({
            fill: shape.fill,
            stroke: shape.stroke,
            strokeWidth: shape.strokeWidth,
            cornerRadius: shape.cornerRadius,
            gradient: shape.gradient && cloneGradient(shape.gradient),
        }),
    };
}
function cloneLine(line) {
    return {
        ...unknownFields(line, KNOWN_FIELDS.line),
        start: clonePoint(line.start),
        end: clonePoint(line.end),
        ...cloneStroke(line),
    };
}
function clonePen(pen) {
    return {
        ...unknownFields(pen, KNOWN_FIELDS.pen),
        points: pen.points.map(clonePoint),
        ...cloneStroke(pen),
    };
}
function cloneStroke(value) {
    return definedFields({ stroke: value.stroke, strokeWidth: value.strokeWidth });
}
function cloneFrame(frame) {
    return {
        ...unknownFields(frame, KNOWN_FIELDS.frame),
        ...definedFields({
            background: frame.background,
            gradient: frame.gradient && cloneGradient(frame.gradient),
        }),
    };
}
function clonePoint(point) {
    return { x: point.x, y: point.y };
}
function definedFields(fields) {
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function optional(value, check) {
    return value === undefined || check(value);
}
function isPoint(value) {
    return isRecord(value) && Number.isFinite(value['x']) && Number.isFinite(value['y']);
}
function isNonBlankString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}
function isBoundedString(value, maxLength) {
    return typeof value === 'string' && value.length <= maxLength;
}
/** Colors stay opaque CSS strings; only presence and length are enforced. */
function isColor(value) {
    return isNonBlankString(value) && value.length <= MAX_COLOR_LENGTH;
}
function isBoolean(value) {
    return typeof value === 'boolean';
}
function isUnitInterval(value) {
    return typeof value === 'number' && value >= 0 && value <= 1;
}
function isPositiveNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
function isNonNegativeNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function isFontWeight(value) {
    return (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_FONT_WEIGHT);
}
function invalidOperation(message) {
    return new CanvasServiceError('INVALID_OPERATION', message);
}
function nodeNotFound(id) {
    return new CanvasServiceError('NODE_NOT_FOUND', `Canvas node not found: ${id}`);
}
function unsupportedMutation(mutation) {
    const kind = typeof mutation.kind === 'string' ? mutation.kind : 'unknown';
    return invalidOperation(`Unsupported Canvas mutation: ${kind}`);
}
//# sourceMappingURL=canvas-elements.js.map