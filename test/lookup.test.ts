import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import type { BlizzardClient } from '../src/blizzard/client.js';
import { lookupEntities, lookupInputSchema } from '../src/mcp/lookup.js';

function fakeClient(...responses: unknown[]) {
  const calls: Parameters<BlizzardClient['request']>[] = [];
  const client = {
    async request(...args: Parameters<BlizzardClient['request']>) {
      calls.push(args);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  } as BlizzardClient;
  return { client, calls };
}

const input = { type: 'item', name: 'Stone' } as const;

describe('wow_entity_lookup', () => {
  for (const type of ['item', 'creature', 'mount'] as const) {
    it(`keeps distinct ${type} IDs with the same name and uses the selected region and locale`, async () => {
      const search = { page: 2, pageSize: 2, maxPageSize: 2, pageCount: 6, resultCountCapped: false };
      const results = [11, 12].map(id => ({
        key: { href: 'https://invalid.example/' }, data: { id, name: { ru_RU: 'Камень', en_US: 'Stone' } },
      }));
      const { client, calls } = fakeClient({ ...search, results, unknown: 'ignored' }, { id: 11 }, { id: 12 });
      const result = await lookupEntities(client, {
        type, name: ' Камень ', region: 'eu', locale: 'ru_RU', page: 2, limit: 2,
      });
      const opts = { region: 'eu', namespace: 'static-eu', locale: 'ru_RU' };
      assert.deepEqual(calls, [
        [`data/wow/search/${type}`, { ...opts, searchParams: {
          'name.ru_RU': 'Камень', _page: '2', _pageSize: '2', orderby: 'id',
        } }],
        [`data/wow/${type}/11`, opts],
        [`data/wow/${type}/12`, opts],
      ]);
      assert.deepEqual(result, {
        type, name: 'Камень', region: 'eu', locale: 'ru_RU', search, partial: false,
        matches: [11, 12].map(id => ({ id, name: 'Камень', details: { id } })),
      });
    });
  }

  it('accepts empty pages without inferring paging fields', async () => {
    const { client, calls } = fakeClient({ results: [] });
    const result = await lookupEntities(client, input);
    assert.deepEqual(result, { ...input, region: 'us', locale: 'en_US', search: {}, matches: [], partial: false });
    assert.deepEqual(calls, [['data/wow/search/item', {
      region: 'us', namespace: 'static-us', locale: 'en_US',
      searchParams: { 'name.en_US': 'Stone', _page: '1', _pageSize: '3', orderby: 'id' },
    }]]);
  });

  it('never obtains an ID from a link or coerces malformed identifiers', async () => {
    for (const id of [undefined, '10', -1, 0, 3.2, Number.MAX_SAFE_INTEGER + 1]) {
      const { client, calls } = fakeClient({ results: [
        { key: { href: 'https://invalid.example/item/20' }, data: { id } }, { data: { id: 7 } },
      ] }, { id: 7 });
      const result = await lookupEntities(client, input);
      assert.equal(result.partial, true);
      assert.equal(result.matches[0].id, null);
      assert.ok('error' in result.matches[0] && result.matches[0].error.code === 'INVALID_RESPONSE');
      assert.deepEqual(result.matches[1], { id: 7, details: { id: 7 } });
      assert.deepEqual(calls.map(([path]) => path), ['data/wow/search/item', 'data/wow/item/7']);
    }
  });

  it('deduplicates IDs and safely reports a failed detail alongside a success', async () => {
    const results = [1, 1, 2].map(id => ({ data: { id, name: 'Stone' } }));
    const { client, calls } = fakeClient({ results }, new Error('private-value'), { id: 2 });
    const result = await lookupEntities(client, input);
    assert.equal(result.partial, true);
    assert.equal(result.matches.length, 2);
    assert.ok('error' in result.matches[0] && result.matches[0].error.code === 'INTERNAL_ERROR');
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
    assert.deepEqual(result.matches[1], { id: 2, name: 'Stone', details: { id: 2 } });
    assert.equal(calls.length, 3);
  });

  it('rejects malformed or mismatched details and preserves the other entity unchanged', async () => {
    const results = [1, 2].map(id => ({ data: { id } }));
    const details = { id: 2, level: 20, media: { id: 42 } };
    for (const payload of [null, [], { message: 'private-value' }, { id: '1' }, { id: 2 }]) {
      const { client } = fakeClient({ results }, payload, details);
      const result = await lookupEntities(client, input);
      assert.equal(result.partial, true);
      const [failed, success] = result.matches;
      assert.equal(failed.id, 1);
      assert.ok('error' in failed && failed.error.code === 'INVALID_RESPONSE');
      assert.ok(!('details' in failed));
      assert.doesNotMatch(JSON.stringify(failed), /private-value/);
      assert.deepEqual(success, { id: 2, details });
    }
  });

  it('starts all unique detail requests concurrently and keeps search order', async () => {
    const results = [1, 1, null, 2, 3].map(id => ({ data: { id } }));
    const resolveDetails: ((value: { id: number }) => void)[] = [];
    const pending = [1, 2, 3].map(() => new Promise<{ id: number }>(resolve => resolveDetails.push(resolve)));
    const { client, calls } = fakeClient({ results }, ...pending);
    const lookup = lookupEntities(client, { ...input, limit: 5 });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(([path]) => path), [
      'data/wow/search/item', 'data/wow/item/1', 'data/wow/item/2', 'data/wow/item/3',
    ]);
    resolveDetails[2]({ id: 3 });
    resolveDetails[1]({ id: 2 });
    resolveDetails[0]({ id: 1 });
    const { matches } = await lookup;
    assert.deepEqual(matches.map(match => match.id), [1, null, 2, 3]);
    assert.deepEqual(matches.filter(match => 'details' in match).map(match => match.details),
      [{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it('enforces the request budget even when Blizzard returns an oversized page', async () => {
    const results = [1, 2, 3, 4, 5, 6].map(id => ({ data: { id } }));
    const { client, calls } = fakeClient({ results }, ...results.map(hit => hit.data));
    const result = await lookupEntities(client, { ...input, limit: 5 });
    assert.equal(calls.length, 6);
    assert.equal(result.matches.length, 5);
    assert.equal(result.partial, true);
  });

  it('rejects invalid parameters and propagates failed or malformed searches', async () => {
    const schema = z.object(lookupInputSchema);
    for (const patch of [{ limit: 0 }, { limit: 6 }, { limit: 2.5 }, { page: 0 }, { name: ' ' }, { type: 'npc' }]) {
      assert.equal(schema.safeParse({ ...input, ...patch }).success, false);
    }
    const error = new Error('search failed');
    await assert.rejects(lookupEntities(fakeClient(error).client, input), error);
    await assert.rejects(lookupEntities(fakeClient({}).client, input), z.ZodError);
  });
});
