import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { ToolInputError } from '../src/mcp/errors.js';
import { resolveSearchParams, searchInputSchema } from '../src/mcp/search.js';

const schema = z.object(searchInputSchema);

describe('Blizzard search parameters', () => {
  it('leaves pagination and sorting to Blizzard when omitted', () => {
    assert.deepEqual(resolveSearchParams({ region: 'eu', locale: 'ru_RU' }), {});
  });

  it('accepts legacy JSON and preserves raw field names and range syntax', () => {
    const searchQuery = '{"name.en_US":"Thunderfury","id":"[1,]","orderby":"id","_page":2,"_pageSize":"40"}';
    assert.deepEqual(resolveSearchParams(schema.parse({ searchQuery })), {
      'name.en_US': 'Thunderfury', id: '[1,]', orderby: 'id', _page: '2', _pageSize: '40',
    });
  });

  it('preserves the legacy field= encoding for null without accepting null in typed filters', () => {
    const params = resolveSearchParams({ searchQuery: '{"field":null,"count":0,"has_queue":false}' });
    assert.equal(new URLSearchParams(params).toString(), 'field=&count=0&has_queue=false');
    assert.throws(() => resolveSearchParams({ filters: { field: null } }), ToolInputError);
    assert.throws(() => resolveSearchParams({ searchQuery: '{"locale":null}' }), ToolInputError);
  });

  it('keeps dotted keys, Unicode and falsy values in structured filters', () => {
    const filters = { 'name.ru_RU': 'Громовая Ярость', 'item_class.id': 0, has_queue: false, note: '' };
    assert.deepEqual(resolveSearchParams(schema.parse({ filters })), {
      'name.ru_RU': 'Громовая Ярость', 'item_class.id': '0', has_queue: 'false', note: '',
    });
  });

  it('prefers explicit pagination and sorting over filters, and filters over legacy JSON', () => {
    const args = {
      searchQuery: '{"id":"[5,]","has_queue":true,"_page":4,"_pageSize":10,"orderby":"id"}',
      filters: { has_queue: false, _page: 3, _pageSize: 20, orderby: 'id:asc' },
      page: 1, pageSize: 1000, orderBy: 'level:desc,id:asc',
    };
    assert.deepEqual(resolveSearchParams(schema.parse(args)), {
      id: '[5,]', has_queue: 'false', _page: '1', _pageSize: '1000', orderby: 'level:desc,id:asc',
    });
  });

  it('rejects malformed or non-object legacy queries and non-scalar values without echoing input', () => {
    for (const searchQuery of [
      'private-value', '"private-value"', 'null', 'true', '1', '[]',
      '{"private-value":[1]}', '{"private-value":{}}', '{"private-value":1e999}',
    ]) {
      assert.throws(() => resolveSearchParams({ searchQuery }), (error) => {
        assert.ok(error instanceof ToolInputError);
        assert.match(error.message, /searchQuery/);
        assert.doesNotMatch(error.message, /private-value/);
        return true;
      });
    }
  });

  it('rejects invalid typed arguments before a request can be sent', () => {
    for (const args of [
      { searchQuery: {} }, { filters: [] }, { filters: null }, { filters: 'id=1' },
      { filters: { id: [1] } }, { filters: { id: null } }, { filters: { id: {} } },
      { filters: { id: Infinity } }, { filters: { id: NaN } },
      { page: 0 }, { page: -1 }, { page: '2' }, { page: 1.5 },
      { pageSize: 0 }, { pageSize: 1001 }, { pageSize: 2.5 },
      { orderBy: '  ' }, { orderBy: true },
    ]) {
      assert.equal(schema.safeParse(args).success, false);
      assert.throws(() => resolveSearchParams(args), ToolInputError);
    }
  });

  it('protects namespace and locale in both filter formats', () => {
    for (const key of ['namespace', 'locale']) {
      const filters = { [key]: 'private-value' };
      for (const args of [{ filters }, { searchQuery: JSON.stringify(filters) }]) {
        assert.throws(() => resolveSearchParams(args), (error) => {
          assert.ok(error instanceof ToolInputError);
          assert.match(error.message, /namespace or locale/);
          assert.doesNotMatch(error.message, /private-value/);
          return true;
        });
      }
    }
  });

  it('rejects prototype keys before merging search fields', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      for (const value of ['private-value', { namespace: 'private-value' }]) {
        const filters = { [key]: value };
        for (const args of [{ filters }, { searchQuery: JSON.stringify(filters) }]) {
          assert.throws(() => resolveSearchParams(args), (error) => {
            assert.ok(error instanceof ToolInputError);
            assert.doesNotMatch(error.message, /private-value/);
            return true;
          });
        }
      }
    }
    assert.equal(Object.hasOwn(Object.prototype, 'namespace'), false);
  });
});
