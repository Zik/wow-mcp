import { z } from 'zod';
import type { BlizzardClient } from '../blizzard/client.js';
import { characterParams, localeSchema, regionSchema } from '../blizzard/endpoints/types.js';
import { regionEnum, type Region } from '../config/regions.js';
import { toolError } from './errors.js';
import { requestEndpoint } from './requests.js';

const character = z.object({
  ...characterParams,
  region: regionEnum.optional().describe('Overrides the shared region for this character.'),
});

export const equipmentCompareInputSchema = {
  region: regionSchema,
  locale: localeSchema,
  left: character,
  right: character,
};
const comparisonArgs = z.object(equipmentCompareInputSchema);

// Keep the equipped instance's level, not its requirements or a static item's base level.
const id = z.number().int().positive();
const reference = z.object({ id, name: z.string().optional() });
const typeName = z.object({ type: z.string().trim().min(1), name: z.string().optional() });
const equipment = z.object({
  character: reference.optional(),
  equipped_items: z.array(z.object({
    slot: typeName,
    item: reference,
    name: z.string().optional(),
    level: z.object({ value: z.number().int().nonnegative() }).optional(),
    quality: typeName.optional(),
    inventory_type: typeName.optional(),
    enchantments: z.array(z.object({
      enchantment_id: id,
      display_string: z.string().optional(),
      source_item: reference.optional(),
      enchantment_slot: z.object({ id: z.number().int().nonnegative(), type: z.string().optional() }).optional(),
    })).optional(),
    sockets: z.array(z.object({
      socket_type: typeName.optional(),
      item: reference.optional(),
      display_string: z.string().optional(),
    }).refine(socket => socket.socket_type || socket.item)).optional(),
  })),
});

type Equipped = z.infer<typeof equipment>['equipped_items'][number];
function summarizeItem({ item, name, level, slot, inventory_type, ...details }: Equipped) {
  const itemName = name ?? item.name;
  return {
    itemId: item.id,
    ...(itemName !== undefined && { name: itemName }),
    ...(slot.name && { slotName: slot.name }),
    ...(level && { itemLevel: level.value }),
    ...(inventory_type && { inventoryType: inventory_type }),
    ...details,
  };
}

type Item = ReturnType<typeof summarizeItem>;
type Character = z.infer<typeof character> & { region: Region };
type Side = {
  summary: Character & (
    | { status: 'ok'; characterId?: number }
    | { status: 'failed'; error: ReturnType<typeof toolError>['structuredContent']['error'] }
  );
  bySlot: Map<string, Item[]>;
};

async function loadEquipment(client: BlizzardClient, who: Character, locale: string): Promise<Side> {
  try {
    const raw = await requestEndpoint(client, 'wow_character_equipment', { ...who, locale });
    const data = equipment.parse(raw);
    const bySlot = new Map<string, Item[]>();
    for (const equipped of data.equipped_items) {
      const slot = equipped.slot.type;
      const items = bySlot.get(slot) ?? [];
      items.push(summarizeItem(equipped));
      bySlot.set(slot, items);
    }
    return {
      summary: { ...who, status: 'ok', ...(data.character && { characterId: data.character.id }) },
      bySlot,
    };
  } catch (error) {
    return {
      summary: { ...who, status: 'failed', error: toolError(error).structuredContent.error },
      bySlot: new Map(),
    };
  }
}

function slotFor(side: Side, slot: string) {
  if (side.summary.status === 'failed') return { status: 'unavailable' } as const;
  const items = side.bySlot.get(slot);
  if (!items) return { status: 'not_reported' } as const;
  if (items.length > 1) return { status: 'duplicate', items } as const;
  return { status: 'reported', item: items[0] } as const;
}

export async function compareEquipment(client: BlizzardClient, args: z.input<typeof comparisonArgs>) {
  const { region, locale, left, right } = comparisonArgs.parse(args);
  const [a, b] = await Promise.all([
    loadEquipment(client, { ...left, region: left.region ?? region }, locale),
    loadEquipment(client, { ...right, region: right.region ?? region }, locale),
  ]);
  const slotTypes = new Set([...a.bySlot.keys(), ...b.bySlot.keys()]);
  const slots = Array.from(slotTypes, slotType => {
    const left = slotFor(a, slotType);
    const right = slotFor(b, slotType);
    const leftLevel = left.item?.itemLevel;
    const rightLevel = right.item?.itemLevel;
    return {
      slotType, left, right,
      ...(leftLevel !== undefined && rightLevel !== undefined && { itemLevelDelta: rightLevel - leftLevel }),
    };
  });
  const duplicate = slots.some(row => row.left.status === 'duplicate' || row.right.status === 'duplicate');
  const status = a.summary.status === 'failed' && b.summary.status === 'failed' ? 'failed'
    : a.summary.status === 'failed' || b.summary.status === 'failed' || duplicate ? 'partial'
    : 'complete';
  return { status, left: a.summary, right: b.summary, slots };
}
