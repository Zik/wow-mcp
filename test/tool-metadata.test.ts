import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BlizzardClient } from '../src/blizzard/client.js';
import { registerTools } from '../src/mcp/tools.js';

describe('MCP tool metadata and results', () => {
  const server = new McpServer({ name: 'test-server', version: '1' });
  const client = new Client({ name: 'test-client', version: '1' });
  let response: unknown;
  let failure: unknown;
  let responder: ((path: string) => unknown) | undefined;
  const requests: { path: string; options: Parameters<BlizzardClient['request']>[1] }[] = [];

  before(async () => {
    registerTools(server, {
      request: async (path: string, options: Parameters<BlizzardClient['request']>[1]) => {
        requests.push({ path, options });
        if (failure) throw failure;
        return responder ? responder(path) : response;
      },
    } as BlizzardClient);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  after(async () => {
    await client.close();
    await server.close();
  });

  it('advertises all 196 endpoints and four computed tools as read-only external lookups', async () => {
    const { tools } = await client.listTools();
    assert.equal(new Set(tools.map(tool => tool.name)).size, 200);
    assert.ok(tools.some(tool => tool.name === 'wow_character_achievementsTimeline'));
    for (const name of ['wow_character_overview', 'wow_character_compareEquipment', 'wow_entity_lookup']) {
      assert.ok(tools.some(tool => tool.name === name), name);
    }
    for (const tool of tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      }, tool.name);
    }
  });

  it('keeps the original pretty JSON and exposes the same enriched data for all JSON types', async () => {
    const timestamp = 1609459200000;
    const enriched = { timestamp, timestamp_iso: '2021-01-01T00:00:00.000Z' };
    for (const [raw, expected] of [
      [{ events: [{ timestamp }] }, { events: [enriched] }],
      [[{ timestamp }], [enriched]],
      ['text', 'text'], [0, 0], [false, false], [null, null],
    ]) {
      response = raw;
      const result = await client.callTool({ name: 'wow_achievement_index', arguments: {} });
      assert.ok(!result.isError);
      assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(expected, null, 2) }]);
      assert.deepEqual(result.structuredContent, { data: expected });
    }
  });

  it('returns the computed timeline in both formats', async () => {
    response = {
      achievements: [
        { id: 1, achievement: { id: 1, name: 'First' }, completed_timestamp: 1609459200000 },
        { id: 2, achievement: { id: 2, name: 'Unfinished' } },
      ],
    };
    const result = await client.callTool({
      name: 'wow_character_achievementsTimeline',
      arguments: { realmSlug: 'area-52', characterName: 'Test' },
    });
    const entry = {
      achievementId: 1,
      achievementName: 'First',
      completedAt: '2021-01-01T00:00:00.000Z',
      completedTimestamp: 1609459200000,
      completedTimestamp_iso: '2021-01-01T00:00:00.000Z',
    };
    const data = {
      characterName: 'Test', totalCompleted: 1, earliest: entry, latest: entry, entries: [entry],
    };
    assert.ok(!result.isError);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(data, null, 2) }]);
    assert.deepEqual(result.structuredContent, { data });
  });

  it('advertises typed search parameters only on search endpoints', async () => {
    const { tools } = await client.listTools();
    const search = tools.find(tool => tool.name === 'wow_mount_search')!.inputSchema.properties!;
    for (const key of ['searchQuery', 'filters', 'page', 'pageSize', 'orderBy']) {
      assert.ok(key in search, key);
    }
    assert.ok(!('filters' in tools.find(tool => tool.name === 'wow_mount_get')!.inputSchema.properties!));
  });

  it('passes legacy and typed search options through MCP with explicit pagination taking precedence', async () => {
    response = { results: [] };
    const result = await client.callTool({
      name: 'wow_mount_search',
      arguments: {
        region: 'eu', locale: 'ru_RU',
        searchQuery: '{"name.ru_RU":"old","_page":2,"orderby":"name.ru_RU","optional":null}',
        filters: { 'name.ru_RU': 'new', _page: 3, usable: false },
        page: 4, pageSize: 20, orderBy: 'id',
      },
    });
    assert.ok(!result.isError);
    assert.deepEqual(requests.at(-1), {
      path: 'data/wow/search/mount',
      options: {
        region: 'eu', namespace: 'static-eu', locale: 'ru_RU',
        searchParams: { 'name.ru_RU': 'new', _page: '4', orderby: 'id', optional: '', usable: 'false', _pageSize: '20' },
      },
    });
    assert.deepEqual(result.structuredContent, { data: { results: [] } });
  });

  it('returns controlled search errors without calling Blizzard', async () => {
    const before = requests.length;
    for (const searchQuery of ['not-json', '["PRIVATE_SENTINEL"]', '{"namespace":"PRIVATE_SENTINEL"}']) {
      const result = await client.callTool({ name: 'wow_mount_search', arguments: { searchQuery } });
      assert.equal(result.isError, true);
      const details = (result.structuredContent as { error: { code: string; retryable: boolean } }).error;
      assert.equal(details.code, 'INVALID_INPUT');
      assert.equal(details.retryable, false);
      assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
    }
    assert.equal(requests.length, before);
  });

  it('formats unexpected failures and invalid timeline responses without leaking their contents', async () => {
    failure = new Error('PRIVATE_SENTINEL https://example.invalid/?token=PRIVATE_SENTINEL');
    try {
      const result = await client.callTool({ name: 'wow_mount_get', arguments: { mountId: 6 } });
      assert.equal(result.isError, true);
      assert.equal((result.structuredContent as { error: { code: string } }).error.code, 'INTERNAL_ERROR');
      assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
    } finally {
      failure = undefined;
    }
    response = { achievements: 'PRIVATE_SENTINEL' };
    const result = await client.callTool({
      name: 'wow_character_achievementsTimeline',
      arguments: { realmSlug: 'area-52', characterName: 'Test' },
    });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent as { error: { code: string } }).error.code, 'INVALID_RESPONSE');
    assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
  });

  it('executes all three composed tools through MCP with bounded requests and per-character routing', async () => {
    const profile = {
      id: 1, name: 'First', level: 80,
      gender: { type: 'FEMALE', name: 'Female' },
      faction: { type: 'ALLIANCE', name: 'Alliance' },
      race: { id: 1, name: 'Human' }, character_class: { id: 8, name: 'Mage' },
      realm: { id: 1, name: 'Example', slug: 'example' },
    };
    responder = path => {
      if (path === 'profile/wow/character/example/first') return profile;
      if (path.endsWith('/statistics')) return { character: { id: 1 }, health: 100, power: 0 };
      if (path.endsWith('/achievements')) return { character: { id: 1 }, total_quantity: 1, total_points: 10 };
      if (path.endsWith('/equipment')) {
        const second = path.includes('/second/');
        return { equipped_items: [{
          slot: { type: 'HEAD', name: 'Head' }, item: { id: second ? 20 : 10 },
          level: { value: second ? 110 : 100 },
        }] };
      }
      if (path === 'data/wow/search/item') return { results: [{ data: { id: 10, name: { en_US: 'Example' } } }] };
      if (path === 'data/wow/item/10') return { id: 10, name: 'Example' };
      throw new Error('Unexpected fixture request');
    };
    try {
      let before = requests.length;
      const overview = await client.callTool({
        name: 'wow_character_overview', arguments: { realmSlug: 'example', characterName: 'First', region: 'eu' },
      });
      assert.ok(!overview.isError);
      assert.equal(requests.length - before, 3);
      assert.equal((overview.structuredContent?.data as { partial: boolean }).partial, false);

      before = requests.length;
      const comparison = await client.callTool({
        name: 'wow_character_compareEquipment', arguments: {
          region: 'eu', left: { realmSlug: 'example', characterName: 'First' },
          right: { realmSlug: 'other', characterName: 'Second', region: 'us' },
        },
      });
      assert.ok(!comparison.isError);
      assert.equal(requests.length - before, 2);
      assert.deepEqual(requests.slice(before).map(request => request.options.namespace), ['profile-eu', 'profile-us']);
      const compared = comparison.structuredContent?.data as { status: string; slots: { itemLevelDelta: number }[] };
      assert.equal(compared.status, 'complete');
      assert.equal(compared.slots[0].itemLevelDelta, 10);

      before = requests.length;
      const lookup = await client.callTool({ name: 'wow_entity_lookup', arguments: { type: 'item', name: 'Example' } });
      assert.ok(!lookup.isError);
      assert.equal(requests.length - before, 2);
      const found = lookup.structuredContent?.data as { matches: { id: number; details: { id: number } }[] };
      assert.equal(found.matches[0].id, 10);
      assert.equal(found.matches[0].details.id, 10);
    } finally {
      responder = undefined;
    }
  });

  it('marks a fully failed comparison or lookup as a MCP error while preserving safe partial data', async () => {
    responder = path => {
      if (path === 'data/wow/search/item') return { results: [{ data: { id: 10, name: 'Example' } }] };
      throw new Error('PRIVATE_SENTINEL');
    };
    try {
      const comparison = await client.callTool({
        name: 'wow_character_compareEquipment', arguments: {
          left: { realmSlug: 'example', characterName: 'First' },
          right: { realmSlug: 'example', characterName: 'Second' },
        },
      });
      const lookup = await client.callTool({ name: 'wow_entity_lookup', arguments: { type: 'item', name: 'Example' } });
      for (const [result, code, causeCount] of [
        [comparison, 'COMPARISON_UNAVAILABLE', 2], [lookup, 'LOOKUP_UNAVAILABLE', 1],
      ] as const) {
        assert.equal(result.isError, true);
        const error = result.structuredContent?.error as { code: string; causes: unknown[] };
        assert.equal(error.code, code);
        assert.equal(error.causes.length, causeCount);
        assert.ok(result.structuredContent?.data);
        assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
      }
    } finally {
      responder = undefined;
    }
  });

  it('keeps an empty composed lookup successful and does not request details', async () => {
    responder = () => ({ results: [] });
    try {
      const before = requests.length;
      const result = await client.callTool({ name: 'wow_entity_lookup', arguments: { type: 'mount', name: 'Example' } });
      assert.ok(!result.isError);
      assert.equal(requests.length - before, 1);
      assert.deepEqual((result.structuredContent?.data as { matches: unknown[] }).matches, []);
    } finally {
      responder = undefined;
    }
  });
});
