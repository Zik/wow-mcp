/**
 * OAuth 2.1 provider for the MCP HTTP endpoint.
 *
 * Implements:
 *  - RFC 9728  Protected Resource Metadata  (/.well-known/oauth-protected-resource)
 *  - RFC 8414  Authorization Server Metadata (/.well-known/oauth-authorization-server)
 *  - RFC 7591  Dynamic Client Registration   (POST /register)
 *  - OAuth 2.1 Authorization Code + PKCE     (GET|POST /authorize, POST /token)
 *  - OAuth 2.0 Client Credentials grant      (POST /token) — fallback for CLI/Warp
 *
 * Storage is delegated to an OAuthStore implementation (in-memory or PostgreSQL).
 */

import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { Env } from './config/env.js';
import { createStore, type OAuthStore } from './store/index.js';
import { logger } from './util/logger.js';

// ── Env check ──────────────────────────────────────────────────────────────────

export function isAuthEnabled(env: Env): boolean {
  return Boolean(env.MCP_AUTH_SECRET);
}

// ── Store lifecycle ────────────────────────────────────────────────────────────

let store: OAuthStore;
let cleanupTimer: ReturnType<typeof setInterval> | undefined;

/** Initialise the OAuth store. Must be called once before handling requests. */
export async function initAuthStore(env: Env): Promise<void> {
  store = await createStore(env);

  // Periodic cleanup of expired auth codes & tokens
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = setInterval(() => { void store.cleanup(); }, 60_000);
  cleanupTimer.unref();
}

