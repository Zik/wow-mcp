import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BlizzardClient } from '../blizzard/client.js';
import { gamedataEndpoints } from '../blizzard/endpoints/gamedata.js';
import { profileEndpoints } from '../blizzard/endpoints/profileEndpoints.js';
import {
  type EndpointDef,
  buildPath,
  resolveNamespace,
  regionSchema,
  localeSchema,
} from '../blizzard/endpoints/types.js';
import type { Region } from '../config/regions.js';
import { characterAchievementsSummarySchema } from '../blizzard/schemas/achievementSchemas.js';
import { toAchievementsTimeline } from '../blizzard/dto/timeline.js';
import { characterInputSchema } from './schemas.js';
import { logger } from '../util/logger.js';
import { enrichTimestamps } from '../util/timestamps.js';
import { toolError } from './errors.js';
import { resolveSearchParams, searchInputSchema } from './search.js';
import { characterOverview, overviewInputSchema } from './overview.js';
import { compareEquipment, equipmentCompareInputSchema } from './equipmentCompare.js';
import { lookupEntities, lookupInputSchema } from './lookup.js';

// ── Helpers ────────────────────────────────────────────

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function successContent(value: unknown) {
  const data = enrichTimestamps(value);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: { data },
  };
}

function errorContent(error: unknown, tool: string) {
  const result = toolError(error);
  logger.error({ tool, ...result.structuredContent.error }, 'Tool call failed');
  return result;
}

function compositeErrorContent(
  value: unknown,
  tool: string,
  code: string,
  message: string,
  causes: ReturnType<typeof toolError>['structuredContent']['error'][],
) {
  const data = enrichTimestamps(value);
  const error = { code, message, retryable: causes.length > 0 && causes.every(cause => cause.retryable), causes };
  logger.error({ tool, ...error }, 'Composite tool could not retrieve data');
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ error, data }, null, 2) }],
    structuredContent: { error, data },
  };
}

// ── Generic endpoint registration ──────────────────────

function registerEndpoint(
  server: McpServer,
  ep: EndpointDef,
  client: BlizzardClient,
): void {
  // Every tool gets region + locale + its own params
  const inputSchema: Record<string, z.ZodType> = {
    region: regionSchema,
    locale: localeSchema,
    ...ep.inputSchema,
  };

  // Keep the legacy query alongside typed filters and pagination.
  if (ep.isSearch) {
    Object.assign(inputSchema, searchInputSchema);
  }

  server.registerTool(
    ep.toolName,
    {
      title: ep.title,
      description: ep.description,
      annotations: readOnlyAnnotations,
      inputSchema,
    },
    async (args: Record<string, unknown>) => {
      try {
        const region = (args['region'] ?? 'us') as Region;
        const locale = (args['locale'] ?? 'en_US') as string;
        const path = buildPath(ep.path, args);
        const namespace = resolveNamespace(ep.namespace, region);

        const searchParams = ep.isSearch ? resolveSearchParams(args) : {};

        const data = await client.request<unknown>(path, {
          region,
          namespace,
          locale,
          searchParams,
        });
        return successContent(data);
      } catch (err: unknown) {
        return errorContent(err, ep.toolName);
      }
    },
  );

}

function registerComposedTools(server: McpServer, client: BlizzardClient): void {
  server.registerTool(
    'wow_character_overview',
    {
      title: 'Character Overview',
      description: 'Use this for one character profile, combat statistics and achievement totals together. Optional unavailable sections are reported explicitly. Uses public character data, not a Battle.net account login.',
      inputSchema: overviewInputSchema,
      annotations: readOnlyAnnotations,
    },
    async args => {
      try {
        return successContent(await characterOverview(client, args));
      } catch (error) {
        return errorContent(error, 'wow_character_overview');
      }
    },
  );

  server.registerTool(
    'wow_character_compareEquipment',
    {
      title: 'Compare Character Equipment',
      description: 'Compare reported equipped items for two characters by slot, including different realms or regions. Item-level delta is right minus left and is not a DPS or build-strength estimate. Unavailable, unreported and duplicate slots are explicit.',
      inputSchema: equipmentCompareInputSchema,
      annotations: readOnlyAnnotations,
    },
    async args => {
      try {
        const data = await compareEquipment(client, args);
        if (data.left.status === 'failed' && data.right.status === 'failed') {
          return compositeErrorContent(data, 'wow_character_compareEquipment', 'COMPARISON_UNAVAILABLE',
            'Could not retrieve equipment for either character.', [data.left.error, data.right.error]);
        }
        return successContent(data);
      } catch (error) {
        return errorContent(error, 'wow_character_compareEquipment');
      }
    },
  );

  server.registerTool(
    'wow_entity_lookup',
    {
      title: 'Find Item, Mount or Creature',
      description: 'Use this when you know a name but not its ID. Searches the requested locale and fetches details for at most five returned IDs. Multiple matches are preserved without guessing which one you intended. Empty pages are valid; failed detail requests are explicit.',
      inputSchema: lookupInputSchema,
      annotations: readOnlyAnnotations,
    },
    async args => {
      try {
        const data = await lookupEntities(client, args);
        const causes = data.matches.flatMap(match => 'error' in match ? [match.error] : []);
        if (data.matches.length > 0 && causes.length === data.matches.length) {
          return compositeErrorContent(data, 'wow_entity_lookup', 'LOOKUP_UNAVAILABLE',
            'Search returned matches, but details could not be retrieved for any of them.', causes);
        }
        return successContent(data);
      } catch (error) {
        return errorContent(error, 'wow_entity_lookup');
      }
    },
  );
}

// ── Custom tools (DTO / transformation layer) ──────────

function registerCustomTools(
  server: McpServer,
  client: BlizzardClient,
): void {
  // Timeline: sorts + filters achievements into chronological order
  server.registerTool(
    'wow_character_achievementsTimeline',
    {
      title: 'Character Achievements Timeline',
      description:
        'Builds a chronologically sorted timeline of completed achievements for a character. Includes earliest/latest completion dates and total count. This is a computed view — not a raw Blizzard endpoint.',
      inputSchema: characterInputSchema,
      annotations: readOnlyAnnotations,
    },
    async ({ realmSlug, characterName, region, locale }) => {
      try {
        const r = (region ?? 'us') as Region;
        const l = (locale ?? 'en_US') as string;
        const path = buildPath(
          'profile/wow/character/{realmSlug}/{characterName}/achievements',
          { realmSlug, characterName },
        );
        const namespace = resolveNamespace('profile', r);
        const raw = await client.request<unknown>(path, {
          region: r,
          namespace,
          locale: l,
        });
        const parsed = characterAchievementsSummarySchema.parse(raw);
        const timeline = toAchievementsTimeline(
          parsed,
          characterName as string,
        );
        return successContent(timeline);
      } catch (err: unknown) {
        return errorContent(err, 'wow_character_achievementsTimeline');
      }
    },
  );
}

// ── Public entry point ─────────────────────────────────

export function registerTools(server: McpServer, client: BlizzardClient): void {
  const allEndpoints: EndpointDef[] = [
    ...gamedataEndpoints,
    ...profileEndpoints,
  ];

  logger.info('Registering %d API endpoint tools', allEndpoints.length);

  for (const ep of allEndpoints) {
    registerEndpoint(server, ep, client);
  }

  // Custom computed tools
  registerCustomTools(server, client);
  registerComposedTools(server, client);

  logger.info(
    'Total tools registered: %d',
    allEndpoints.length + 4, // Timeline and three composed tools.
  );
}
