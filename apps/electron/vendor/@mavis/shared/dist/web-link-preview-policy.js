const actionSegments = new Set([
    'auth',
    'oauth',
    'oauth2',
    'sso',
    'saml',
    'authorize',
    'login',
    'logout',
    'signin',
    'signout',
    'magic',
    'magiclink',
    'magiclogin',
    'onetime',
    'onetimekey',
    'onetimelogin',
    'onetimelink',
    'verify',
    'verifyemail',
    'confirm',
    'confirmation',
    'confirmemail',
    'activate',
    'invite',
    'invites',
    'invitation',
    'invitations',
    'acceptinvite',
    'acceptinvitation',
    'resetpassword',
    'unsubscribe',
]);
const documentationRoot = /^\/(?:[a-z]{2}(?:[-_][a-z0-9]{2,8})*\/)?(?:docs?|documentation|guides?|reference|manuals?|tutorials?)\//iu;
const authenticationTopics = new Set(['auth', 'oauth', 'oauth2', 'sso', 'saml']);
const loginArticleSections = new Set([
    'options',
    'overview',
    'configuration',
    'examples',
    'reference',
    'troubleshooting',
]);
const credentialParameters = new Set([
    'code',
    'otp',
    'ticket',
    'usercode',
    'verificationcode',
    'apikey',
    'secret',
    'samlrequest',
    'samlresponse',
    'signature',
    'xamzsignature',
]);
function normalized(value) {
    return value.toLowerCase().replace(/[-_]/gu, '');
}
// Anonymous GETs can redeem action URLs even when the request carries no cookies.
export function isInteractiveWebLink(url) {
    try {
        const path = decodeURIComponent(url.pathname);
        const parts = path.split('/').filter(Boolean).map(normalized);
        const inDocumentation = documentationRoot.test(path) && !parts.includes('callback');
        for (const [index, part] of parts.entries()) {
            if (!actionSegments.has(part))
                continue;
            // A documentation topic can share a name with an authentication endpoint.
            // Keep leaf login pages and explicit actions (e.g. callbacks) guarded.
            if (inDocumentation && authenticationTopics.has(part))
                continue;
            if (inDocumentation &&
                (part === 'login' || part === 'signin') &&
                loginArticleSections.has(parts[index + 1] ?? ''))
                continue;
            return true;
        }
        if (/\/password\/reset(?:\/|$)/iu.test(path))
            return true;
    }
    catch {
        return true;
    }
    for (const key of url.searchParams.keys()) {
        const name = normalized(key);
        if (name.endsWith('token') || credentialParameters.has(name))
            return true;
    }
    return false;
}
//# sourceMappingURL=web-link-preview-policy.js.map