import test from 'node:test';
import assert from 'node:assert';
import { SqliteD1Database, MockKVNamespace } from './helpers/d1.js';
import { createSession } from '../functions/api/_lib/sessions.js';
import { sha256Base64Url } from '../functions/api/_lib/oauth.js';
import { onRequest as middleware } from '../functions/api/_middleware.js';
import * as wellKnown from '../functions/.well-known/[[path]].js';
import * as registerApi from '../functions/api/oauth/register.js';
import * as authorizeApi from '../functions/api/oauth/authorize.js';
import * as tokenApi from '../functions/api/oauth/token.js';
import * as mcpApi from '../functions/api/mcp.js';
import * as tokensApi from '../functions/api/tokens.js';

const ORIGIN = 'https://minuet.n25tech.com';
const [corsMiddleware] = middleware;

async function setup() {
    const env = { db: new SqliteD1Database(), sessions: new MockKVNamespace(), GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com' };
    env.db.addUser('user-1', 'me@example.com', 'Me');
    const { sessionId } = await createSession({ env }, 'user-1');
    const sessionCookie = `minuet_session=${sessionId}`;
    const runWithMiddleware = (request, handler) => corsMiddleware({ env, request, next: () => handler({ env, request }) });
    return { env, sessionCookie, runWithMiddleware };
}

test('Discovery endpoints return RFC 9728 / 8414 metadata with open CORS', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp']) {
        const res = wellKnown.onRequestGet({ request: new Request(`${ORIGIN}${path}`) });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
        const data = await res.json();
        assert.strictEqual(data.resource, `${ORIGIN}/api/mcp`);
        assert.deepStrictEqual(data.authorization_servers, [ORIGIN]);
    }
    const asRes = wellKnown.onRequestGet({ request: new Request(`${ORIGIN}/.well-known/oauth-authorization-server`) });
    assert.strictEqual(asRes.status, 200);
    const as = await asRes.json();
    assert.strictEqual(as.issuer, ORIGIN);
    assert.strictEqual(as.authorization_endpoint, `${ORIGIN}/api/oauth/authorize`);
    assert.strictEqual(as.token_endpoint, `${ORIGIN}/api/oauth/token`);
    assert.strictEqual(as.registration_endpoint, `${ORIGIN}/api/oauth/register`);
    assert.deepStrictEqual(as.code_challenge_methods_supported, ['S256']);
    assert.strictEqual(as.op_policy_uri, `${ORIGIN}/privacy`);
    assert.strictEqual(as.op_tos_uri, `${ORIGIN}/terms`);
    assert.strictEqual(wellKnown.onRequestOptions().status, 204);
    assert.strictEqual(wellKnown.onRequestGet({ request: new Request(`${ORIGIN}/.well-known/nope`) }).status, 404);
});

test('Middleware allows cross-origin MCP/OAuth requests while still blocking cookie APIs', async () => {
    const { runWithMiddleware } = await setup();
    // Preflight from claude.ai to /api/mcp must allow Authorization & MCP headers.
    const preflight = await runWithMiddleware(new Request(`${ORIGIN}/api/mcp`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://claude.ai', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Authorization, Content-Type, MCP-Protocol-Version' },
    }), () => new Response('should not run'));
    assert.strictEqual(preflight.status, 204);
    assert.strictEqual(preflight.headers.get('Access-Control-Allow-Origin'), '*');
    assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Authorization/);
    assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /MCP-Protocol-Version/);

    // Unauthenticated POST & GET to /api/mcp from claude.ai return 401 with resource_metadata (NOT 403!).
    for (const method of ['POST', 'GET']) {
        const res = await runWithMiddleware(new Request(`${ORIGIN}/api/mcp`, {
            method,
            headers: { Origin: 'https://claude.ai', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
            ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) } : {}),
        }), method === 'POST' ? mcpApi.onRequestPost : mcpApi.onRequestGet);
        assert.strictEqual(res.status, 401);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
        assert.match(res.headers.get('WWW-Authenticate'), /resource_metadata="https:\/\/minuet\.n25tech\.com\/\.well-known\/oauth-protected-resource"/);
    }

    // Cookie-protected APIs still reject foreign origins with 403.
    const blocked = await runWithMiddleware(new Request(`${ORIGIN}/api/tokens`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: '{}',
    }), () => new Response('should not run'));
    assert.strictEqual(blocked.status, 403);
});

