import assert from 'node:assert/strict';
import { it } from 'node:test';
import { HTTPError } from 'got';
import { z } from 'zod';
import type { BlizzardClient } from '../src/blizzard/client.js';
import { compareEquipment, equipmentCompareInputSchema } from '../src/mcp/equipmentCompare.js';

const left = { realmSlug: 'silvermoon', characterName: 'Alpha' };
const right = { realmSlug: 'area-52', characterName: 'Beta' };
const args = { left, right };

function fakeClient(...responses: unknown[]) {
  const requests: Parameters<BlizzardClient['request']>[] = [];
  const client = {
    async request(...request: Parameters<BlizzardClient['request']>) {
      requests.push(request);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  } as BlizzardClient;
  return { client, requests };
}

function httpError(statusCode: number) {
  return Object.assign(Object.create(HTTPError.prototype), {
    response: { statusCode, headers: {}, body: 'SECRET_SENTINEL' },
    message: 'SECRET_SENTINEL',
  });
}

function piece(type: string, id: number, level: number) {
  return { slot: { type }, item: { id }, level: { value: level } };
}

it('matches localized equipment by slot type across regions, spending only two requests', async () => {
  const enchantments = [{
    enchantment_id: 123, enchantment_slot: { id: 0, type: 'PERMANENT' },
    source_item: { id: 234, name: 'Чары' }, display_string: 'Сила +10',
  }];
  const sockets = [
    { socket_type: { type: 'PRISMATIC' }, item: { id: 345, name: 'Самоцвет' } },
    { socket_type: { type: 'PRISMATIC' } },
  ];
  const quality = { type: 'EPIC', name: 'Эпическое' };
  const { client, requests } = fakeClient(
    { character: { id: 101 }, equipped_items: [
      { ...piece('FINGER_1', 42, 610), slot: { type: 'FINGER_1', name: 'Палец' },
        name: 'Кольцо', quality, enchantments, sockets },
      { ...piece('FINGER_2', 43, 605), slot: { type: 'FINGER_2', name: 'Палец' } },
    ] },
    { character: { id: 102 }, equipped_items: [
      { ...piece('FINGER_2', 44, 607), slot: { type: 'FINGER_2', name: 'Finger' } },
      { ...piece('FINGER_1', 45, 600), slot: { type: 'FINGER_1', name: 'Finger' } },
    ] },
  );
  const result = await compareEquipment(client, {
    left, right: { ...right, region: 'us' }, region: 'eu', locale: 'ru_RU',
  });
  assert.deepEqual(requests, [
    ['profile/wow/character/silvermoon/alpha/equipment', { region: 'eu', namespace: 'profile-eu', locale: 'ru_RU' }],
    ['profile/wow/character/area-52/beta/equipment', { region: 'us', namespace: 'profile-us', locale: 'ru_RU' }],
  ]);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.left, { ...left, region: 'eu', status: 'ok', characterId: 101 });
  assert.deepEqual(result.right, { ...right, region: 'us', status: 'ok', characterId: 102 });
  assert.deepEqual(result.slots.map(row => [row.slotType, row.itemLevelDelta]), [
    ['FINGER_1', -10], ['FINGER_2', 2],
  ]);
  assert.deepEqual(result.slots[0].left.item, {
    itemId: 42, slotName: 'Палец', name: 'Кольцо', itemLevel: 610, quality, enchantments, sockets,
  });
  assert.equal(result.slots[0].right.item?.itemId, 45);
});

it('does not infer an empty off hand, a level from requirements, or a zero for missing data', async () => {
  const { client, requests } = fakeClient(
    { equipped_items: [
      { ...piece('MAIN_HAND', 11, 610), inventory_type: { type: 'TWOHWEAPON' } },
      { slot: { type: 'HEAD' }, item: { id: 12 }, requirements: { level: { value: 80 } } },
    ] },
    { equipped_items: [piece('MAIN_HAND', 21, 610), piece('OFF_HAND', 22, 608), piece('HEAD', 23, 620)] },
  );
  const result = await compareEquipment(client, args);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(([, options]) => options.region === 'us' && options.locale === 'en_US'));
  const [main, head, off] = result.slots;
  assert.equal(main.itemLevelDelta, 0);
  assert.equal(main.left.item?.inventoryType?.type, 'TWOHWEAPON');
  assert.deepEqual(head.left.item, { itemId: 12 });
  assert.deepEqual(off.left, { status: 'not_reported' });
  assert.equal(off.right.item?.itemId, 22);
  for (const row of [head, off]) assert.ok(!('itemLevelDelta' in row));
  assert.ok(!('averageItemLevel' in result));
});

