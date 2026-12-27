import { z } from 'zod';
import { ToolInputError } from './errors.js';

const fieldName = z.string().refine(
  (key) => !['__proto__', 'constructor', 'prototype'].includes(key),
  'Reserved object keys are not allowed in search fields.',
);
const fieldValue = z.union([z.string(), z.number().finite(), z.boolean()]);
const legacyFields = z.record(fieldName, fieldValue.nullable());

// https://develop.battle.net/documentation/world-of-warcraft/guides/search
export const searchInputSchema = {
  searchQuery: z.string().optional().describe(
    'Legacy JSON object string, e.g. {"name.en_US":"Thunderfury","orderby":"id","_page":1}. Null values become empty strings. Filters and explicit options take precedence.',
  ),
  filters: z.record(fieldName, fieldValue).optional().describe(
    'Endpoint-specific fields, e.g. {"name.ru_RU":"Громовая Ярость"} or {"has_queue":false}. Use dotted keys, not nested objects. Overrides searchQuery. Do not include namespace or locale.',
  ),
  page: z.number().int().positive().optional().describe(
    'Result page, starting at 1. Overrides _page in filters and searchQuery.',
  ),
  pageSize: z.number().int().min(1).max(1000).optional().describe(
    'Results per page (1–1000, default 100). Overrides _pageSize in filters and searchQuery.',
  ),
  orderBy: z.string().trim().min(1).optional().describe(
    'Comma-separated sort fields with optional :asc or :desc, e.g. "id:desc". Overrides orderby in filters and searchQuery.',
  ),
} satisfies z.ZodRawShape;

const searchArgs = z.object(searchInputSchema);

function parseSearchQuery(query: string): z.infer<typeof legacyFields> {
  let value: unknown;
  try {
    value = JSON.parse(query);
  } catch {
    throw new ToolInputError('searchQuery must be a valid JSON string.');
  }
  const parsed = legacyFields.safeParse(value);
  if (!parsed.success) {
    throw new ToolInputError('searchQuery must encode an object with string, finite number, boolean or null values and no reserved object keys.');
  }
  return parsed.data;
}

/** Later sources override earlier ones: legacy JSON, filters, then explicit options. */
export function resolveSearchParams(args: Record<string, unknown>): Record<string, string> {
  const parsed = searchArgs.safeParse(args);
  if (!parsed.success) {
    switch (parsed.error.issues[0].path[0]) {
      case 'page': throw new ToolInputError('page must be a positive integer.');
      case 'pageSize': throw new ToolInputError('pageSize must be an integer from 1 to 1000.');
      case 'orderBy': throw new ToolInputError('orderBy must be a non-empty string.');
      case 'filters': throw new ToolInputError('filters must be an object with string, finite number or boolean values and no reserved object keys.');
      default: throw new ToolInputError('searchQuery must be a JSON string.');
    }
  }
  const { searchQuery, filters, page, pageSize, orderBy } = parsed.data;
  const fields = {
    ...(searchQuery === undefined ? {} : parseSearchQuery(searchQuery)),
    ...filters,
  };
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (/^(namespace|locale)$/i.test(key)) {
      throw new ToolInputError('Do not include namespace or locale in searchQuery or filters. Use the region and locale arguments.');
    }
    params[key] = String(value ?? '');
  }
  if (page !== undefined) params._page = String(page);
  if (pageSize !== undefined) params._pageSize = String(pageSize);
  if (orderBy !== undefined) params.orderby = orderBy;
  return params;
}
