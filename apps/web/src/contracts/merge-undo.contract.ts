import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import { purchaseSeparationExpectedState } from "@cubby/schemas/financial-booking";
import { anyShortcodeSchema } from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

const shortcodeEntitySchema = z.enum(shortcodeEntities);
const anyEntityShortcodeSchema = anyShortcodeSchema(shortcodeEntities);

const mergeUndoChangedRecordSchema = z.object({
  tableName: z.string(),
  record: z.string(),
  reason: z.string(),
  /** Plain member-facing description of what changed on this record. */
  detail: z.string(),
  /** Linked Cubby entity kind when this conflict belongs to a public entity. */
  entity: shortcodeEntitySchema.optional(),
  /** Public shortcode for linking this changed record via `<EntityRefLink />`. */
  id: anyEntityShortcodeSchema.optional(),
  /** Resolved display label for the changed record, when available. */
  label: z.string().nullable().optional(),
  blockingReceiptId: z.uuid().optional(),
  changedColumns: z.array(z.string()).optional(),
});

const undoMergeInput = z
  .strictObject({
    entity: shortcodeEntitySchema
      .optional()
      .describe(
        "Optional entity kind matching the shortcode prefix of `id`, for uniform `{ entity, id }` calls.",
      ),
    id: anyEntityShortcodeSchema.describe(
      "Public shortcode of the surviving record whose merge is being undone (e.g. VND-..., PRD-..., FTX-...).",
    ),
    receiptId: z
      .uuid()
      .describe(
        "Write receipt UUID linked on the survivor's `mergedFrom` audit entry or returned by `latestUndoableMerge`.",
      ),
    expectedState: purchaseSeparationExpectedState.optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.entity) return;
    const parsed = parseShortcode(value.id);
    if (!parsed || parsed.type !== value.entity) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "expected a shortcode for the declared entity",
      });
    }
  });

const undoMergeOut = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("undone"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    receiptId: z.uuid(),
    alreadyUndone: z.boolean(),
    restoredRows: z.number().int().nonnegative(),
    deletedRows: z.number().int().nonnegative(),
    reinsertedRows: z.number().int().nonnegative(),
    restoredDecisions: z.number().int().nonnegative(),
    appendedDecisions: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal("unavailable"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    receiptId: z.uuid(),
    reason: z.string(),
  }),
  z.object({
    status: z.literal("refused"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    receiptId: z.uuid(),
    reason: z.string(),
    changedRecords: z.array(mergeUndoChangedRecordSchema),
  }),
]);

const latestUndoableMergeInput = z
  .strictObject({
    entity: shortcodeEntitySchema
      .optional()
      .describe(
        "Optional entity kind matching the shortcode prefix of `id`, for uniform `{ entity, id }` calls.",
      ),
    id: anyEntityShortcodeSchema.describe(
      "Public shortcode of the surviving record to inspect for an undoable merge.",
    ),
  })
  .superRefine((value, ctx) => {
    if (!value.entity) return;
    const parsed = parseShortcode(value.id);
    if (!parsed || parsed.type !== value.entity) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "expected a shortcode for the declared entity",
      });
    }
  });

const latestUndoableMergeOut = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("undoable"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    receiptId: z.uuid(),
    createdAt: z.iso.datetime(),
    donorIds: z.array(z.string()),
  }),
  z.object({
    status: z.literal("unavailable"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    reason: z.string(),
  }),
  z.object({
    status: z.literal("none"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    reason: z.string(),
  }),
  z.object({
    status: z.literal("already_undone"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    receiptId: z.uuid(),
    createdAt: z.iso.datetime(),
    undoneAt: z.iso.datetime(),
    reason: z.string(),
  }),
  z.object({
    status: z.literal("blocked"),
    entity: shortcodeEntitySchema,
    id: z.string(),
    receiptId: z.uuid(),
    createdAt: z.iso.datetime(),
    reason: z.string(),
    changedRecords: z.array(mergeUndoChangedRecordSchema),
  }),
]);

export type UndoMergeInput = z.infer<typeof undoMergeInput>;
export type UndoMergeOut = z.infer<typeof undoMergeOut>;
export type LatestUndoableMergeInput = z.infer<typeof latestUndoableMergeInput>;
export type LatestUndoableMergeOut = z.infer<typeof latestUndoableMergeOut>;

export const mergeUndoContract = defineContract(
  "mergeUndo",
  {
    undoMerge: mutation({
      description:
        "Undo a previously merged record using its surviving shortcode and write receipt ID. For Purchases, supply expectedState from finance_read.preview_purchase_separation for the same survivor and receipt. Refuses and names changed or added records if dependencies changed or a later merge overlaps the same rows. Purchase retries require their original expectedState. Entity types without receipt-backed merge undo report `unavailable`.",
      input: undoMergeInput,
      output: undoMergeOut,
      invalidates: [
        "vendor",
        "product",
        "purchase",
        "expense",
        "financialTransaction",
        "problems",
        "connections",
      ],
    }),
    latestUndoableMerge: query({
      description:
        "Inspect the latest merge into a surviving record and report whether it can currently be undone (`undoable`), has already been undone (`already_undone`), is blocked with the exact changed/added records or later receipt (`blocked`), has no merge receipt (`none`), or is not supported for this entity type (`unavailable`).",
      input: latestUndoableMergeInput,
      output: latestUndoableMergeOut,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
  },
  { exposure: "capability", mcpToolGroup: "entity" },
);
