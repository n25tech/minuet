import { createToken, revokeToken } from './tokens.js';

/*
 * OAuth 2.1 + PKCE + Dynamic Client Registration (RFC 7591 / 8414 / 9728) for Minuet's MCP server.
 *
 * Access tokens minted through OAuth are stored in the same `api_tokens` table as manual tokens,
 * so connected assistants (Claude, ChatGPT, Gemini CLI, etc.) appear in Minuet's Settings with
 * Revoke and Undo history.
 */

export const OAUTH_CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Session-Id',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
};

export const ACCESS_LEVELS = {
    read: { scopes: ['read'], label: 'View only', detail: 'See notes, to-dos and the calendar.' },
    suggest: { scopes: ['read', 'suggest'], label: 'View and suggest', detail: 'Also add and change notes, to-dos and suggested tasks. Can\'t commit tasks to fixed times or delete anything.' },
    manage: { scopes: ['read', 'suggest', 'manage'], label: 'Full control', detail: 'Also commit tasks to fixed times, change committed tasks, delete, and undo.' },
};

const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_DAYS = 90;
const ACCESS_TOKEN_TTL_SECONDS = ACCESS_TOKEN_DAYS * 24 * 60 * 60;
const REFRESH_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE = /^[A-Za-z0-9\-_]{43,128}$/;

export class OAuthError extends Error {
    constructor(error, description, status = 400) {
        super(description);
        this.error = error;
        this.description = description;
        this.status = status;
    }
}