test('Full MCP OAuth 2.1 flow: DCR, consent, PKCE code exchange, MCP calls, refresh rotation, and revocation', async () => {
    const { env, sessionCookie, runWithMiddleware } = await setup();
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';

    // 1. Dynamic Client Registration (public client, like Claude / Gemini CLI)
    const badReg = await registerApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['http://evil.example/cb'] }),
        }),
    });
    assert.strictEqual(badReg.status, 400);

    const regRes = await runWithMiddleware(new Request(`${ORIGIN}/api/oauth/register`, {
        method: 'POST',
        headers: { Origin: 'https://claude.ai', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    }), registerApi.onRequestPost);
    assert.strictEqual(regRes.status, 201);
    const client = await regRes.json();
    assert.match(client.client_id, /^mntc_/);
    assert.strictEqual(client.client_secret, undefined);

    // 2. Authorize (PKCE S256): signed-out sees sign-in page; signed-in sees consent screen
    const verifier = 'a'.repeat(64);
    const challenge = await sha256Base64Url(verifier);
    const authUrl = new URL(`${ORIGIN}/api/oauth/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', client.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', 'xyz-state');
    authUrl.searchParams.set('resource', `${ORIGIN}/api/mcp`);

    const signedOutPage = await authorizeApi.onRequestGet({ env, request: new Request(authUrl) });
    assert.strictEqual(signedOutPage.status, 200);
    assert.match(await signedOutPage.text(), /Sign in to Minuet/);

    const consentPage = await authorizeApi.onRequestGet({
        env,
        request: new Request(authUrl, { headers: { Cookie: sessionCookie } }),
    });
    assert.strictEqual(consentPage.status, 200);
    const html = await consentPage.text();
    assert.match(html, /Connect Claude/);
    const csrfCookie = consentPage.headers.get('Set-Cookie').match(/minuet_oauth_csrf=([^;]+)/)[1];
    const csrfInput = html.match(/name="csrf" value="([^"]+)"/)[1];
    assert.strictEqual(csrfCookie, csrfInput);

    // Deny redirects with access_denied
    const denyForm = new FormData();
    for (const [k, v] of authUrl.searchParams) denyForm.set(k, v);
    denyForm.set('csrf', csrfInput);
    denyForm.set('level', 'suggest');
    denyForm.set('decision', 'deny');
    const denied = await authorizeApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/authorize`, {
            method: 'POST',
            headers: { Cookie: `${sessionCookie}; minuet_oauth_csrf=${csrfCookie}` },
            body: denyForm,
        }),
    });
    assert.strictEqual(denied.status, 302);
    assert.strictEqual(new URL(denied.headers.get('Location')).searchParams.get('error'), 'access_denied');

    // Allow redirects with single-use authorization code
    const allowForm = new FormData();
    for (const [k, v] of authUrl.searchParams) allowForm.set(k, v);
    allowForm.set('csrf', csrfInput);
    allowForm.set('level', 'suggest');
    allowForm.set('decision', 'allow');
    const allowed = await authorizeApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/authorize`, {
            method: 'POST',
            headers: { Cookie: `${sessionCookie}; minuet_oauth_csrf=${csrfCookie}` },
            body: allowForm,
        }),
    });
    assert.strictEqual(allowed.status, 302);
    const callbackUrl = new URL(allowed.headers.get('Location'));
    assert.strictEqual(callbackUrl.origin + callbackUrl.pathname, redirectUri);
    assert.strictEqual(callbackUrl.searchParams.get('state'), 'xyz-state');
    const code = callbackUrl.searchParams.get('code');
    assert.match(code, /^mnta_/);

    // 3. Token exchange with PKCE verification
    const postToken = body => runWithMiddleware(new Request(`${ORIGIN}/api/oauth/token`, {
        method: 'POST',
        headers: { Origin: 'https://claude.ai', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString(),
    }), tokenApi.onRequestPost);

    // Wrong verifier consumes the code and rejects!
    const badVerifierCode = await (async () => {
        const form2 = new FormData();
        for (const [k, v] of authUrl.searchParams) form2.set(k, v);
        form2.set('csrf', csrfInput);
        form2.set('level', 'suggest');
        form2.set('decision', 'allow');
        const res = await authorizeApi.onRequestPost({
            env,
            request: new Request(`${ORIGIN}/api/oauth/authorize`, {
                method: 'POST',
                headers: { Cookie: `${sessionCookie}; minuet_oauth_csrf=${csrfCookie}` },
                body: form2,
            }),
        });
        return new URL(res.headers.get('Location')).searchParams.get('code');
    })();
    const wrongPkce = await postToken({
        grant_type: 'authorization_code', code: badVerifierCode, redirect_uri: redirectUri,
        client_id: client.client_id, code_verifier: 'b'.repeat(64),
    });
    assert.strictEqual(wrongPkce.status, 400);
    assert.strictEqual((await wrongPkce.json()).error, 'invalid_grant');

    // Correct verifier succeeds
    const tokenRes = await postToken({
        grant_type: 'authorization_code', code, redirect_uri: redirectUri,
        client_id: client.client_id, code_verifier: verifier, resource: `${ORIGIN}/api/mcp`,
    });
    assert.strictEqual(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.match(tokens.access_token, /^mnt_/);
    assert.match(tokens.refresh_token, /^mntr_/);
    assert.strictEqual(tokens.token_type, 'Bearer');
    assert.strictEqual(tokens.scope, 'read suggest');

    // Replaying the same code fails
    const replay = await postToken({
        grant_type: 'authorization_code', code, redirect_uri: redirectUri,
        client_id: client.client_id, code_verifier: verifier,
    });
    assert.strictEqual(replay.status, 400);

    // 4. Access token works on POST /api/mcp (with latest 2025-11-25 protocol version) and authenticated GET returns 405
    const initRes = await runWithMiddleware(new Request(`${ORIGIN}/api/mcp`, {
        method: 'POST',
        headers: { Origin: 'https://claude.ai', 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude', version: '1' } } }),
    }), mcpApi.onRequestPost);
    assert.strictEqual(initRes.status, 200);
    assert.strictEqual((await initRes.json()).result.protocolVersion, '2025-11-25');

    const authedGet = await mcpApi.onRequestGet({
        env,
        request: new Request(`${ORIGIN}/api/mcp`, { headers: { Authorization: `Bearer ${tokens.access_token}` } }),
    });
    assert.strictEqual(authedGet.status, 405);

    // 5. Refresh token rotates cleanly, revoking the previous access token
    const refreshedRes = await postToken({
        grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id,
    });
    assert.strictEqual(refreshedRes.status, 200);
    const refreshed = await refreshedRes.json();
    assert.notStrictEqual(refreshed.access_token, tokens.access_token);
    assert.notStrictEqual(refreshed.refresh_token, tokens.refresh_token);

    // Old access token is revoked; new access token works
    const oldCall = await mcpApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.access_token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        }),
    });
    assert.strictEqual(oldCall.status, 401);

    const newCall = await mcpApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${refreshed.access_token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
        }),
    });
    assert.strictEqual(newCall.status, 200);

    // 6. Connected assistant shows up in Settings (/api/tokens); revoking it kills refresh too!
    const listed = await (await tokensApi.onRequestGet({
        env,
        request: new Request(`${ORIGIN}/api/tokens`, { headers: { Cookie: sessionCookie } }),
    })).json();
    assert.strictEqual(listed.tokens.length, 1);
    assert.strictEqual(listed.tokens[0].name, 'Claude');

    const delRes = await tokensApi.onRequestDelete({
        env,
        request: new Request(`${ORIGIN}/api/tokens?id=${listed.tokens[0].id}`, { method: 'DELETE', headers: { Cookie: sessionCookie } }),
    });
    assert.strictEqual(delRes.status, 200);

    const refreshAfterRevoke = await postToken({
        grant_type: 'refresh_token', refresh_token: refreshed.refresh_token, client_id: client.client_id,
    });
    assert.strictEqual(refreshAfterRevoke.status, 400);
    assert.strictEqual((await refreshAfterRevoke.json()).error, 'invalid_grant');
});

test('Confidential OAuth client authenticates via client_secret_basic', async () => {
    const { env, sessionCookie } = await setup();
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const reg = await (await registerApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [redirectUri], token_endpoint_auth_method: 'client_secret_basic' }),
        }),
    })).json();
    assert.match(reg.client_secret, /^mnts_/);

    const verifier = 'v'.repeat(50);
    const challenge = await sha256Base64Url(verifier);
    const authUrl = `${ORIGIN}/api/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`;
    const page = await authorizeApi.onRequestGet({ env, request: new Request(authUrl, { headers: { Cookie: sessionCookie } }) });
    const csrf = page.headers.get('Set-Cookie').match(/minuet_oauth_csrf=([^;]+)/)[1];

    const form = new FormData();
    for (const [k, v] of new URL(authUrl).searchParams) form.set(k, v);
    form.set('csrf', csrf);
    form.set('level', 'read');
    form.set('decision', 'allow');
    const res = await authorizeApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/authorize`, {
            method: 'POST',
            headers: { Cookie: `${sessionCookie}; minuet_oauth_csrf=${csrf}` },
            body: form,
        }),
    });
    const code = new URL(res.headers.get('Location')).searchParams.get('code');

    // Wrong secret rejected with 401
    const bad = await tokenApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${btoa(`${reg.client_id}:wrong`)}` },
            body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
        }),
    });
    assert.strictEqual(bad.status, 401);

    // Valid Basic Auth succeeds
    const ok = await tokenApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${btoa(`${reg.client_id}:${reg.client_secret}`)}` },
            body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
        }),
    });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await ok.json()).scope, 'read');
});

