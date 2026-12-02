import { z } from "zod";

import { entitySchema } from "../entity";

const publicRecord = z.object({ entity: entitySchema, id: z.string() });
const target = z.object({
  record: publicRecord.nullable(),
  run: publicRecord.nullable(),
});
const workSummary = z.object({
  id: z.string(),
  kind: z
    .enum(["scope", "ask", "pass", "run"])
    .meta({ extensibleOutput: true }),
  workClass: z.enum(["routine", "immediate"]),
  label: z.string(),
  actor: z
    .literal("agent")
    .meta({ extensibleOutput: true })
    .nullable()
    .default(null),
  state: z.enum(["active", "eligible", "waiting"]),
  reason: z.string(),
});

/** A bounded observation of work, with public identities and no frozen inputs. */
export const backgroundWork = z.object({
  partialReason: z.literal("time_budget").optional(),
  targetPage: z
    .object({ items: z.array(target), nextCursor: z.string().nullable() })
    .optional(),
  nextCursor: z.string().nullable().default(null),
  nextGroupCursor: z.string().nullable().default(null),
  observedAt: z.iso.datetime(),
  items: z.array(
    workSummary.extend({
      ...target.shape,
      targets: z.array(target).max(3).default([]),
      eligibleAt: z.iso.datetime().nullable(),
      canRunNow: z.boolean(),
    }),
  ),
  groups: z.array(
    workSummary.extend({
      count: z.number().int().positive(),
      unknownTargetCount: z.number().int().nonnegative(),
      canRunNowCount: z.number().int().nonnegative(),
      nextEligibleAt: z.iso.datetime().nullable(),
      samples: z
        .array(
          target.extend({
            itemId: z.string(),
            canRunNow: z.boolean(),
          }),
        )
        .max(3),
    }),
  ),
  count: z.number().int().nonnegative(),
  nextRelevantAt: z.iso.datetime().nullable(),
});
export type BackgroundWork = z.infer<typeof backgroundWork>;
