import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server, AddressInfo } from 'node:http';
import type { Env } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { InMemoryStore } from '../src/store/memory.js';

const TEST_AUTH_SECRET = 'test-passphrase-42';

const testEnv: Env = {
  BNET_CLIENT_ID: 'fake-bnet-id',
  BNET_CLIENT_SECRET: 'fake-bnet-secret',
  LOG_LEVEL: 'fatal',
  HTTP_TIMEOUT_MS: 15_000,
  HTTP_RETRY_LIMIT: 2,
  CACHE_TTL_SECONDS: 300,
  CACHE_SIZE: 500,
  MCP_AUTH_SECRET: TEST_AUTH_SECRET,
  MCP_TOKEN_TTL_SECONDS: 3600,
};

const MCP_INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0' },
  },
  id: 1,
});

/** Generate a PKCE code_verifier and its S256 code_challenge. */
function generatePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

describe('OAuth 2.1 auth', () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    server = await createApp(testEnv);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // ── Metadata discovery ────────────────────────────────────────────────────

  it('serves /.well-known/oauth-protected-resource', async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { resource: string; authorization_servers: string[] };
    assert.ok(body.resource);
    assert.ok(Array.isArray(body.authorization_servers));
  });

  it('serves /.well-known/oauth-authorization-server with S256', async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.ok(body['authorization_endpoint']);
    assert.ok(body['token_endpoint']);
    assert.ok(body['registration_endpoint']);
    assert.ok((body['grant_types_supported'] as string[]).includes('refresh_token'));
    assert.ok((body['scopes_supported'] as string[]).includes('offline_access'));
    const methods = body['code_challenge_methods_supported'] as string[];
    assert.ok(methods.includes('S256'), 'Must include S256');
  });

  // ── Dynamic client registration ───────────────────────────────────────────

  function register(metadata: unknown) {
    return fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadata),
    });
  }

  it('registers a new client via POST /register', async () => {
    const res = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'test-client',
        redirect_uris: ['http://localhost:9999/callback'],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { client_id: string };
    assert.ok(body.client_id);
  });

  it('rejects missing, malformed or unsafe redirect URIs, including mixed lists', async () => {
    for (const redirect_uris of [
      undefined, [], 'https://client.example/cb', [null], ['https://client.example/cb', 42],
      ['/callback'], ['javascript:alert(1)'], ['https:/client.example/cb'], ['https://*.example/cb'],
      ['https://client.example/#'], ['https://user@client.example/cb'], ['https://client.example/cb\n'],
      ['http://client.example/cb'], ['http://localhost.example/cb'], ['http://127.0.0.1@client.example/cb'],
      ['http://127.1/cb'], ['https://client.example/%zz'],
    ]) {
      const res = await register({ redirect_uris });
      assert.equal(res.status, 400, JSON.stringify(redirect_uris));
      assert.deepEqual(await res.json(), { error: 'invalid_redirect_uri' });
    }
  });

  it('rejects malformed or unsupported public client metadata', async () => {
    const redirect_uris = ['https://client.example/cb'];
    for (const metadata of [
      null, [], { redirect_uris, client_name: 42 }, { redirect_uris, grant_types: 'authorization_code' },
      { redirect_uris, grant_types: ['refresh_token'] }, { redirect_uris, grant_types: ['authorization_code', 'implicit'] },
      { redirect_uris, response_types: [] }, { redirect_uris, response_types: ['code', 'token'] },
      { redirect_uris, token_endpoint_auth_method: 'client_secret_post' },
    ]) {
      const res = await register(metadata);
      assert.equal(res.status, 400, JSON.stringify(metadata));
      assert.deepEqual(await res.json(), { error: 'invalid_client_metadata' });
    }
  });

  it('checks the registered callback, response type and S256 on both GET and POST', async () => {
    const redirect_uri = 'https://client.example/callback?tenant=1';
    const redirect_uris = ['http://127.0.0.1:8123/cb', 'http://[::1]:8123/cb', redirect_uri];
    const registration = await register({ redirect_uris, grant_types: ['authorization_code', 'refresh_token'] });
    assert.equal(registration.status, 201);
    const { client_id } = await registration.json() as { client_id: string };
    const params = new URLSearchParams({
      client_id, redirect_uri, response_type: 'code', code_challenge_method: 'S256',
      code_challenge: generatePkce().codeChallenge,
    });
    for (const [key, value] of [
      ['client_id', 'unknown'], ['redirect_uri', 'https://other.example/callback'],
      ['redirect_uri', 'https://client.example:443/callback?tenant=1'],
      ['redirect_uri', 'https://client.example/callback?tenant=2'],
      ['redirect_uri', 'http://localhost:8124/cb'], ['redirect_uri', 'https://127.0.0.1:8124/cb'],
      ['redirect_uri', 'http://127.0.0.1:8124/cb/'], ['redirect_uri', 'http://127.0.0.1:8124/%63b'],
      ['redirect_uri', 'http://127.0.0.1:8124/a/../cb'], ['redirect_uri', 'http://127.0.0.1:8124/cb?tenant=1'],
      ['redirect_uri', 'invalid'],
      ['response_type', 'token'], ['code_challenge_method', 'plain'], ['code_challenge_method', ''],
      ['code_challenge', 'short'], ['code_challenge', '+'.repeat(43)], ['duplicate', 'https://other.example/cb'],
    ]) {
      const invalid = new URLSearchParams(params);
      if (key === 'duplicate') invalid.append('redirect_uri', value);
      else if (value) invalid.set(key, value);
      else invalid.delete(key);
      const get = await fetch(`${baseUrl}/authorize?${invalid}`, { redirect: 'manual' });
      invalid.set('passphrase', TEST_AUTH_SECRET);
      const post = await fetch(`${baseUrl}/authorize`, { method: 'POST', body: invalid, redirect: 'manual' });
      for (const res of [get, post]) {
        assert.equal(res.status, 400, `${key}=${value}`);
        assert.equal(res.headers.get('location'), null);
        assert.deepEqual(await res.json(), { error: 'invalid_request' });
      }
    }

    params.set('passphrase', TEST_AUTH_SECRET);
    const res = await fetch(`${baseUrl}/authorize`, { method: 'POST', body: params, redirect: 'manual' });
    assert.equal(res.status, 302);
    const callback = new URL(res.headers.get('location')!);
    assert.ok(callback.searchParams.get('code'));
    callback.searchParams.delete('code');
    assert.equal(callback.href, redirect_uri);
  });

  it('allows a native client to choose a loopback port and binds the code to that port', async () => {
    for (const host of ['127.0.0.1', '[::1]', 'localhost']) {
      const registered = `http://${host}:8123/cb?tenant=1`;
      const redirect_uri = `http://${host}:8124/cb?tenant=1`;
      const registration = await register({ redirect_uris: [registered] });
      assert.equal(registration.status, 201);
      const { client_id } = await registration.json() as { client_id: string };
      const { codeVerifier, codeChallenge } = generatePkce();
      const params = new URLSearchParams({
        client_id, redirect_uri, response_type: 'code', code_challenge_method: 'S256', code_challenge: codeChallenge,
      });
      const page = await fetch(`${baseUrl}/authorize?${params}`, { redirect: 'manual' });
      assert.equal(page.status, 200);
      params.set('passphrase', TEST_AUTH_SECRET);
      // Codes are single-use, including failed exchanges.
      for (const exchangeUri of [registered, redirect_uri]) {
        const res = await fetch(`${baseUrl}/authorize`, { method: 'POST', body: params, redirect: 'manual' });
        assert.equal(res.status, 302);
        const callback = new URL(res.headers.get('location')!);
        const code = callback.searchParams.get('code')!;
        assert.ok(code);
        callback.searchParams.delete('code');
        assert.equal(callback.href, redirect_uri);
        const token = await fetch(`${baseUrl}/token`, {
          method: 'POST',
          body: new URLSearchParams({
            client_id, redirect_uri: exchangeUri, code, code_verifier: codeVerifier, grant_type: 'authorization_code',
          }),
        });
        const body = await token.json() as { error?: string; access_token?: string };
        if (exchangeUri === registered) {
          assert.equal(token.status, 400);
          assert.equal(body.error, 'invalid_grant');
        } else {
          assert.equal(token.status, 200);
          assert.ok(body.access_token);
        }
      }
    }
  });

  it('refuses legacy client records that do not allow code + PKCE', async (t) => {
    const redirect_uri = 'https://client.example/cb';
    const legacy = {
      clientId: 'legacy', redirectUris: [redirect_uri], grantTypes: ['authorization_code'],
      responseTypes: ['code'], tokenEndpointAuthMethod: 'none',
    };
    const lookup = t.mock.method(InMemoryStore.prototype, 'getClient');
    const params = new URLSearchParams({
      client_id: legacy.clientId, redirect_uri, response_type: 'code', code_challenge_method: 'S256',
      code_challenge: generatePkce().codeChallenge, passphrase: TEST_AUTH_SECRET,
    });
    for (const fields of [
      { grantTypes: ['refresh_token'] }, { responseTypes: ['token'] }, { tokenEndpointAuthMethod: 'client_secret_basic' },
    ]) {
      lookup.mock.mockImplementationOnce(async () => ({ ...legacy, ...fields }));
      const res = await fetch(`${baseUrl}/authorize`, { method: 'POST', body: params, redirect: 'manual' });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get('location'), null);
    }
    assert.equal(lookup.mock.callCount(), 3);
  });

  it('rejects a short PKCE verifier even when its digest matches', async () => {
    const redirect_uri = 'https://client.example/cb';
    const registration = await register({ redirect_uris: [redirect_uri] });
    const { client_id } = await registration.json() as { client_id: string };
    const code_verifier = 'short';
    const authorization = await fetch(`${baseUrl}/authorize`, {
      method: 'POST', redirect: 'manual',
      body: new URLSearchParams({
        client_id, redirect_uri, response_type: 'code', code_challenge_method: 'S256',
        code_challenge: crypto.createHash('sha256').update(code_verifier).digest('base64url'),
        passphrase: TEST_AUTH_SECRET,
      }),
    });
    assert.equal(authorization.status, 302);
    const code = new URL(authorization.headers.get('location')!).searchParams.get('code')!;
    const res = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      body: new URLSearchParams({ client_id, redirect_uri, code, code_verifier, grant_type: 'authorization_code' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { error: string }).error, 'invalid_grant');
  });

  // ── /mcp without token ────────────────────────────────────────────────────

  it('rejects /mcp without a token (401)', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: MCP_INIT_BODY,
    });
    assert.equal(res.status, 401);
    const wwwAuth = res.headers.get('www-authenticate');
    assert.ok(wwwAuth?.includes('resource_metadata'), 'WWW-Authenticate should include resource_metadata');
  });

  // ── Client credentials (backward compat for Warp/CLI) ─────────────────────

  it('rejects /token client_credentials with wrong secret (401)', async () => {
    const res = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials&client_id=any&client_secret=wrong',
    });
    assert.equal(res.status, 401);
  });

  it('issues token via client_credentials with correct secret (200)', async () => {
    const res = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=client_credentials&client_id=any&client_secret=${TEST_AUTH_SECRET}`,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { access_token: string; token_type: string };
    assert.ok(body.access_token);
    assert.ok(!('refresh_token' in body));
    assert.equal(body.token_type, 'Bearer');
  });

  // ── Authorization code + PKCE (full ChatGPT flow) ────────────────────────

  it('completes full authorization_code + PKCE flow with rotation and replay protection', async (t) => {
    // 1. Register a client
    const regRes = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'pkce-test',
        redirect_uris: ['http://localhost:9999/callback'],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    const { client_id } = (await regRes.json()) as { client_id: string };

    // 2. Generate PKCE pair
    const { codeVerifier, codeChallenge } = generatePkce();

    // 3. GET /authorize — should render the form (200)
    const authorizeUrl = `${baseUrl}/authorize?response_type=code&client_id=${client_id}` +
      `&redirect_uri=${encodeURIComponent('http://localhost:9999/callback')}` +
      `&code_challenge=${codeChallenge}&code_challenge_method=S256&state=xyz`;

    const authPageRes = await fetch(authorizeUrl);
    assert.equal(authPageRes.status, 200);
    const html = await authPageRes.text();
    assert.ok(html.includes('passphrase'), 'Page should contain passphrase input');

    // 4. POST /authorize with correct passphrase — should redirect with code
    const postRes = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      redirect: 'manual', // Don't follow redirect
      body: new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: 'http://localhost:9999/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state: 'xyz',
        scope: 'offline_access',
        passphrase: TEST_AUTH_SECRET,
      }).toString(),
    });
    assert.equal(postRes.status, 302);
    const location = postRes.headers.get('location')!;
    assert.ok(location.startsWith('http://localhost:9999/callback'));

    const callbackUrl = new URL(location);
    const code = callbackUrl.searchParams.get('code')!;
    assert.ok(code, 'Redirect should contain code');
    assert.equal(callbackUrl.searchParams.get('state'), 'xyz');

    // 5. Exchange code for token
    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        redirect_uri: 'http://localhost:9999/callback',
        client_id,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokenBody = (await tokenRes.json()) as { access_token: string; token_type: string; refresh_token: string };
    assert.ok(tokenBody.access_token);
    assert.equal(tokenBody.token_type, 'Bearer');

    const initialize = (token: string) => fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Authorization': `Bearer ${token}`,
      },
      body: MCP_INIT_BODY,
    });
    const refresh = (token: string, client = client_id) => fetch(`${baseUrl}/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: client }),
    });

    assert.ok(tokenBody.refresh_token);
    assert.equal((await initialize(tokenBody.access_token)).status, 200);
    assert.equal((await initialize(tokenBody.refresh_token)).status, 401);
    const later = Date.now() + 3601_000;
    t.mock.method(Date, 'now', () => later);
    assert.equal((await initialize(tokenBody.access_token)).status, 401);
    assert.equal((await refresh(tokenBody.refresh_token, 'other')).status, 400);
    const res = await refresh(tokenBody.refresh_token);
    assert.equal(res.status, 200);
    const pair = await res.json() as { access_token: string; refresh_token: string; scope: string };
    assert.equal(pair.scope, 'offline_access');
    assert.ok(pair.refresh_token && pair.refresh_token !== tokenBody.refresh_token);
    const mcpRes = await initialize(pair.access_token);
    assert.equal(mcpRes.status, 200);
    const mcpText = await mcpRes.text();
    assert.ok(mcpText.includes('"mcp-wow-profile"'));

    const results = await Promise.all([refresh(pair.refresh_token), refresh(pair.refresh_token)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
    const winner = await results.find(r => r.ok)!.json() as { refresh_token: string };
    assert.equal((await refresh(winner.refresh_token)).status, 400);
  });

  // ── Static secret as bearer token (Warp / simple clients) ──────────────

  it('allows /mcp with MCP_AUTH_SECRET as a static bearer token (200)', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Authorization': `Bearer ${TEST_AUTH_SECRET}`,
      },
      body: MCP_INIT_BODY,
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('"mcp-wow-profile"'));
  });

  // ── Bogus token ───────────────────────────────────────────────────────────

  it('rejects /mcp with a bogus token (401)', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Authorization': 'Bearer totally-fake-token',
      },
      body: MCP_INIT_BODY,
    });
    assert.equal(res.status, 401);
  });
});
