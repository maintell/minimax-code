export const MCP_OAUTH_CIMD_CLIENT_ID = 'https://code.minimax.io/minimax-code/oauth/mcp-client-code.json';
/** Stable OAuth failure. Messages never contain tokens, secrets, URLs with query strings or response bodies. */
export class McpOAuthError extends Error {
    code;
    name = 'McpOAuthError';
    constructor(code, options) {
        super(code, options);
        this.code = code;
    }
}
//# sourceMappingURL=contracts.js.map