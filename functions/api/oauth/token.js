import { OAuthError, authenticateOAuthClient, exchangeAuthorizationCode, exchangeRefreshToken } from '../_lib/oauth.js';

const NO_STORE = { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' };

async function readTokenParams(request) {
    const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
    const raw = await request.text();
    if (contentType.includes('application/json')) {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
    const params = {};
    for (const [key, value] of new URLSearchParams(raw)) params[key] = value;
    return params;
}

/* OAuth 2.1 Token Endpoint: exchanges authorization codes (PKCE S256) and refresh tokens. */
export async function onRequestPost(context) {
    const params = await readTokenParams(context.request);
    if (!params) {
        return Response.json({ error: 'invalid_request', error_description: 'Malformed request body.' }, { status: 400, headers: NO_STORE });
    }
    try {
        const client = await authenticateOAuthClient(context.env.db, context.request, params);
        const grantType = params.grant_type;
        let payload;
        if (grantType === 'authorization_code') {
            payload = await exchangeAuthorizationCode(context.env.db, {
                client,
                code: params.code,
                redirectUri: params.redirect_uri,
                codeVerifier: params.code_verifier,
                resource: params.resource,
            });
        } else if (grantType === 'refresh_token') {
            payload = await exchangeRefreshToken(context.env.db, {
                client,
                refreshToken: params.refresh_token,
            });
        } else {
            throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
        }
        return Response.json(payload, { status: 200, headers: NO_STORE });
    } catch (error) {
        if (error instanceof OAuthError) {
            return Response.json({ error: error.error, error_description: error.description }, {
                status: error.status,
                headers: {
                    ...NO_STORE,
                    ...(error.status === 401 ? { 'WWW-Authenticate': 'Basic realm="minuet"' } : {}),
                },
            });
        }
        console.error(error);
        return Response.json({ error: 'server_error', error_description: 'Token exchange failed.' }, { status: 500, headers: NO_STORE });
    }
}
