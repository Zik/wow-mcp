import assert from 'node:assert/strict';
import { it } from 'node:test';
import { TtlCache } from '../src/util/cache.js';

it('disables storage when TTL or capacity is zero', () => {
  for (const cache of [new TtlCache(0, 1), new TtlCache(1000, 0)]) {
    cache.set('key', 'value');
    assert.equal(cache.size, 0);
    assert.equal(cache.get('key'), undefined);
  }
});

it('expires an entry exactly at its TTL', (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const cache = new TtlCache(100, 1);
  cache.set('key', 'value');
  now = 1099;
  assert.equal(cache.get('key'), 'value');
  now = 1100;
  assert.equal(cache.get('key'), undefined);
  assert.equal(cache.size, 0);
});
