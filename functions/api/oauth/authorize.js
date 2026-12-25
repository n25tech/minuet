import { getUserIdFromSession } from '../_lib/sessions.js';
import {
    ACCESS_LEVELS,
    defaultLevelForScope,
    scopesForLevel,
    getClient,
    isValidCodeChallenge,
    isValidResource,
    createAuthorizationCode,
    randomSecret,
    escapeHtml,
} from '../_lib/oauth.js';

const CSRF_COOKIE = 'minuet_oauth_csrf';

function getCsrfCookie(request) {
    const cookieHeader = request.headers.get('Cookie') || '';
    const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${CSRF_COOKIE}=([^;]*)`));
    if (!match || !match[1]) return null;
    try {
        return decodeURIComponent(match[1]);
    } catch {
        return null;
    }
}

function csrfCookieHeader(value, maxAge = 600) {
    return `${CSRF_COOKIE}=${value}; Path=/api/oauth/authorize; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function redirectWith(redirectUri, params, extraHeaders = {}) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
    }
    return new Response(null, {
        status: 302,
        headers: { Location: url.toString(), 'Cache-Control': 'no-store', ...extraHeaders },
    });
}

function htmlPage(title, body, { status = 200, headers = {}, headExtra = '', scriptNonce = null } = {}) {
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(title)} · Minuet</title>
  <style>
    :root {
      --bg: #f3f3f1; --card: #ffffff; --text: #1f2328; --muted: #565d66;
      --border: #d9d9d5; --accent: #4f7a1f; --accent-text: #ffffff;
      --shadow-dark: #d6d6d2; --shadow-light: #ffffff; --hover: rgba(0,0,0,0.04);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #1c1c1c; --card: #232323; --text: #ececec; --muted: #a6a6a6;
        --border: #363636; --accent: #9cc05a; --accent-text: #151a10;
        --shadow-dark: #0d0d0d; --shadow-light: #2a2a2a; --hover: rgba(255,255,255,0.06);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; min-height: 100dvh; padding: 1.5rem;
      display: grid; place-items: center;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      background: var(--bg); color: var(--text);
    }
    .card {
      width: min(28rem, 100%); padding: 1.75rem; border-radius: 20px;
      background: var(--card);
      box-shadow: 8px 8px 18px var(--shadow-dark), -8px -8px 18px var(--shadow-light);
    }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { margin: 0 0 1rem; color: var(--muted); line-height: 1.45; }
    .account { font-size: 0.9rem; color: var(--text); margin-bottom: 1rem; }
    .client-origin {
      font-size: 0.85rem; color: var(--text); margin: 0 0 1rem; padding: 0.65rem 0.8rem;
      border: 1px solid var(--border); border-radius: 10px; background: var(--hover);
      word-break: break-all;
    }
    .client-origin code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85em; }
    .client-origin small { display: block; color: var(--muted); margin-top: 0.25rem; }
    .levels { display: flex; flex-direction: column; gap: 0.5rem; margin: 0 0 1.25rem; }
    .level {
      display: flex; align-items: flex-start; gap: 0.65rem;
      padding: 0.65rem 0.8rem; border: 1px solid var(--border); border-radius: 10px;
      cursor: pointer;
    }
    .level:has(input:checked) { border-color: var(--accent); background: var(--hover); }
    .level input { margin-top: 0.25rem; accent-color: var(--accent); }
    .level span { display: flex; flex-direction: column; gap: 0.15rem; }
    .level small { color: var(--muted); font-size: 0.85rem; }
    .actions { display: flex; gap: 0.6rem; justify-content: flex-end; }
    button {
      font: inherit; padding: 0.55rem 1.15rem; border-radius: 10px; cursor: pointer;
      border: 1px solid var(--border); background: transparent; color: var(--text);
    }
    button.primary { border-color: var(--accent); background: var(--accent); color: var(--accent-text); font-weight: 600; }
    .error { color: #c0392b; font-size: 0.9rem; margin-top: 0.75rem; }
    .legal { margin-top: 1.1rem; font-size: 0.8rem; color: var(--muted); text-align: center; }
    .legal a { color: inherit; }
    #signin-btn { margin-top: 0.5rem; }
  </style>
  ${headExtra}
</head>
<body>
  <main class="card">${body}</main>
</body>
</html>`;
    const scriptSrc = scriptNonce ? `'nonce-${scriptNonce}' https://accounts.google.com/gsi/client` : "'none'";
    const csp = [
        "default-src 'none'",
        `script-src ${scriptSrc}`,
        "style-src 'unsafe-inline' https://accounts.google.com/gsi/style",
        "connect-src 'self' https://accounts.google.com/gsi/",
        "frame-src https://accounts.google.com/gsi/",
        "img-src 'self' data:",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
    ].join('; ');
    return new Response(html, {
        status,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': csp,
            ...headers,
        },
    });
}

