import { entitySchema } from "../entity";
import { workCause, workCauseReadStatus } from "../work-queue";
import { z } from "zod";

import { passWork, kernelWaitCause } from "./machinery";
import { kernelGap, gapCause, kernelStage } from "./stage";

export const needsYouGroup = z.object({
  key: z.string(),
});

const reviewGroup = gapCause.extend({
  key: z.string(),
  entity: z.string(),
  firstGap: z.string(),
  count: z.number().int().positive(),
});

/**
 * Needs you shows the oldest record for each group. Standing answers write the
 * target fact through `machinery.decide`. `count` counts records and
 * `clusterCount` counts the grouped rows. With `summary`,
 * `groups` pages the same causes oldest first with full totals.
 */
export const needsYouPage = z.object({
  items: z.array(
    gapCause.extend({
      entity: z.string(),
      shortcode: z.string(),
      stage: kernelStage,
      firstGap: z.string(),
      actions: kernelGap.shape.actions,
      /** Current records covered by one standing answer, including the row shown. */
      descendantCount: z.number().int().positive().nullable(),
      cluster: z.object({
        key: z.string(),
        count: z.number().int().positive(),
        /** The cluster's first records, oldest first, this one included. */
        sample: z.array(z.string()),
      }),
    }),
  ),
  count: z.number().int().nonnegative(),
  clusterCount: z.number().int().nonnegative(),
  groups: z.array(reviewGroup).optional(),
  paidRetryGroups: z.array(reviewGroup).optional(),
});
export type NeedsYouPage = z.infer<typeof needsYouPage>;

/**
 * Agent work over every entity: each record's failing checks and unanswered
 * fields, and whether Cubby's own Ask for that field is queued or its outcome
 * unknown.
 */
export const recordGapsPage = workCauseReadStatus.extend({
  causes: z.array(workCause),
  nextCursor: z.string().nullable(),
  items: z.array(
    z.object({
      entity: entitySchema,
      shortcode: z.string(),
      name: z.string(),
      reason: z.string(),
      cause: gapCause.nullable(),
      gaps: z.array(
        z.object({
          /** The failing data check; null for a field only Cubby's Ask names. */
          check: z.string().nullable(),
          /** The record field the gap is about, when it names one. */
          field: z.string().nullable(),
          label: z.string(),
          ask: z.enum(["queued", "unknown"]).nullable(),
        }),
      ),
      date: z.string().nullable(),
      amount: z.number().nullable(),
    }),
  ),
});
export type RecordGapsPage = z.infer<typeof recordGapsPage>;

export const runWork = z.object({
  scopes: z.array(
    z.object({
      kind: z.string(),
      label: z.string(),
      record: z
        .object({ entity: entitySchema, id: z.string() })
        .nullable()
        .default(null),
      key: z.string(),
      attempts: z.number().default(0),
      nextAt: z.iso.datetime().nullable().default(null),
      durationMs: z.number().nullable().default(null),
      reconciledAt: z.iso.datetime().nullable().default(null),
      lastError: z.string().nullable().default(null),
      stage: kernelStage,
      firstGap: z.string().nullable(),
      costMicros: z.number().int().nonnegative(),
    }),
  ),
  asks: z.array(
    z.object({
      inputHash: z.string(),
      attempts: z.number().default(0),
      sentAt: z.iso.datetime().nullable().default(null),
      answeredAt: z.iso.datetime().nullable().default(null),
      lastError: z.string().nullable().default(null),
      feature: z.string(),
      label: z.string(),
      record: z
        .object({ entity: entitySchema, id: z.string() })
        .nullable()
        .default(null),
      state: z.enum(["queued", "sent", "answered", "unknown", "abandoned"]),
      stage: kernelStage,
      waitCause: kernelWaitCause.nullable(),
      availableAt: z.iso.datetime(),
      costMicros: z.number().int().nonnegative(),
    }),
  ),
  passes: z.array(passWork),
  totalCostMicros: z.number().int().nonnegative(),
});
export type RunWork = z.infer<typeof runWork>;
