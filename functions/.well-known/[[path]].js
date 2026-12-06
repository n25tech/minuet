import {
    OAUTH_CORS_HEADERS,
    protectedResourceMetadata,
    authorizationServerMetadata,
} from '../api/_lib/oauth.js';

/*
 * OAuth 2.1 discovery endpoints for MCP clients (Claude, ChatGPT, Gemini CLI, etc.):
 *   /.well-known/oauth-protected-resource          (RFC 9728)
 *   /.well-known/oauth-protected-resource/api/mcp  (RFC 9728 path-insertion form)
 *   /.well-known/oauth-authorization-server        (RFC 8414)
 *   /.well-known/oauth-authorization-server/api/mcp
 *   /.well-known/openid-configuration              (fallback for clients probing OIDC metadata)
 */
const PROTECTED_RESOURCE_PATHS = new Set([
    'oauth-protected-resource',
    'oauth-protected-resource/api/mcp',
]);
const AUTH_SERVER_PATHS = new Set([
    'oauth-authorization-server',
    'oauth-authorization-server/api/mcp',
    'openid-configuration',
]);

function wellKnownSubpath(context) {
    if (context.params && Array.isArray(context.params.path)) return context.params.path.join('/');
    return new URL(context.request.url).pathname.replace(/^\/\.well-known\/?/, '').replace(/\/+$/, '');
}

export function onRequestOptions() {
    return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}

export function onRequestGet(context) {
    const subPath = wellKnownSubpath(context);
    const origin = new URL(context.request.url).origin;
    const headers = { ...OAUTH_CORS_HEADERS, 'Cache-Control': 'no-cache' };
    if (PROTECTED_RESOURCE_PATHS.has(subPath)) {
        return Response.json(protectedResourceMetadata(origin), { headers });
    }
    if (AUTH_SERVER_PATHS.has(subPath)) {
        return Response.json(authorizationServerMetadata(origin), { headers });
    }
    return new Response('Not found', { status: 404, headers });
}
