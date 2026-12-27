import assert from 'node:assert/strict';
import { it } from 'node:test';
import { HTTPError } from 'got';
import { ZodError } from 'zod';
import type { BlizzardClient } from '../src/blizzard/client.js';
import { characterOverview } from '../src/mcp/overview.js';

const args = {
  region: 'eu', locale: 'ru_RU', realmSlug: 'Gordunni', characterName: 'Искра',
} as const;
const path = 'profile/wow/character/gordunni/' + encodeURIComponent('искра');
const profile = {
  id: 33, name: 'Искра', level: 80,
  gender: { type: 'FEMALE', name: 'Женщина' },
  faction: { type: 'ALLIANCE', name: 'Альянс' },
  realm: { id: 1, name: 'Гордунни', slug: 'gordunni' },
  race: { id: 1, name: 'Человек' },
  character_class: { id: 8, name: 'Маг' },
  active_spec: { id: 63, name: 'Огонь' },
  guild: { id: 22, name: 'Пример' },
  average_item_level: 500, equipped_item_level: 495,
};
const statistics = {
  health: 700, power: 0, intellect: { base: 50, effective: 100 },
  spell_crit: { value: 15.5, rating_bonus: 9.5, rating_normalized: 100 },
  main_hand_dps: 29.5, ranged_haste: {},
};
const achievements = { total_quantity: 25, total_points: 200 };

function fakeClient(main: unknown, stats?: unknown, totals?: unknown) {
  const responses = new Map([[path, main], [path + '/statistics', stats], [path + '/achievements', totals]]);
  const calls: { url: string; options: Parameters<BlizzardClient['request']>[1]; pending: number }[] = [];
  let pending = 0;
  const client = {
    async request(url: string, options: Parameters<BlizzardClient['request']>[1]) {
      calls.push({ url, options, pending });
      pending++;
      await Promise.resolve();
      pending--;
      const result = responses.get(url);
      if (result instanceof Error) throw result;
      return result;
    },
  } as BlizzardClient;
  return { client, calls };
}

function httpError(statusCode: number): HTTPError {
  return Object.assign(Object.create(HTTPError.prototype), {
    response: { statusCode, headers: {} }, message: 'PRIVATE_SENTINEL',
  });
}

it('fetches the EU profile first, then both sections concurrently, preserving raw combat stats and only totals', async () => {
  const character = { id: profile.id, name: profile.name };
  const { client, calls } = fakeClient(
    profile, { character, _links: { self: { href: 'unused' } }, ...statistics },
    { character, ...achievements, achievements: [{ id: 1, achievement: { id: 1, name: 'First' } }] },
  );
  const result = await characterOverview(client, args);
  const options = { region: 'eu', locale: 'ru_RU', namespace: 'profile-eu' };
  assert.deepEqual(calls, [
    { url: path, options, pending: 0 },
    { url: path + '/statistics', options, pending: 0 },
    { url: path + '/achievements', options, pending: 1 },
  ]);
  assert.equal(result.partial, false);
  assert.deepEqual(result.profile, {
    id: 33, name: 'Искра', realm: 'Гордунни', realmSlug: 'gordunni',
    class: 'Маг', activeSpec: 'Огонь', guild: 'Пример', level: 80,
    faction: 'Альянс', race: 'Человек', averageItemLevel: 500, equippedItemLevel: 495,
    achievementPoints: null, activeTitle: null, lastLogin: null,
  });
  assert.deepEqual(result.statistics, { status: 'ok', data: statistics });
  assert.deepEqual(result.achievements, { status: 'ok', data: { totalQuantity: 25, totalPoints: 200 } });
});

it('does not request optional sections after a denied, missing or malformed profile', async () => {
  for (const main of [httpError(403), httpError(404), { id: 33 }]) {
    const { client, calls } = fakeClient(main);
    await assert.rejects(characterOverview(client, args), error =>
      main instanceof Error ? error === main : error instanceof ZodError);
    assert.equal(calls.length, 1);
  }
});

it('keeps confirmed zeroes separate from unknown totals and denied combat statistics', async () => {
  const { client } = fakeClient({ ...profile, achievement_points: 0 }, httpError(403), { total_points: 0 });
  const result = await characterOverview(client, args);
  assert.equal(result.partial, true);
  assert.equal(result.profile.achievementPoints, 0);
  assert.equal(result.statistics.status, 'error');
  assert.equal(result.statistics.error.code, 'FORBIDDEN');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/);
  assert.deepEqual(result.achievements, { status: 'ok', data: { totalPoints: 0, totalQuantity: null } });
});

it('keeps valid stats when achievements are unavailable, without deriving totals from the profile', async () => {
  const { client } = fakeClient({ ...profile, achievement_points: 100 }, { power: 0 }, httpError(404));
  const result = await characterOverview(client, args);
  assert.equal(result.partial, true);
  assert.deepEqual(result.statistics, { status: 'ok', data: { power: 0 } });
  assert.equal(result.achievements.status, 'error');
  assert.equal(result.achievements.error.code, 'NOT_FOUND');
});

it('requires a recognizable statistic but keeps additional fields, empty objects and zeroes', async () => {
  for (const stats of [{ mastery: { bogus: 42 } }, { mastery: { rating: '42' } }]) {
    const { client } = fakeClient(profile, stats, achievements);
    const result = await characterOverview(client, args);
    assert.equal(result.partial, true);
    assert.equal(result.statistics.status, 'error');
    assert.equal(result.statistics.error.code, 'INVALID_RESPONSE');
    assert.equal(result.achievements.status, 'ok');
  }
  for (const part of ['base', 'effective', 'value', 'rating', 'rating_bonus', 'rating_normalized']) {
    const stats = { mastery: { [part]: 0, extra: 'retained' }, agility: {}, other: { count: 1 } };
    const { client } = fakeClient(profile, stats, achievements);
    const result = await characterOverview(client, args);
    assert.deepEqual(result.statistics, { status: 'ok', data: stats });
  }
});

it('rejects empty, malformed and cross-character sections without losing the profile', async () => {
  for (const [stats, totals] of [
    [{ character: { id: 33 }, mastery: {} }, { achievements: [] }],
    [{ health: 'unknown' }, { total_quantity: -1 }],
    [{ ...statistics, character: {} }, { ...achievements, character: { name: profile.name } }],
    [{ ...statistics, character: { id: 44 } }, { ...achievements, character: { id: 44 } }],
  ]) {
    const { client } = fakeClient(profile, stats, totals);
    const result = await characterOverview(client, args);
    assert.equal(result.partial, true);
    assert.equal(result.profile.id, profile.id);
    for (const section of [result.statistics, result.achievements]) {
      assert.equal(section.status, 'error');
      assert.equal(section.error.code, 'INVALID_RESPONSE');
    }
  }
});
