import { z } from 'zod';
import type { BlizzardClient } from '../blizzard/client.js';
import { localeSchema, regionSchema } from '../blizzard/endpoints/types.js';
import { toolError } from './errors.js';
import { requestEndpoint } from './requests.js';
import { resolveSearchParams } from './search.js';

export const lookupInputSchema = {
  type: z.enum(['item', 'mount', 'creature']),
  name: z.string().trim().min(1).describe('Name to search for in the requested locale.'),
  region: regionSchema,
  locale: localeSchema,
  page: z.number().int().positive().default(1).describe('Search page starting at 1.'),
  limit: z.number().int().min(1).max(5).default(3).describe('Page size and maximum detail requests (1–5).'),
};

const lookupArgs = z.object(lookupInputSchema);
const count = z.number().int().nonnegative();
const searchPage = z.object({
  page: count.optional(),
  pageSize: count.optional(),
  maxPageSize: count.optional(),
  pageCount: count.optional(),
  resultCountCapped: z.boolean().optional(),
  results: z.array(z.unknown()),
});
const searchHit = z.object({
  data: z.object({ id: z.number().int().positive().safe(), name: z.unknown() }),
});

type LookupError = ReturnType<typeof toolError>['structuredContent']['error'];
type Candidate = { id: number; name?: string } | { id: null; error: LookupError };
type Match = { id: number | null; name?: string } & (
  | { details: unknown }
  | { error: LookupError }
);

export async function lookupEntities(client: BlizzardClient, args: z.input<typeof lookupArgs>) {
  const { type, name, region, locale, page, limit } = lookupArgs.parse(args);
  const params = resolveSearchParams({
    filters: { [`name.${locale}`]: name }, page, pageSize: limit, orderBy: 'id',
  });
  const response = await requestEndpoint(client, `wow_${type}_search`, { region, locale }, params);
  const { results, ...search } = searchPage.parse(response);

  const seen = new Set<number>();
  const candidates: Candidate[] = [];
  for (const result of results.slice(0, limit)) {
    const hit = searchHit.safeParse(result);
    if (!hit.success) {
      candidates.push({ id: null, error: toolError(hit.error).structuredContent.error });
      continue;
    }
    const { id, name: label } = hit.data.data;
    if (seen.has(id)) continue;
    seen.add(id);

    const localized = typeof label === 'object' && label !== null
      ? (label as Record<string, unknown>)[locale] : label;
    candidates.push({ id, ...(typeof localized === 'string' ? { name: localized } : {}) });
  }

  const matches = await Promise.all(candidates.map(async (match): Promise<Match> => {
    if (match.id === null) return match;
    const { id } = match;
    try {
      const payload = await requestEndpoint(client, `wow_${type}_get`, {
        region, locale, [`${type}Id`]: id,
      });
      const details = z.object({ id: z.literal(id) }).passthrough().parse(payload);
      return { ...match, details };
    } catch (error) {
      return { ...match, error: toolError(error).structuredContent.error };
    }
  }));

  const partial = results.length > limit || matches.some(match => 'error' in match);
  return { type, name, region, locale, search, matches, partial };
}