function bytesToBase64Url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomSecret(prefix = '', byteLength = 32) {
    return prefix + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256Base64Url(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return bytesToBase64Url(new Uint8Array(digest));
}

export function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function protectedResourceMetadata(origin) {
    return {
        resource: `${origin}/api/mcp`,
        authorization_servers: [origin],
        scopes_supported: ['read', 'suggest', 'manage'],
        bearer_methods_supported: ['header'],
    };
}

export function authorizationServerMetadata(origin) {
    return {
        issuer: origin,
        authorization_endpoint: `${origin}/api/oauth/authorize`,
        token_endpoint: `${origin}/api/oauth/token`,
        registration_endpoint: `${origin}/api/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: AUTH_METHODS,
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['read', 'suggest', 'manage'],
        op_policy_uri: `${origin}/privacy`,
        op_tos_uri: `${origin}/terms`,
    };
}

/* Valid OAuth 2.1 redirect URI: https://, or http:// on loopback only; no fragments. */
export function isValidRedirectUri(uri) {
    if (typeof uri !== 'string' || !uri || uri.length > 500) return false;
    let parsed;
    try {
        parsed = new URL(uri);
    } catch {
        return false;
    }
    if (parsed.hash) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return true;
    return false;
}

/* RFC 8707 resource indicator: accepts this server's MCP URL (or origin). */
export function isValidResource(resource, origin) {
    if (!resource) return true;
    const normalized = String(resource).replace(/\/+$/, '');
    return normalized === `${origin}/api/mcp` || normalized === origin;
}

export function isValidCodeChallenge(challenge) {
    return typeof challenge === 'string' && PKCE_CHALLENGE.test(challenge);
}

export function defaultLevelForScope(scopeString) {
    const requested = new Set(String(scopeString || '').split(/\s+/).filter(Boolean));
    if (requested.has('manage')) return 'manage';
    if (requested.has('suggest')) return 'suggest';
    if (requested.has('read') && requested.size === 1) return 'read';
    return 'suggest';
}

export function scopesForLevel(level) {
    return (ACCESS_LEVELS[level] || ACCESS_LEVELS.suggest).scopes;
}

/* RFC 7591 Dynamic Client Registration. */
export async function registerClient(db, body, now = Date.now()) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new OAuthError('invalid_client_metadata', 'Registration body must be a JSON object.');
    }
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > 20 || !redirectUris.every(isValidRedirectUri)) {
        throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be a non-empty list of valid https (or localhost) URIs.');
    }
    const authMethod = body.token_endpoint_auth_method ?? 'none';
    if (!AUTH_METHODS.includes(authMethod)) {
        throw new OAuthError('invalid_client_metadata', `token_endpoint_auth_method must be one of: ${AUTH_METHODS.join(', ')}.`);
    }
    const rawName = typeof body.client_name === 'string' ? body.client_name.trim() : '';
    const fallbackHost = new URL(redirectUris[0]).hostname;
    const clientName = (rawName || fallbackHost || 'AI Assistant').slice(0, 60);
    const clientId = randomSecret('mntc_', 18);
    const clientSecret = authMethod === 'none' ? null : randomSecret('mnts_', 32);
    const secretHash = clientSecret ? await sha256Hex(clientSecret) : null;

    await db.prepare(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, auth_method, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).bind(clientId, secretHash, clientName, JSON.stringify(redirectUris), authMethod, now).run();

    return {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: Math.floor(now / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
    };
}

export async function getClient(db, clientId) {
    if (typeof clientId !== 'string' || !clientId) return null;
    const row = await db.prepare('SELECT client_id, client_secret_hash, client_name, redirect_uris, auth_method FROM oauth_clients WHERE client_id = ?')
        .bind(clientId).first();
    if (!row) return null;
    return {
        clientId: row.client_id,
        clientSecretHash: row.client_secret_hash,
        clientName: row.client_name,
        redirectUris: JSON.parse(row.redirect_uris),
        authMethod: row.auth_method,
    };
}

/* Parse client_id and optional client_secret from Basic Auth header or form/JSON body. */
export async function authenticateOAuthClient(db, request, params) {
    let clientId = params.client_id || '';
    let clientSecret = params.client_secret || '';
    const authHeader = request.headers.get('Authorization') || '';
    const basic = authHeader.match(/^Basic\s+(\S+)$/i);
    if (basic) {
        let decoded;
        try {
            decoded = atob(basic[1]);
        } catch {
            throw new OAuthError('invalid_client', 'Malformed Basic authorization header.', 401);
        }
        const sep = decoded.indexOf(':');
        if (sep === -1) throw new OAuthError('invalid_client', 'Malformed Basic authorization header.', 401);
        const headerId = decodeURIComponent(decoded.slice(0, sep).replace(/\+/g, ' '));
        const headerSecret = decodeURIComponent(decoded.slice(sep + 1).replace(/\+/g, ' '));
        if (clientId && clientId !== headerId) throw new OAuthError('invalid_client', 'Client ID mismatch.', 401);
        clientId = headerId;
        clientSecret = headerSecret;
    }
    const client = await getClient(db, clientId);
    if (!client) throw new OAuthError('invalid_client', 'Unknown client_id.', 401);
    if (client.clientSecretHash) {
        if (!clientSecret || await sha256Hex(clientSecret) !== client.clientSecretHash) {
            throw new OAuthError('invalid_client', 'Invalid client_secret.', 401);
        }
    }
    return client;
}

export async function createAuthorizationCode(db, { clientId, userId, redirectUri, codeChallenge, scopes, clientName, resource }, now = Date.now()) {
    const code = randomSecret('mnta_', 32);
    await db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').bind(now).run();
    await db.prepare(`INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, client_name, resource, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(await sha256Hex(code), clientId, userId, redirectUri, codeChallenge, scopes.join(','), clientName, resource || null, now + CODE_TTL_MS).run();
    return code;
}

async function issueTokenPair(db, { userId, clientId, clientName, scopes }, now = Date.now()) {
    let created;
    try {
        created = await createToken(db, userId, { name: clientName.slice(0, 60), scopes, expiresInDays: ACCESS_TOKEN_DAYS });
    } catch (error) {
        throw new OAuthError('server_error', error.message || 'Could not issue access token.', 500);
    }
    const refreshToken = randomSecret('mntr_', 32);
    await db.prepare(`INSERT INTO oauth_refresh_tokens (token_hash, api_token_id, client_id, user_id, scopes, client_name, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(await sha256Hex(refreshToken), created.id, clientId, userId, scopes.join(','), clientName, now + REFRESH_TOKEN_TTL_MS).run();
    return {
        access_token: created.token,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshToken,
        scope: scopes.join(' '),
    };
}

export async function exchangeAuthorizationCode(db, { client, code, redirectUri, codeVerifier, resource }, now = Date.now()) {
    if (!code || !redirectUri || !codeVerifier) {
        throw new OAuthError('invalid_request', 'code, redirect_uri, and code_verifier are required.');
    }
    if (!PKCE_VERIFIER.test(codeVerifier)) {
        throw new OAuthError('invalid_grant', 'Invalid code_verifier.');
    }
    const codeHash = await sha256Hex(code);
    const row = await db.prepare(`SELECT client_id, user_id, redirect_uri, code_challenge, scopes, client_name, resource, expires_at
        FROM oauth_codes WHERE code_hash = ?`).bind(codeHash).first();
    if (!row) throw new OAuthError('invalid_grant', 'Authorization code is invalid or has already been used.');
    // Single-use: consume immediately regardless of whether verification succeeds.
    const consumed = await db.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').bind(codeHash).run();
    if (consumed.meta.changes !== 1) throw new OAuthError('invalid_grant', 'Authorization code has already been used.');
    if (row.expires_at <= now) throw new OAuthError('invalid_grant', 'Authorization code has expired.');
    if (row.client_id !== client.clientId || row.redirect_uri !== redirectUri) {
        throw new OAuthError('invalid_grant', 'Authorization code does not match client or redirect_uri.');
    }
    if (row.resource && resource && String(row.resource).replace(/\/+$/, '') !== String(resource).replace(/\/+$/, '')) {
        throw new OAuthError('invalid_grant', 'Resource mismatch.');
    }
    if (await sha256Base64Url(codeVerifier) !== row.code_challenge) {
        throw new OAuthError('invalid_grant', 'PKCE code_verifier verification failed.');
    }
    return issueTokenPair(db, {
        userId: row.user_id,
        clientId: row.client_id,
        clientName: row.client_name,
        scopes: row.scopes.split(','),
    }, now);
}

export async function exchangeRefreshToken(db, { client, refreshToken }, now = Date.now()) {
    if (!refreshToken) throw new OAuthError('invalid_request', 'refresh_token is required.');
    const tokenHash = await sha256Hex(refreshToken);
    const row = await db.prepare(`SELECT r.api_token_id, r.client_id, r.user_id, r.scopes, r.client_name, r.expires_at, r.revoked_at, t.revoked_at AS api_revoked_at
        FROM oauth_refresh_tokens r JOIN api_tokens t ON t.id = r.api_token_id
        WHERE r.token_hash = ?`).bind(tokenHash).first();
    if (!row || row.revoked_at || row.api_revoked_at || row.expires_at <= now || row.client_id !== client.clientId) {
        throw new OAuthError('invalid_grant', 'Refresh token is invalid, expired, or revoked.');
    }
    const rotated = await db.prepare('UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
        .bind(now, tokenHash).run();
    if (rotated.meta.changes !== 1) throw new OAuthError('invalid_grant', 'Refresh token was already used.');
    // Revoke the previous access token before issuing the new one so rotating never hits the token cap.
    await revokeToken(db, row.user_id, row.api_token_id);
    return issueTokenPair(db, {
        userId: row.user_id,
        clientId: row.client_id,
        clientName: row.client_name,
        scopes: row.scopes.split(','),
    }, now);
}
