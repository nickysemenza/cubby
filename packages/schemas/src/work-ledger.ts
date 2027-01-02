import { z } from "zod";

import { workOutcome, workPriority } from "./work-priority";
import { workQueueOutSchema, workQueueRecordInput } from "./work-queue";

export const workLedgerInput = z.strictObject({
  cursor: z.string().min(1).max(1024).optional(),
  id: workQueueRecordInput.shape.id.optional(),
  query: z.string().trim().max(200).optional(),
});

export const workLedgerPlaceGroup = z.object({
  location: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
  }),
  itemCount: z.int().positive(),
  items: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
    }),
  ),
});
export type WorkLedgerPlaceGroup = z.infer<typeof workLedgerPlaceGroup>;

export const workLedgerRow = workQueueOutSchema.shape.items.element.safeExtend({
  check: workOutcome.shape.check,
  priority: workPriority.nullable(),
  rankReason: z.string().min(1),
  resource: z.string().min(1),
  waitingDays: z.int().optional(),
  rank: z.object({ tier: z.int().min(0).max(3), score: z.number() }).optional(),
  scoreAfter: z.int().min(0).max(100).nullable(),
  placeGroup: workLedgerPlaceGroup.optional(),
});

export const workLedgerOutput = z.object({
  items: z.array(workLedgerRow),
  nextCursor: z.string().nullable(),
  boundary: z
    .object({ tier: z.int().min(0).max(3), score: z.number(), key: z.string() })
    .optional(),
  observedAt: z.iso.datetime(),
  partial: z.array(z.string()),
});

export type WorkLedgerInput = z.input<typeof workLedgerInput>;
export type WorkLedgerRow = z.output<typeof workLedgerRow>;
export type WorkLedgerOutput = z.output<typeof workLedgerOutput>;
