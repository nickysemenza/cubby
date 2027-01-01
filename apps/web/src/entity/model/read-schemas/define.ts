import { entityActionStates } from "@cubby/schemas/action-availability";
import { shortcodeSchema } from "@cubby/schemas/identifiers";
import {
  listChildCountSchema,
  listGroupDiffSchema,
  listGroupFoldSchema,
  listNestingSchema,
} from "@cubby/schemas/pagination";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { ShortcodeType as ShortcodeEntity } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import {
  listReadPlan,
  type SelectedListItem,
} from "~/entity/model/list-contracts";
import { compileListReadSchema } from "~/entity/model/list-read-fields";
import {
  detailPresentationSchema,
  entityListMetaSchema,
  listInlineEditSchema,
  presentationRequestSchema,
  type DetailPresentation,
} from "~/entity/model/read-presentation";

type Definition = {
  entity: ShortcodeEntity;
  envelopes: {
    list: ParseableSchema<{ id: string; fields: object }>;
    detail: ParseableSchema;
  };
  filterFields: z.ZodRawShape | null;
  searchable: boolean;
  tree: boolean;
};

type ListItemOutput<D extends Definition> = D["tree"] extends true
  ? z.output<D["envelopes"]["list"]> & {
      childCount: z.output<typeof listChildCountSchema>;
    }
  : z.output<D["envelopes"]["list"]>;

type DetailWithActionsOutput<D extends Definition> = z.output<
  D["envelopes"]["detail"]
> & {
  actions: z.output<typeof entityActionStates>;
  presentation?: DetailPresentation;
};

function requireZodObject(schema: ParseableSchema, label: string): z.ZodObject {
  if (!(schema instanceof z.ZodObject))
    throw new Error(`${label} must be a ZodObject`);
  return schema;
}

function listItemFor<const D extends Definition>(definition: D) {
  const listObject = requireZodObject(
    definition.envelopes.list,
    `${definition.entity}.list`,
  );
  const item = definition.tree
    ? listObject.extend({ childCount: listChildCountSchema })
    : listObject;
  return item;
}

/** One owner for schema composition, shared by eager native naming and lazy reads. */
function buildEntityReadContracts<const D extends Definition>(definition: D) {
  const { entity, envelopes, filterFields, searchable, tree } = definition;
  const filters =
    filterFields === null
      ? z.record(z.string(), z.unknown())
      : z.strictObject({
          ...filterFields,
          ...(searchable
            ? { searchQuery: z.string().trim().min(1).max(100).optional() }
            : {}),
          ids: z.array(z.string()).max(500).optional(),
        });
  const listItem = listItemFor(definition);
  const detailObject = requireZodObject(envelopes.detail, `${entity}.detail`);
  // `entity.detail` and `entity.list` rows carry the server's action availability.
  const detailOutput = detailObject.extend({
    actions: entityActionStates,
    presentation: detailPresentationSchema.optional(),
  });
  const listInputBase = z.object({
    entity: z.literal(entity),
    filters,
    ...listReadPlan,
  });
  const listInput = tree
    ? listInputBase.extend({ nesting: listNestingSchema.optional() })
    : listInputBase;
  const listOutput: z.ZodObject = z.object({
    items: z.array(
      listItem.extend({
        actions: entityActionStates,
        inlineEdit: listInlineEditSchema.optional(),
        groupFold: listGroupFoldSchema,
        groupDiff: listGroupDiffSchema,
      }),
    ),
    meta: entityListMetaSchema,
  });
  const listFields = listItem.shape.fields;
  if (!(listFields instanceof z.ZodObject))
    throw new Error(`${entity}.list.fields must be a ZodObject`);
  const selectedListOutput: ParseableSchema = z.object({
    items: z.array(
      listItem.partial().extend({
        id: listItem.shape.id,
        fields: listFields.partial(),
        actions: entityActionStates.optional(),
        inlineEdit: listInlineEditSchema.optional(),
        // The browser parses its rows with this; a folded page needs both.
        groupFold: listGroupFoldSchema,
        groupDiff: listGroupDiffSchema,
      }),
    ),
    meta: entityListMetaSchema,
    selectedFields: z.array(z.string()),
  });
  return {
    detailInput: z.object({
      entity: z.literal(entity),
      shortcode: shortcodeSchema(entity),
      presentation: presentationRequestSchema.optional(),
    }),
    // SAFETY: `extend` adds action states and optional presentation to the detail envelope.
    detailOutput: detailOutput as unknown as ParseableSchema<
      DetailWithActionsOutput<D>
    >,
    listInput,
    // SAFETY: the only extension is childCount on a tree definition.
    listItem: listItem as unknown as ParseableSchema<ListItemOutput<D>>,
    // SAFETY: rows also carry `actions` (read through `serverActionState`);
    // the type keeps the entity's own row so the read unions stay comparable.
    listOutput: listOutput as unknown as ParseableSchema<{
      items: ListItemOutput<D>[];
      meta: z.output<typeof entityListMetaSchema>;
    }>,
    // SAFETY: the schema preserves id and partial envelope fields.
    selectedListOutput: selectedListOutput as ParseableSchema<
      SelectedListOutput<D>
    >,
    listRead: compileListReadSchema(listItem),
  };
}

type SelectedListOutput<D extends Definition> = {
  // Rows also carry `actions` (read through `serverActionState`); the type
  // leaves it out so the selected and full list unions stay comparable.
  items: SelectedListItem<z.output<D["envelopes"]["list"]>>[];
  meta: z.output<typeof entityListMetaSchema>;
  selectedFields: string[];
};

type EntityReadContracts<D extends Definition> = ReturnType<
  typeof buildEntityReadContracts<D>
>;
const contracts = new WeakMap<Definition, EntityReadContracts<Definition>>();
export function defineEntityReadContracts<const D extends Definition>(
  definition: D,
): EntityReadContracts<D> {
  let result = contracts.get(definition);
  if (!result) {
    result = buildEntityReadContracts(definition);
    contracts.set(definition, result);
  }
  // SAFETY: this WeakMap is keyed by the exact definition object used to build
  // the schemas; the generic parameter is erased only while storing it.
  return result as EntityReadContracts<D>;
}