async function validateAuthRequest(db, origin, params) {
    const client = await getClient(db, params.client_id);
    if (!client) return { pageError: 'Unknown OAuth client. Try reconnecting from your AI assistant.' };
    const redirectUri = params.redirect_uri;
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
        return { pageError: 'Invalid redirect_uri for this client.' };
    }
    if (params.response_type !== 'code') {
        return { redirectError: ['unsupported_response_type', 'Only response_type=code is supported.'], client, redirectUri };
    }
    if (!isValidCodeChallenge(params.code_challenge) || params.code_challenge_method !== 'S256') {
        return { redirectError: ['invalid_request', 'PKCE with code_challenge_method=S256 is required.'], client, redirectUri };
    }
    if (!isValidResource(params.resource, origin)) {
        return { redirectError: ['invalid_target', 'Unknown resource URI.'], client, redirectUri };
    }
    return { client, redirectUri };
}

export async function onRequestGet(context) {
    const url = new URL(context.request.url);
    const params = Object.fromEntries(url.searchParams);
    const checked = await validateAuthRequest(context.env.db, url.origin, params);
    if (checked.pageError) {
        return htmlPage('Cannot connect', `<h1>Cannot connect</h1><p>${escapeHtml(checked.pageError)}</p>`, { status: 400 });
    }
    if (checked.redirectError) {
        return redirectWith(checked.redirectUri, {
            error: checked.redirectError[0],
            error_description: checked.redirectError[1],
            state: params.state,
        });
    }

    const { client, redirectUri } = checked;
    const redirectOrigin = new URL(redirectUri).origin;
    const redirectBanner = `
      <div class="client-origin">
        Redirects to <code>${escapeHtml(redirectOrigin)}</code>
        <small>Self-registered client (${escapeHtml(redirectUri)}). Only continue if you initiated this request and trust this destination.</small>
      </div>`;
    const userId = await getUserIdFromSession(context);
    if (!userId) {
        const clientId = context.env.GOOGLE_CLIENT_ID || '';
        const nonce = randomSecret('', 16);
        const body = `
          <h1>Sign in to Minuet</h1>
          <p><strong>${escapeHtml(client.clientName)}</strong> wants to connect to your Minuet notes, to-dos, and calendar. Sign in to continue.</p>
          ${redirectBanner}
          <div id="signin-btn"></div>
          <p id="signin-error" class="error" hidden></p>
          <script nonce="${escapeHtml(nonce)}">
            window.handleCredentialResponse = async function(response) {
              const err = document.getElementById('signin-error');
              err.hidden = true;
              try {
                const res = await fetch('/api/auth/callback', {
                  method: 'POST',
                  credentials: 'include',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ credential: response.credential }),
                });
                if (!res.ok) throw new Error(await res.text() || 'Sign-in failed');
                location.reload();
              } catch (e) {
                err.textContent = e.message || 'Sign-in failed. Please try again.';
                err.hidden = false;
              }
            };
            window.addEventListener('load', function() {
              if (!window.google || !google.accounts || !google.accounts.id) return;
              google.accounts.id.initialize({ client_id: ${JSON.stringify(clientId)}, callback: window.handleCredentialResponse });
              google.accounts.id.renderButton(document.getElementById('signin-btn'), { theme: 'outline', size: 'large' });
            });
          </script>`;
        return htmlPage('Sign in', body, {
            headExtra: '<script src="https://accounts.google.com/gsi/client" async defer></script>',
            scriptNonce: nonce,
        });
    }

    const user = await context.env.db.prepare('SELECT email, name FROM users WHERE user_id = ?').bind(userId).first();
    const csrf = randomSecret('', 24);
    const defaultLevel = defaultLevelForScope(params.scope);
    const hiddenFields = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
        .filter(name => params[name] !== undefined)
        .map(name => `<input type="hidden" name="${name}" value="${escapeHtml(params[name])}">`)
        .join('\n');
    const levelInputs = Object.entries(ACCESS_LEVELS).map(([value, level]) => `
      <label class="level">
        <input type="radio" name="level" value="${value}"${value === defaultLevel ? ' checked' : ''}>
        <span><strong>${escapeHtml(level.label)}</strong><small>${escapeHtml(level.detail)}</small></span>
      </label>`).join('');

    const body = `
      <h1>Connect ${escapeHtml(client.clientName)}</h1>
      <p><strong>${escapeHtml(client.clientName)}</strong> is asking to access your Minuet notes, to-dos, and calendar. You can revoke access or undo its changes anytime under Settings.</p>
      ${redirectBanner}
      <p class="account">Signed in as <strong>${escapeHtml((user && user.email) || userId)}</strong></p>
      <form method="POST" action="/api/oauth/authorize">
        ${hiddenFields}
        <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
        <div class="levels">${levelInputs}</div>
        <div class="actions">
          <button type="submit" name="decision" value="deny">Cancel</button>
          <button type="submit" name="decision" value="allow" class="primary">Allow access</button>
        </div>
      </form>
      <p class="legal"><a href="/privacy" target="_blank" rel="noopener">Privacy Policy</a> · <a href="/terms" target="_blank" rel="noopener">Terms of Service</a></p>`;
    return htmlPage(`Connect ${client.clientName}`, body, {
        headers: { 'Set-Cookie': csrfCookieHeader(csrf, 600) },
    });
}

