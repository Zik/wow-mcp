import type { BlizzardClient } from '../blizzard/client.js';
import { gamedataEndpoints } from '../blizzard/endpoints/gamedata.js';
import { profileEndpoints } from '../blizzard/endpoints/profileEndpoints.js';
import { buildPath, localeSchema, regionSchema, resolveNamespace } from '../blizzard/endpoints/types.js';

const endpoints = new Map([...gamedataEndpoints, ...profileEndpoints].map(endpoint => [endpoint.toolName, endpoint]));

/** Use the same endpoint definitions and routing as the individual MCP tools. */
export function requestEndpoint<T = unknown>(
  client: BlizzardClient,
  toolName: string,
  args: Record<string, unknown>,
  searchParams?: Record<string, string>,
): Promise<T> {
  const endpoint = endpoints.get(toolName);
  if (!endpoint) throw new Error('Unknown endpoint definition');
  const region = regionSchema.parse(args.region);
  const locale = localeSchema.parse(args.locale);
  return client.request<T>(buildPath(endpoint.path, args), {
    region,
    namespace: resolveNamespace(endpoint.namespace, region),
    locale,
    ...(searchParams === undefined ? {} : { searchParams }),
  });
}
