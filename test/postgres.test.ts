import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { PostgresStore } from '../src/store/postgres.js';

const databaseUrl = process.env.TEST_DATABASE_URL?.trim();
const skip = !databaseUrl && process.env.CI !== 'true' && 'Set TEST_DATABASE_URL to run PostgreSQL tests';

test('PostgreSQL OAuth store', { skip }, async (t) => {
  assert.ok(databaseUrl, 'CI requires TEST_DATABASE_URL for PostgreSQL integration tests');
  const url = URL.parse(databaseUrl);
  assert.ok(
    url && ['postgres:', 'postgresql:'].includes(url.protocol)
      && ['127.0.0.1', 'localhost'].includes(url.hostname)
      && url.pathname === '/wow_mcp_test' && !url.search,
    'Use a local PostgreSQL URL for wow_mcp_test without query parameters',
  );

  // Every pool, including those opened after a restart, sees only this schema.
  const schema = 'oauth_test_' + randomUUID().replaceAll('-', '');
  url.searchParams.set('options', `-c search_path=${schema}`);
  const connectionString = url.href;
  const db = new pg.Client({ connectionString });
  await db.connect();
  let created = false;
  t.after(async () => {
    try {
      if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await db.end();
    }
  });
  await db.query(`CREATE SCHEMA ${schema}`);
  created = true;

  async function openStore(ctx: TestContext) {
    const store = new PostgresStore(connectionString);
    ctx.after(() => store.close());
    await store.init(1);
    return store;
  }

  const expires = Date.now() + 60_000;
  const scope = 'profile offline_access';

  await t.test('binds refresh sessions to a client and preserves scope and extended expiry across reconnects', async (ctx) => {
    const writer = new PostgresStore(connectionString);
    try {
      await writer.init(1);
      await writer.createSession('saved', 'client', 'first', expires, scope);
      assert.equal(await writer.rotateSession('saved', 'other', 'first', 'wrong', expires), undefined);
      assert.deepEqual(await writer.rotateSession('saved', 'client', 'first', 'second', expires + 60_000), { scope });
    } finally {
      await writer.close();
    }

    const reader = await openStore(ctx);
    const { rows } = await db.query('SELECT expires_at_ms FROM oauth_refresh_sessions WHERE id_hash = $1', ['saved']);
    assert.equal(Number(rows[0].expires_at_ms), expires + 60_000);
    assert.deepEqual(await reader.rotateSession('saved', 'client', 'second', 'third', expires + 120_000), { scope });
  });

  await t.test('allows one concurrent rotation and revokes the whole session on replay', async (ctx) => {
    const a = await openStore(ctx);
    const b = await openStore(ctx);
    await a.createSession('race', 'client', 'initial', expires, scope);
    const results = await Promise.all([
      a.rotateSession('race', 'client', 'initial', 'left', expires),
      b.rotateSession('race', 'client', 'initial', 'right', expires),
    ]);
    assert.deepEqual(results.filter((result) => result !== undefined), [{ scope }]);
    const { rowCount } = await db.query(
      'SELECT 1 FROM oauth_refresh_sessions WHERE id_hash = $1 AND expires_at_ms > $2', ['race', Date.now()],
    );
    assert.equal(rowCount, 0);
    const winner = results[0] ? 'left' : 'right';
    assert.equal(await a.rotateSession('race', 'client', winner, 'next', expires), undefined);
  });

  await t.test('consumes an authorization code exactly once across independent pools', async (ctx) => {
    const a = await openStore(ctx);
    const b = await openStore(ctx);
    const record = {
      clientId: 'client', redirectUri: 'https://example.com/callback',
      codeChallenge: 'challenge', codeChallengeMethod: 'S256', expiresAtMs: expires, scope,
    };
    await a.setAuthCode('once', record);
    const results = await Promise.all([a.consumeAuthCode('once'), b.consumeAuthCode('once')]);
    assert.deepEqual(results.filter((result) => result !== undefined), [record]);
    assert.equal(await b.consumeAuthCode('once'), undefined);
  });

  await t.test('rejects expired sessions and cleans them up without deleting active ones', async (ctx) => {
    const store = await openStore(ctx);
    await store.createSession('expired', 'client', 'old', Date.now() - 1);
    await store.createSession('active', 'client', 'current', expires);
    assert.equal(await store.rotateSession('expired', 'client', 'old', 'next', expires), undefined);
    await store.cleanup();
    const { rowCount } = await db.query('SELECT 1 FROM oauth_refresh_sessions WHERE id_hash = $1', ['expired']);
    assert.equal(rowCount, 0);
    assert.deepEqual(await store.rotateSession('active', 'client', 'current', 'next', expires), { scope: undefined });
  });
});
