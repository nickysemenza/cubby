import { z } from "zod";

import { entitySchema } from "./entity-core";
import { entityGraphRootSchema } from "./entity-graph";
import { imageUrlSummary } from "./image-summary";

export const monthlyExpenseSpendInputSchema = z
  .object({
    source: entityGraphRootSchema,
    viewKey: z.string().min(1).optional(),
  })
  .strict();
export const monthlyExpenseSpendOutputSchema = z.array(
  z.object({
    month: z.string().regex(/^\d{4}-\d{2}$/),
    cents: z.number().int(),
    /**
     * The part of `cents` whose spending category is only an AI suggestion, on
     * a spending category's own chart. Absent when nothing is suggested, so a
     * zero is suggested charges and refunds that cancel out.
     */
    suggestedCents: z.number().int().optional(),
  }),
);
export const detailActivityInputSchema = z
  .object({
    source: entityGraphRootSchema,
    entity: entitySchema.optional(),
    limit: z.number().int().min(1).max(100).optional().default(30),
    cursor: z.string().optional(),
  })
  .strict();
export const detailActivityActorSchema = z.enum(["member", "cubby"]);
export const detailActivityEventSchema = z.object({
  id: z.string(),
  kind: z.enum(["record", "change"]),
  entity: entitySchema,
  shortcode: z.string().optional(),
  title: z.string(),
  subtitle: z.string().optional(),
  date: z.iso.datetime(),
  /** A calendar-date field: `date` is UTC midnight and must not shift zones. */
  allDay: z.boolean(),
  /** Present only for Expense records; dollars converted to integer cents. */
  amountCents: z.number().int().optional(),
  /**
   * Canonical cover of a named record. Omitted when it has none, and on
   * change events, which name an action rather than another record.
   */
  image: imageUrlSummary.optional(),
  /**
   * Who made a change event: `cubby` for agent (MCP) and system writes,
   * `member` for web, app and calendar writes. Omitted on record events.
   */
  actor: detailActivityActorSchema.optional(),
});
export const detailActivityOutputSchema = z.object({
  items: z.array(detailActivityEventSchema),
  nextCursor: z.string().nullable(),
});
export type MonthlyExpenseSpendInput = z.input<
  typeof monthlyExpenseSpendInputSchema
>;
export type MonthlyExpenseSpend = z.output<
  typeof monthlyExpenseSpendOutputSchema
>;
export type DetailActivityInput = z.input<typeof detailActivityInputSchema>;
export type DetailActivityEvent = z.output<typeof detailActivityEventSchema>;
export type DetailActivityPage = z.output<typeof detailActivityOutputSchema>;
