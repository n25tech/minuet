import { getUserByGoogleSub, emailBelongsToOtherAccount, createUser, updateUserProfile } from "../_db_d1/user.js";
import { createSession, deleteSession, sessionCookie } from "../_lib/sessions.js";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;
const MIN_JWKS_TTL_MS = 60 * 1000;
const MAX_JWKS_TTL_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

let jwksCache = { keys: new Map(), expiresAt: 0 };

export function clearGoogleJwksCache() {
  jwksCache = { keys: new Map(), expiresAt: 0 };
}

function decodeBase64Url(segment) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function decodeJsonSegment(segment) {
  const bytes = decodeBase64Url(segment);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchGoogleJwks(now = Date.now()) {
  const response = await fetch(GOOGLE_JWKS_URL);
  if (!response.ok) return null;
  const data = await response.json();
  if (!data || !Array.isArray(data.keys)) return null;

  const keys = new Map();
  for (const jwk of data.keys) {
    if (!jwk || jwk.kty !== "RSA" || typeof jwk.kid !== "string" || !jwk.kid) continue;
    try {
      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
      );
      keys.set(jwk.kid, cryptoKey);
    } catch {
      // Skip unsupported or malformed keys.
    }
  }

  const cacheControl = response.headers.get("Cache-Control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch
    ? Math.min(MAX_JWKS_TTL_MS, Math.max(MIN_JWKS_TTL_MS, Number(maxAgeMatch[1]) * 1000))
    : DEFAULT_JWKS_TTL_MS;
  jwksCache = { keys, expiresAt: now + ttlMs };
  return keys;
}

async function getGooglePublicKey(kid, now = Date.now()) {
  if (jwksCache.expiresAt > now && jwksCache.keys.has(kid)) {
    return jwksCache.keys.get(kid);
  }
  const keys = await fetchGoogleJwks(now);
  return keys ? (keys.get(kid) || null) : null;
}

// Verify the Google ID token JWT locally against Google's JWKS and validate its claims.
export async function verifyGoogleToken(idToken, clientId, now = Date.now()) {
  if (typeof idToken !== "string" || !clientId) return null;
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, sigSeg] = parts;

  const header = decodeJsonSegment(headerSeg);
  const payload = decodeJsonSegment(payloadSeg);
  const signature = decodeBase64Url(sigSeg);
  if (!header || !payload || !signature) return null;
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return null;

  const nowSec = Math.floor(now / 1000);
  if (!GOOGLE_ISSUERS.has(payload.iss)) {
    console.error(`Token rejected: iss=${payload.iss}`);
    return null;
  }
  if (payload.aud !== clientId) {
    console.error(`Token rejected: aud=${payload.aud}`);
    return null;
  }
  if (payload.email_verified !== true && payload.email_verified !== "true") {
    console.error(`Token rejected: email_verified=${payload.email_verified}`);
    return null;
  }
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSec - CLOCK_SKEW_SECONDS) {
    console.error(`Token rejected: exp=${payload.exp}`);
    return null;
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > nowSec + CLOCK_SKEW_SECONDS)) {
    console.error(`Token rejected: nbf=${payload.nbf}`);
    return null;
  }

  const publicKey = await getGooglePublicKey(header.kid, now);
  if (!publicKey) return null;
  const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, signature, signingInput);
  if (!valid) return null;

  return payload;
}

export async function onRequestPost(context) {
  try {
    const contentType = (context.request.headers.get("Content-Type") || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return new Response("Content-Type must be application/json", { status: 415 });
    }
    let body = null;
    try { body = await context.request.json(); } catch { /* handled below */ }
    const idToken = body && typeof body.credential === "string" ? body.credential : "";
    if (!idToken) {
      return new Response("Missing credential token", { status: 400 });
    }

    const db = context.env.db;
    const payload = await verifyGoogleToken(idToken, context.env.GOOGLE_CLIENT_ID);
    if (!payload) {
      return new Response("Google token verification failed", { status: 401 });
    }
    if (!payload.sub || !payload.email) {
      return new Response("Missing required user information from Google token", { status: 400 });
    }
    const googleSub = payload.sub;
    const email = payload.email;
    const name = payload.name || null;

    // Accounts are keyed by Google's stable `sub`, never by email (emails can change or be reassigned).
    let status = 200;
    let userId;
    const existing = await getUserByGoogleSub(db, googleSub);
    if (existing) {
      userId = existing.user_id;
      if (existing.email !== email || existing.name !== name) {
        if (await emailBelongsToOtherAccount(db, email, googleSub)) {
          // Don't steal another account's email; keep the stored one.
          await updateUserProfile(db, userId, { email: existing.email, name });
        } else {
          await updateUserProfile(db, userId, { email, name });
        }
      }
    } else {
      if (await emailBelongsToOtherAccount(db, email, googleSub)) {
        // The email was previously used by a different Google account. Never hand that
        // account's data to whoever holds the email now.
        return new Response("This email is linked to a different Google account", { status: 409 });
      }
      userId = await createUser(db, { email, name, googleSub });
      status = 201;
    }

    // Revoke any previous session on this browser before issuing the fresh one.
    await deleteSession(context);
    const { sessionId, ttl } = await createSession(context, userId);
    return Response.json({ userId, email, name }, {
      status,
      headers: {
        "Set-Cookie": sessionCookie(sessionId, ttl),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error(`Auth callback error: ${error}`);
    return new Response("Server Auth Error", { status: 500 });
  }
}
