import { once } from 'node:events';
import http, { type Server } from 'node:http';
import https from 'node:https';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { closeAuthStore } from '../src/auth.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

it('shares Blizzard cache and token across MCP requests only within one app', async (t) => {
  const calls: string[] = [];
  const blizzard = http.createServer((req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    const auth = req.headers.authorization ?? '';
    res.setHeader('content-type', 'application/json');
    if (path === '/token') {
      const id = Buffer.from(auth.slice('Basic '.length), 'base64').toString().split(':')[0];
      calls.push(`token ${id}`);
      res.end(JSON.stringify({ access_token: id, expires_in: 3600 }));
    } else {
      calls.push(`${auth} ${path}`);
      res.end(JSON.stringify({ auth, path }));
    }
  });
  const base = await listen(blizzard);
  t.after(() => blizzard[Symbol.asyncDispose]());

  // Route both got clients to loopback, preserving their request headers and credentials.
  t.mock.method(https, 'request', (url: URL, options: http.RequestOptions) =>
    http.request(base + url.pathname + url.search, {
      method: options.method, headers: options.headers, auth: options.auth,
    }));

  for (const id of ['first', 'second']) {
    const app = await createApp({
      BNET_CLIENT_ID: id, BNET_CLIENT_SECRET: 'fake',
      LOG_LEVEL: 'fatal', HTTP_TIMEOUT_MS: 5000, HTTP_RETRY_LIMIT: 0,
      CACHE_TTL_SECONDS: 300, CACHE_SIZE: 10, MCP_TOKEN_TTL_SECONDS: 3600,
    });
    const client = new Client({ name: 'test', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', await listen(app))));
      for (const mountId of [1, 1, 2]) {
        const result = await client.callTool({ name: 'wow_mount_get', arguments: { mountId } });
        const content = result.content as { text: string }[];
        assert.ok(!result.isError, content[0].text);
        assert.deepEqual(JSON.parse(content[0].text), {
          auth: `Bearer ${id}`, path: `/data/wow/mount/${mountId}`,
        });
      }
    } finally {
      await client.close();
      await app[Symbol.asyncDispose]();
      await closeAuthStore();
    }
  }
  assert.deepEqual(calls, [
    'token first', 'Bearer first /data/wow/mount/1', 'Bearer first /data/wow/mount/2',
    'token second', 'Bearer second /data/wow/mount/1', 'Bearer second /data/wow/mount/2',
  ]);
});