export async function onRequestPost(context) {
    const url = new URL(context.request.url);
    const form = await context.request.formData();
    const params = Object.fromEntries(form.entries());
    const checked = await validateAuthRequest(context.env.db, url.origin, params);
    if (checked.pageError) {
        return htmlPage('Cannot connect', `<h1>Cannot connect</h1><p>${escapeHtml(checked.pageError)}</p>`, { status: 400 });
    }
    if (checked.redirectError) {
        return redirectWith(checked.redirectUri, {
            error: checked.redirectError[0],
            error_description: checked.redirectError[1],
            state: params.state,
        });
    }

    const userId = await getUserIdFromSession(context);
    if (!userId) {
        return htmlPage('Session expired', '<h1>Session expired</h1><p>Please go back and sign in to Minuet again.</p>', { status: 401 });
    }
    const csrfCookie = getCsrfCookie(context.request);
    if (!csrfCookie || !params.csrf || csrfCookie !== params.csrf) {
        return htmlPage('Invalid request', '<h1>Authorization expired</h1><p>Please start the connection again from your AI assistant.</p>', { status: 403 });
    }

    const clearCsrf = { 'Set-Cookie': csrfCookieHeader('', 0) };
    if (params.decision !== 'allow') {
        return redirectWith(checked.redirectUri, {
            error: 'access_denied',
            error_description: 'The user declined access.',
            state: params.state,
        }, clearCsrf);
    }

    const scopes = scopesForLevel(params.level);
    const code = await createAuthorizationCode(context.env.db, {
        clientId: checked.client.clientId,
        userId,
        redirectUri: checked.redirectUri,
        codeChallenge: params.code_challenge,
        scopes,
        clientName: checked.client.clientName,
        resource: params.resource || `${url.origin}/api/mcp`,
    });
    return redirectWith(checked.redirectUri, { code, state: params.state }, clearCsrf);
}
