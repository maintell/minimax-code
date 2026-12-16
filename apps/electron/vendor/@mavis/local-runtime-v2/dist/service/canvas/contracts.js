import { ACCOUNT_ON_HOLD_CODE } from '@mavis/agent-tools/desktop';
const CANVAS_TEXT_ALIGNS = ['left', 'center', 'right'];
export function isCanvasTextAlign(value) {
    return typeof value === 'string' && CANVAS_TEXT_ALIGNS.includes(value);
}
const CANVAS_ELEMENT_TYPES = [
    'text',
    'rect',
    'ellipse',
    'line',
    'arrow',
    'pen',
    'frame',
    'group',
];
export function isCanvasElementType(value) {
    return typeof value === 'string' && CANVAS_ELEMENT_TYPES.includes(value);
}
export class CanvasServiceError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.code = code;
        this.details = details;
        this.name = 'CanvasServiceError';
    }
}
//# sourceMappingURL=contracts.js.map