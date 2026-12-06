import { OAuthError, registerClient } from '../_lib/oauth.js';

/* RFC 7591 Dynamic Client Registration for MCP OAuth 2.1 clients. */
export async function onRequestPost(context) {
    let body;
    try {
        body = JSON.parse(await context.request.text());
    } catch {
        return Response.json({ error: 'invalid_client_metadata', error_description: 'Request body must be valid JSON.' }, { status: 400 });
    }
    try {
        const registered = await registerClient(context.env.db, body);
        return Response.json(registered, {
            status: 201,
            headers: { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' },
        });
    } catch (error) {
        if (error instanceof OAuthError) {
            return Response.json({ error: error.error, error_description: error.description }, { status: error.status });
        }
        console.error(error);
        return Response.json({ error: 'server_error', error_description: 'Registration failed.' }, { status: 500 });
    }
}
