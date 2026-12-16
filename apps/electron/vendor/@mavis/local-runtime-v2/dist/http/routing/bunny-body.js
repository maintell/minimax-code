/** The JSON object body of a Bunny developer route; anything else reads as `{}`. */
export async function readBunnyRouteBody(context) {
    try {
        const body = await context.req.json();
        return body && typeof body === 'object' ? body : {};
    }
    catch {
        return {};
    }
}
//# sourceMappingURL=bunny-body.js.map