/** Shut down the store (pool connections, etc.). */
export async function closeAuthStore(): Promise<void> {
  if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = undefined; }
  await store?.close();
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function json(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

/** Derive the public-facing base URL from the request (reverse-proxy aware). */
export function getBaseUrl(req: IncomingMessage): string {
  const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() ?? 'http';
  const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() ?? req.headers['host'] ?? 'localhost';
  return `${proto}://${host}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── PKCE ───────────────────────────────────────────────────────────────────────

function verifyCodeChallenge(codeVerifier: string, codeChallenge: string, method: string): boolean {
  if (method !== 'S256' || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) return false;
  const computed = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return computed === codeChallenge;
}

// ── Protected Resource Metadata (RFC 9728) ─────────────────────────────────────

export function handleProtectedResourceMetadata(env: Env, req: IncomingMessage, res: ServerResponse): void {
  if (!isAuthEnabled(env)) { res.writeHead(404).end(); return; }
  const base = getBaseUrl(req);
  json(res, 200, {
    resource: base,
    authorization_servers: [base],
    scopes_supported: ['offline_access'],
    bearer_methods_supported: ['header'],
  });
}

// ── Authorization Server Metadata (RFC 8414) ──────────────────────────────────

export function handleAuthServerMetadata(env: Env, req: IncomingMessage, res: ServerResponse): void {
  if (!isAuthEnabled(env)) { res.writeHead(404).end(); return; }
  const base = getBaseUrl(req);
  json(res, 200, {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['offline_access'],
  });
}

// ── Dynamic Client Registration (RFC 7591) ────────────────────────────────────

const loopbackAuthority = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d+)?(?=[/?]|$)/i;

function isAllowedRedirectUri(uri: string): boolean {
  // Reject ambiguous inputs before the URL parser strips or normalizes them.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(uri)?.[1];
  if (!authority || authority.includes('@') || /[\s\x00-\x1f\x7f\\#]|%(?![\da-f]{2})/i.test(uri)) return false;
  const url = URL.parse(uri);
  if (!url || url.hostname.includes('*')) return false;
  return url.protocol === 'https:' || loopbackAuthority.test(uri);
}

function matchesRedirectUri(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  // RFC 8252 §7.3: only the HTTP loopback port may vary. Preserve the raw path and query.
  if (!loopbackAuthority.test(requested)) return false;
  const target = requested.replace(loopbackAuthority, '$1');
  return registered.some(uri => typeof uri === 'string' && uri.replace(loopbackAuthority, '$1') === target
    && isAllowedRedirectUri(uri));
}

// Dynamic clients use PKCE. The shared secret is only for the separate CLI grant.
const registrationSchema = z.object({
  redirect_uris: z.array(z.string().refine(isAllowedRedirectUri)).min(1),
  client_name: z.string().refine(name => !name.includes('\0')).optional(),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token']))
    .refine(types => types.includes('authorization_code')).default(['authorization_code']),
  response_types: z.array(z.literal('code')).length(1).default(['code']),
  token_endpoint_auth_method: z.literal('none').default('none'),
});

export async function handleRegister(env: Env, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAuthEnabled(env)) { res.writeHead(404).end(); return; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }

  let body: unknown;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    json(res, 400, { error: 'invalid_request', error_description: 'Invalid JSON body' });
    return;
  }

  const parsed = registrationSchema.safeParse(body);
  if (!parsed.success) {
    const invalidRedirect = parsed.error.issues.some(issue => issue.path[0] === 'redirect_uris');
    json(res, 400, { error: invalidRedirect ? 'invalid_redirect_uri' : 'invalid_client_metadata' });
    return;
  }
  const {
    redirect_uris: redirectUris, client_name: clientName, grant_types: grantTypes,
    response_types: responseTypes, token_endpoint_auth_method: tokenEndpointAuthMethod,
  } = parsed.data;

  const clientId = crypto.randomUUID();
  const record = { clientId, redirectUris, clientName, grantTypes, responseTypes, tokenEndpointAuthMethod };
  await store.setClient(clientId, record);

  logger.info({ clientId, clientName }, 'Registered new OAuth client');

  json(res, 201, {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: tokenEndpointAuthMethod,
  });
}

// ── Authorization Endpoint ─────────────────────────────────────────────────────

function renderAuthorizePage(params: Record<string, string>, error?: string): string {
  const hidden = Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('\n      ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize — WoW MCP</title>
  <meta name="referrer" content="no-referrer">
  <style>
    * { box-sizing: border-box }
    body {
      margin: 0; min-height: 100vh; min-height: 100svh; padding: 64px 18px 34px;
      display: grid; place-items: center; isolation: isolate; color: #ede6d7;
      font: 16px/1.5 system-ui, sans-serif; color-scheme: dark;
      background: radial-gradient(ellipse at 50% 32%, #23516c 0, #10243d 40%, #060b16 80%);
    }
    body::before, body::after { content: ""; position: fixed; inset: 0; z-index: -1 }
    body::before {
      background: radial-gradient(1.5px 1.5px at 12% 18%, #ffefbf, transparent) 0 0/193px 137px,
        radial-gradient(2px 2px at 72% 68%, #98d7ff, transparent) 0 0/317px 219px,
        radial-gradient(1px 1px at 33% 44%, #fff, transparent) 0 0/93px 111px;
      opacity: .65;
    }
    body::after {
      background: linear-gradient(165deg, #224057, #080f1c 64%, #030610);
      clip-path: polygon(0 43%, 7% 55%, 13% 48%, 24% 67%, 29% 62%, 46% 79%,
        62% 66%, 69% 71%, 80% 51%, 84% 56%, 94% 39%, 100% 48%, 100% 100%, 0 100%);
    }
    main {
      width: min(100%, 420px); padding: 0 clamp(22px, 6vw, 42px) 42px; text-align: center;
      border: 1px solid #ba915b; outline: 1px solid #83633c88; outline-offset: -7px;
      border-radius: 14px; background: linear-gradient(#14273b, #0b1424 54%, #0c111c);
      box-shadow: 0 28px 80px #020510aa, inset 0 0 32px #0006;
    }
    svg { display: block; width: 112px; margin: -50px auto 10px; filter: drop-shadow(0 0 16px #36bcff66) }
    h1 { margin: 0; color: #ffe1a3; font: 500 clamp(26px, 7vw, 34px)/1.2 Georgia, serif }
    h1 span { display: block; color: #e6bc75; font: 700 13px/2 system-ui; letter-spacing: .24em; text-transform: uppercase }
    p { margin: 14px auto 26px; max-width: 30ch; font-size: 15px; color: #bccada }
    label { display: block; text-align: left; margin-bottom: 7px; color: #ead9bc; font-size: 14px; font-weight: 600 }
    input, button { width: 100%; padding: 13px 15px; border-radius: 6px; font: inherit }
    input { background: #060c16; border: 1px solid #53627a; color: white; letter-spacing: .14em }
    input:focus, button:focus-visible { outline: 2px solid #7edfff; outline-offset: 2px }
    button {
      margin-top: 22px; cursor: pointer; color: #291a0d; font-weight: 750; border: 1px solid #ffe4a3;
      background: linear-gradient(#f8d793, #cb9047); box-shadow: inset 0 0 0 2px #7f501736, 0 4px 14px #0005;
    }
    button:hover { filter: brightness(1.1) }
    button:active { transform: translateY(1px) }
    .error { color: #ffb6a7; margin: -10px auto 18px }
  </style>
</head>
<body>
<main>
  <svg viewBox="0 0 112 112" aria-hidden="true" fill="none" stroke="#e9c27c">
    <circle cx="56" cy="56" r="46" fill="#091525" stroke-width="2"/>
    <circle cx="56" cy="56" r="40" stroke-dasharray="1 4" stroke-width="3"/>
    <circle cx="56" cy="56" r="34" fill="#133553" stroke="#6babc8"/>
    <path d="M56 3l6 10-6 7-6-7zM56 109l6-10-6-7-6 7zM3 56l10-6 7 6-7 6zM109 56l-10-6-7 6 7 6z" fill="#b88749"/>
    <path d="M56 23l10 23 19 10-19 10-10 23-10-23-19-10 19-10z" fill="#0b2137" stroke-width="2"/>
    <path d="M56 35l10 21-10 21-10-21z" fill="#3ecaff" stroke="#bafaff"/>
    <path d="M56 35v42L46 56z" fill="#ccffff" stroke="none"/>
  </svg>
  <h1><span>WoW MCP</span> Authorization</h1>
  <p>Enter the server passphrase to authorize this client.</p>
  ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
  <form method="POST" action="/authorize">
    ${hidden}
    <label for="passphrase">Passphrase</label>
    <input type="password" id="passphrase" name="passphrase" autocomplete="current-password" required autofocus>
    <button type="submit">Authorize</button>
  </form>
</main>
</body>
</html>`;
}

export async function handleAuthorize(env: Env, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAuthEnabled(env)) { res.writeHead(404).end(); return; }

  if (req.method !== 'GET' && req.method !== 'POST') {
    res.writeHead(405, { Allow: 'GET, POST' }).end();
    return;
  }

  const form = req.method === 'GET'
    ? new URL(req.url ?? '/', getBaseUrl(req)).searchParams
    : new URLSearchParams((await readBody(req)).toString('utf8'));
  const hidden: Record<string, string> = {};
  for (const key of ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope']) {
    const values = form.getAll(key);
    if (values.length > 1 || values[0]?.includes('\0')) {
      json(res, 400, { error: 'invalid_request' });
      return;
    }
    if (values[0]) hidden[key] = values[0];
  }

  const {
    client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod, state, scope,
  } = hidden;
  if (hidden.response_type !== 'code' || !clientId || !redirectUri || !isAllowedRedirectUri(redirectUri)
    || codeChallengeMethod !== 'S256' || !/^[\w-]{43}$/.test(codeChallenge)) {
    json(res, 400, { error: 'invalid_request' });
    return;
  }

  // Recheck the original URI string on POST too: hidden form fields are untrusted.
  const client = await store.getClient(clientId);
  if (!client || !matchesRedirectUri(client.redirectUris, redirectUri) || !client.responseTypes.includes('code')
    || !client.grantTypes.includes('authorization_code') || client.tokenEndpointAuthMethod !== 'none') {
    json(res, 400, { error: 'invalid_request' });
    return;
  }

  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(renderAuthorizePage(hidden));
    return;
  }

  const passphrase = form.get('passphrase') ?? '';
  if (!passphrase || !safeEqual(passphrase, env.MCP_AUTH_SECRET ?? '')) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(renderAuthorizePage(hidden, 'Incorrect passphrase. Please try again.'));
    return;
  }

  const code = crypto.randomBytes(32).toString('base64url');
  await store.setAuthCode(code, {
    clientId,
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    expiresAtMs: Date.now() + 10 * 60 * 1000,
    scope,
  });

  const redirect = new URL(redirectUri);
  redirect.searchParams.set('code', code);
  if (state) redirect.searchParams.set('state', state);

  res.writeHead(302, { Location: redirect.toString() });
  res.end();
}