it('preserves explicit level zero, new slot types and both sources of item names', async () => {
  const { client } = fakeClient(
    { equipped_items: [
      { ...piece('FUTURE_SLOT', 1, 0), item: { id: 1, name: 'Новинка' } },
      { ...piece('HEAD', 2, 620), item: { id: 2, name: 'Шлем' }, name: 'Шлем героя' },
    ] },
    { equipped_items: [piece('HEAD', 3, 621), piece('FUTURE_SLOT', 4, 5)] },
  );
  const result = await compareEquipment(client, args);
  assert.equal(result.status, 'complete');
  assert.equal(result.left.status, 'ok');
  const [future, head] = result.slots;
  assert.equal(future.slotType, 'FUTURE_SLOT');
  assert.deepEqual(future.left.item, { itemId: 1, itemLevel: 0, name: 'Новинка' });
  assert.equal(future.itemLevelDelta, 5);
  assert.equal(head.left.item?.name, 'Шлем героя');
  assert.equal(head.itemLevelDelta, 1);
});

it('preserves duplicate slots without arbitrarily selecting one of the items', async () => {
  const { client } = fakeClient(
    { equipped_items: [piece('HEAD', 1, 620)] },
    { equipped_items: [piece('HEAD', 2, 600), piece('HEAD', 3, 610)] },
  );
  const result = await compareEquipment(client, args);
  assert.equal(result.status, 'partial');
  assert.equal(result.slots[0].right.status, 'duplicate');
  assert.deepEqual(result.slots[0].right.items.map(item => item.itemId), [2, 3]);
  assert.ok(!('itemLevelDelta' in result.slots[0]));
});

it('keeps the available side and a sanitized failure without inventing the other slots', async () => {
  for (const [failure, code] of [
    [httpError(404), 'NOT_FOUND'], [httpError(403), 'FORBIDDEN'],
    [{}, 'INVALID_RESPONSE'], [{ equipped_items: 'SECRET_SENTINEL' }, 'INVALID_RESPONSE'],
    [{ equipped_items: [{ slot: { name: 'Head' }, item: { id: 1 } }] }, 'INVALID_RESPONSE'],
    [{ equipped_items: [piece('HEAD', 1, -1)] }, 'INVALID_RESPONSE'],
    [{ equipped_items: [{ ...piece('HEAD', 1, 620), level: { value: '620' } }] }, 'INVALID_RESPONSE'],
  ] as const) {
    const { client, requests } = fakeClient(failure, { equipped_items: [piece('HEAD', 2, 601)] });
    const result = await compareEquipment(client, args);
    assert.equal(requests.length, 2);
    assert.equal(result.status, 'partial');
    assert.equal(result.left.status, 'failed');
    assert.equal(result.left.error.code, code);
    assert.equal(result.slots[0].left.status, 'unavailable');
    assert.equal(result.slots[0].right.item?.itemId, 2);
    assert.ok(!('itemLevelDelta' in result.slots[0]));
    assert.doesNotMatch(JSON.stringify(result), /SECRET_SENTINEL/);
  }
});

it('distinguishes two failures from explicitly reported empty arrays', async () => {
  const { client } = fakeClient(httpError(403), httpError(404));
  const result = await compareEquipment(client, args);
  assert.equal(result.status, 'failed');
  assert.equal(result.left.status, 'failed');
  assert.equal(result.right.status, 'failed');
  assert.equal(result.left.error.code, 'FORBIDDEN');
  assert.equal(result.right.error.code, 'NOT_FOUND');
  assert.deepEqual(result.slots, []);
  const empty = fakeClient({ equipped_items: [] }, { equipped_items: [] });
  assert.equal((await compareEquipment(empty.client, args)).status, 'complete');
});

it('rejects invalid character identifiers and region overrides', () => {
  const schema = z.object(equipmentCompareInputSchema);
  assert.ok(!schema.safeParse({ ...args, left: { ...left, region: 'other' } }).success);
  assert.ok(!schema.safeParse({ ...args, right: { ...right, characterName: '' } }).success);
  assert.ok(!schema.safeParse({ left }).success);
});
