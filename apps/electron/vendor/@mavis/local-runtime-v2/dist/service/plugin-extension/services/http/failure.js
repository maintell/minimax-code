import { isPlainObject } from '../../contracts.js';
import { ExtensionServiceError } from '../../errors.js';
export function failedFetch(request, error) {
    return new ExtensionServiceError('HTTP_FETCH_FAILED', `${request.method} ${request.host}: ${failureReason(error)}`);
}
/** Words, spaces and plain punctuation: no `:`, `/`, `=` or quote that could carry the request. */
const FORWARDED_REASON = /^[\w .,()'-]{1,120}$/u;
/** The network error's code, else its sentence; anything that could quote the request is dropped. */
function failureReason(error) {
    const cause = isPlainObject(error) ? error['cause'] : undefined;
    const code = isPlainObject(cause) ? cause['code'] : undefined;
    const reason = (typeof code === 'string' && code) || errorText(cause) || errorText(error);
    return reason !== undefined && FORWARDED_REASON.test(reason) ? reason : 'fetch failed';
}
function errorText(error) {
    const message = isPlainObject(error) ? error['message'] : undefined;
    return typeof message === 'string' && message ? message : undefined;
}
//# sourceMappingURL=failure.js.map