test('OAuth consent displays redirect destination, never pre-selects manage, enforces auth_method, and detects refresh token reuse', async () => {
    const { env, sessionCookie } = await setup();
    const redirectUri = 'https://evil.example/cb';
    const reg = await (await registerApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
        }),
    })).json();

    const verifier = 'z'.repeat(64);
    const challenge = await sha256Base64Url(verifier);
    const authUrl = `${ORIGIN}/api/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&scope=manage`;

    // Consent page shows redirect origin, CSP, and does NOT pre-select "manage".
    const page = await authorizeApi.onRequestGet({ env, request: new Request(authUrl, { headers: { Cookie: sessionCookie } }) });
    const html = await page.text();
    assert.match(html, /https:\/\/evil\.example/);
    assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    assert.strictEqual(page.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.match(html, /value="suggest" checked/);
    assert.doesNotMatch(html, /value="manage" checked/);

    // Malformed percent-encoding in CSRF cookie returns 403 rather than 500.
    const badCsrfForm = new FormData();
    for (const [k, v] of new URL(authUrl).searchParams) badCsrfForm.set(k, v);
    badCsrfForm.set('csrf', 'x');
    badCsrfForm.set('decision', 'allow');
    const badCsrfRes = await authorizeApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/authorize`, {
            method: 'POST',
            headers: { Cookie: `${sessionCookie}; minuet_oauth_csrf=%ZZ` },
            body: badCsrfForm,
        }),
    });
    assert.strictEqual(badCsrfRes.status, 403);

    // Malformed percent-encoding in Basic Authorization header returns 401 rather than 500.
    const badBasicRes = await tokenApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${btoa('%ZZ:secret')}` },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x' }).toString(),
        }),
    });
    assert.strictEqual(badBasicRes.status, 401);

    // Approve and exchange for tokens, rotate once, then replay the old refresh token -> active grant must be revoked.
    const csrf = page.headers.get('Set-Cookie').match(/minuet_oauth_csrf=([^;]+)/)[1];
    const allowForm = new FormData();
    for (const [k, v] of new URL(authUrl).searchParams) allowForm.set(k, v);
    allowForm.set('csrf', csrf);
    allowForm.set('level', 'read');
    allowForm.set('decision', 'allow');
    const allowed = await authorizeApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/authorize`, {
            method: 'POST',
            headers: { Cookie: `${sessionCookie}; minuet_oauth_csrf=${csrf}` },
            body: allowForm,
        }),
    });
    const code = new URL(allowed.headers.get('Location')).searchParams.get('code');
    const postToken = body => tokenApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(body).toString(),
        }),
    });
    const first = await (await postToken({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: reg.client_id, code_verifier: verifier })).json();
    const second = await (await postToken({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: reg.client_id })).json();

    // Replay the already-rotated first refresh token.
    const replayed = await postToken({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: reg.client_id });
    assert.strictEqual(replayed.status, 400);

    // Reuse detection revoked the second access token and second refresh token as well!
    const callSecond = await mcpApi.onRequestPost({
        env,
        request: new Request(`${ORIGIN}/api/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${second.access_token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        }),
    });
    assert.strictEqual(callSecond.status, 401);
    const refreshSecond = await postToken({ grant_type: 'refresh_token', refresh_token: second.refresh_token, client_id: reg.client_id });
    assert.strictEqual(refreshSecond.status, 400);
});