// ── Token Endpoint ─────────────────────────────────────────────────────────────

const refreshLifetimeMs = 90 * 24 * 60 * 60 * 1000;

function digest(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export async function handleTokenRequest(env: Env, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAuthEnabled(env)) { json(res, 404, { error: 'not_found' }); return; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }

  let formParams: URLSearchParams;
  try {
    formParams = new URLSearchParams((await readBody(req)).toString('utf8'));
  } catch (err) {
    logger.warn({ err }, 'Failed reading /token body');
    json(res, 400, { error: 'invalid_request' });
    return;
  }

  const grantType = formParams.get('grant_type');
  const ttlSeconds = env.MCP_TOKEN_TTL_SECONDS ?? 3600;

  const clientId = formParams.get('client_id') ?? '';
  const issuePair = async (id: string, verifier: string, scope?: string) => {
    const token = crypto.randomBytes(32).toString('base64url');
    await store.setToken(token, { expiresAtMs: Date.now() + ttlSeconds * 1000 });
    json(res, 200, {
      access_token: token,
      refresh_token: `${id}.${verifier}`,
      token_type: 'Bearer',
      expires_in: ttlSeconds,
      ...(scope ? { scope } : {}),
    }, { 'Cache-Control': 'no-store' });
  };

  if (grantType === 'refresh_token') {
    const match = /^([\w-]{43})\.([\w-]{43})$/.exec(formParams.get('refresh_token') ?? '');
    if (!match || !clientId) {
      json(res, 400, { error: 'invalid_grant' });
      return;
    }
    const [, id, verifier] = match;
    const next = crypto.randomBytes(32).toString('base64url');
    const session = await store.rotateSession(
      digest(id), clientId, digest(verifier), digest(next), Date.now() + refreshLifetimeMs,
    );
    if (!session) {
      json(res, 400, { error: 'invalid_grant' });
      return;
    }
    await issuePair(id, next, session.scope);
    return;
  }

  // ── authorization_code ────────────────────────────────────────────────────
  if (grantType === 'authorization_code') {
    const code = formParams.get('code') ?? '';
    const codeVerifier = formParams.get('code_verifier') ?? '';
    const redirectUri = formParams.get('redirect_uri') ?? '';

    const rec = await store.consumeAuthCode(code);
    if (!rec) {
      json(res, 400, { error: 'invalid_grant', error_description: 'Unknown or expired authorization code' });
      return;
    }

    if (rec.expiresAtMs <= Date.now()) {
      json(res, 400, { error: 'invalid_grant', error_description: 'Authorization code expired' });
      return;
    }

    if (rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
      json(res, 400, { error: 'invalid_grant', error_description: 'Client ID or redirect URI mismatch' });
      return;
    }

    if (!codeVerifier || !verifyCodeChallenge(codeVerifier, rec.codeChallenge, rec.codeChallengeMethod)) {
      json(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      return;
    }

    const id = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    await store.createSession(digest(id), clientId, digest(verifier), Date.now() + refreshLifetimeMs, rec.scope);
    await issuePair(id, verifier, rec.scope);
    return;
  }

  // ── client_credentials (fallback for Warp / CLI) ──────────────────────────
  if (grantType === 'client_credentials') {
    const clientSecret = formParams.get('client_secret') ?? '';
    if (!clientSecret || !safeEqual(clientSecret, env.MCP_AUTH_SECRET ?? '')) {
      json(res, 401, { error: 'invalid_client' });
      return;
    }

    const token = crypto.randomBytes(32).toString('base64url');
    await store.setToken(token, { expiresAtMs: Date.now() + ttlSeconds * 1000 });

    json(res, 200, {
      access_token: token,
      token_type: 'Bearer',
      expires_in: ttlSeconds,
    }, { 'Cache-Control': 'no-store' });
    return;
  }

  json(res, 400, { error: 'unsupported_grant_type' });
}

// ── Bearer Token Validation ────────────────────────────────────────────────────

export async function validateBearerToken(env: Env, req: IncomingMessage): Promise<boolean> {
  if (!isAuthEnabled(env)) return true;

  const auth = req.headers['authorization'];
  if (typeof auth !== 'string') return false;

  const [scheme, token] = auth.split(' ', 2);
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) return false;

  // Allow the raw MCP_AUTH_SECRET as a static bearer token (never expires).
  // This is the simplest auth path for clients that don't support OAuth (e.g. Warp).
  if (safeEqual(token, env.MCP_AUTH_SECRET ?? '')) return true;

  // Otherwise check the issued-token store.
  const rec = await store.getToken(token);
  if (!rec) return false;
  if (rec.expiresAtMs <= Date.now()) {
    await store.deleteToken(token);
    return false;
  }

  return true;
}
