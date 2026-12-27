import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it, type TestContext } from 'node:test';
import got, { Options, RequestError } from 'got';
import { z } from 'zod';
import { toolError, ToolInputError } from '../src/mcp/errors.js';

const secret = 'SECRET_SENTINEL';

function check(error: unknown) {
  const result = toolError(error);
  const details = result.structuredContent.error;
  assert.equal(result.isError, true);
  assert.equal(result.content[0].type, 'text');
  assert.ok(result.content[0].text.includes(details.message));
  assert.doesNotMatch(JSON.stringify(result), /SECRET_SENTINEL|https?:|authorization|stack/i);
  return details;
}

async function localFailure(t: TestContext) {
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/timeout') return;
    if (url.pathname === '/disconnect') return req.socket.destroy();
    const retry = url.searchParams.get('retry');
    if (retry !== null) res.setHeader('Retry-After', retry);
    res.setHeader('X-Secret', secret);
    res.writeHead(Number(url.pathname.slice(1)), secret);
    res.end(secret); // Invalid JSON, including on the 200 response.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return async (path: number | string, retry?: string) => {
    const url = new URL(`http://127.0.0.1:${address.port}/${path}?token=${secret}`);
    if (retry !== undefined) url.searchParams.set('retry', retry);
    return got(url, {
      headers: { authorization: `Bearer ${secret}` },
      retry: { limit: 0 },
      timeout: { response: path === 'timeout' ? 50 : 5000 },
      responseType: 'json',
    }).then(() => assert.fail('Expected a got error'), check);
  };
}

it('preserves HTTP status and retry guidance without exposing got request or response data', async (t) => {
  const fail = await localFailure(t);
  for (const [status, code, retryable] of [
    [400, 'UPSTREAM_HTTP_ERROR', false],
    [401, 'UPSTREAM_AUTH', false],
    [403, 'FORBIDDEN', false],
    [404, 'NOT_FOUND', false],
    [408, 'TIMEOUT', true],
    [429, 'RATE_LIMITED', true],
    [500, 'UPSTREAM_UNAVAILABLE', true],
    [503, 'UPSTREAM_UNAVAILABLE', true],
  ] as const) {
    const details = await fail(status);
    assert.equal(details.code, code);
    assert.equal(details.statusCode, status);
    assert.equal(details.retryable, retryable);
    assert.ok(!('retryAfterSeconds' in details));
  }
});

it('does not suggest retrying unsupported requests or certificate failures', async (t) => {
  const fail = await localFailure(t);
  for (const status of [501, 505]) {
    const details = await fail(status, '17');
    assert.equal(details.code, 'UPSTREAM_UNAVAILABLE');
    assert.equal(details.statusCode, status);
    assert.equal(details.retryable, false);
    assert.equal(details.retryAfterSeconds, undefined);
    assert.doesNotMatch(details.message, /try again|retry/i);
  }
  for (const code of ['ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) {
    const error = new RequestError(secret, { code }, new Options());
    const details = check(error);
    assert.equal(details.code, 'NETWORK_ERROR');
    assert.equal(details.retryable, false);
    assert.match(details.message, /TLS certificate/);
    assert.doesNotMatch(details.message, /try again|retry/i);
    assert.ok(!JSON.stringify(toolError(error)).includes(code));
  }
});

it('uses only valid Retry-After seconds or HTTP dates on retryable errors', async (t) => {
  const fail = await localFailure(t);
  const limited = await fail(429, '17');
  assert.equal(limited.retryAfterSeconds, 17);
  assert.match(limited.message, /17 s/);
  assert.equal((await fail(429, '0')).retryAfterSeconds, 0);
  assert.equal((await fail(404, '17')).retryAfterSeconds, undefined);
  for (const value of ['-1', '1.5', '1e3', '9007199254740992', secret]) {
    assert.equal((await fail(429, value)).retryAfterSeconds, undefined);
  }
  const now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);
  assert.equal((await fail(503, new Date(now + 60000).toUTCString())).retryAfterSeconds, 60);
});

it('distinguishes timeouts, dropped connections and malformed Blizzard data', async (t) => {
  const fail = await localFailure(t);
  const timeout = await fail('timeout');
  assert.equal(timeout.code, 'TIMEOUT');
  assert.equal(timeout.retryable, true);
  const network = await fail('disconnect');
  assert.equal(network.code, 'NETWORK_ERROR');
  assert.equal(network.retryable, true);
  assert.equal((await fail(200)).code, 'INVALID_RESPONSE');
  const parsed = z.number({ invalid_type_error: secret }).safeParse(secret);
  assert.ok(!parsed.success);
  assert.equal(check(parsed.error).code, 'INVALID_RESPONSE');
});

it('exposes only deliberate input guidance and hides unknown errors', () => {
  const message = 'Provide a JSON object for searchQuery.';
  assert.deepEqual(check(new ToolInputError(message)), { code: 'INVALID_INPUT', message, retryable: false });
  for (const error of [new Error(secret), secret, { name: 'ToolInputError', publicMessage: secret }, null]) {
    const details = check(error);
    assert.equal(details.code, 'INTERNAL_ERROR');
    assert.equal(details.retryable, false);
  }
});
