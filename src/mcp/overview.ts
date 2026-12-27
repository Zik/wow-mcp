import { z } from 'zod';
import type { BlizzardClient } from '../blizzard/client.js';
import { toCharacterSummaryDTO } from '../blizzard/dto/characterDto.js';
import { characterProfileSummarySchema } from '../blizzard/schemas/characterSchemas.js';
import { toolError } from './errors.js';
import { requestEndpoint } from './requests.js';
import { characterInputSchema } from './schemas.js';

export const overviewInputSchema = characterInputSchema;
type OverviewInput = z.input<z.ZodObject<typeof overviewInputSchema>>;
type Section<T> =
  | { status: 'ok'; data: T }
  | { status: 'error'; error: ReturnType<typeof toolError>['structuredContent']['error'] };

// Require a recognizable combat stat, preserving Blizzard's values and units.
const stat = z.number().finite();
const composite = z.object({
  base: stat, effective: stat, value: stat, rating: stat, rating_bonus: stat, rating_normalized: stat,
}).partial().passthrough();
const combatStats = z.object({
  health: stat, power: stat, versatility: stat, attack_power: stat, spell_power: stat,
  strength: composite, agility: composite, intellect: composite, stamina: composite,
  armor: composite, mastery: composite,
  melee_crit: composite, ranged_crit: composite, spell_crit: composite,
  melee_haste: composite, ranged_haste: composite, spell_haste: composite,
}).partial().passthrough();
const statKeys = combatStats.keyof().options;
const components = composite.keyof().options;
const statisticsSchema = combatStats
  .refine(data => statKeys.some(key => {
    const value = data[key];
    return typeof value === 'number' || components.some(part => typeof value?.[part] === 'number');
  }))
  .transform(({ _links, character, ...data }) => data);

// The achievements array can include incomplete entries. Only use Blizzard's totals.
const total = z.number().int().nonnegative().optional();
const achievementsSchema = z.object({
  total_quantity: total,
  total_points: total,
}).refine(a => a.total_quantity !== undefined || a.total_points !== undefined)
  .transform(a => ({
    totalQuantity: a.total_quantity ?? null,
    totalPoints: a.total_points ?? null,
  }));

export async function characterOverview(client: BlizzardClient, args: OverviewInput) {
  const raw = await requestEndpoint(client, 'wow_character_profileSummary', args);
  const profile = toCharacterSummaryDTO(characterProfileSummarySchema.parse(raw));
  const identity = z.object({
    character: z.object({ id: z.literal(profile.id) }).optional(),
  });

  async function section<T>(tool: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<Section<T>> {
    try {
      const response = await requestEndpoint(client, tool, args);
      identity.parse(response);
      return { status: 'ok', data: schema.parse(response) };
    } catch (error) {
      return { status: 'error', error: toolError(error).structuredContent.error };
    }
  }

  const [statistics, achievements] = await Promise.all([
    section('wow_character_statistics', statisticsSchema),
    section('wow_character_achievements', achievementsSchema),
  ]);
  return {
    profile, statistics, achievements,
    partial: statistics.status === 'error' || achievements.status === 'error',
  };
}
