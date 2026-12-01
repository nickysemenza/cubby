import { z } from "zod";

import { entitySchema } from "../entity";
import { workWindowSpecSchema } from "./work-windows";

const workWindow = z.object({ start: z.iso.datetime(), end: z.iso.datetime() });
const publicRecord = z.object({ entity: entitySchema, id: z.string() });
const target = z.object({
  record: publicRecord.nullable(),
  run: publicRecord.nullable(),
});
const workSummary = z.object({
  id: z.string(),
  kind: z.enum(["scope", "ask", "pass", "run"]),
  workClass: z.enum(["routine", "immediate"]),
  label: z.string(),
  actor: z.literal("agent").nullable().default(null),
  state: z.enum(["active", "eligible", "waiting"]),
  reason: z.string(),
});

/** A bounded observation of work, with public identities and no frozen inputs. */
export const backgroundWork = z.object({
  pausedImageLanes: z.array(
    z.object({ lane: z.enum(["cloud", "device"]), reason: z.string() }),
  ),
  observedAt: z.iso.datetime(),
  schedule: z.object({
    timeZone: z.literal("America/Los_Angeles"),
    current: workWindow.nullable(),
    next: workWindow,
    version: z.number().int().positive(),
    windows: z.array(workWindowSpecSchema),
  }),
  items: z.array(
    workSummary.extend({
      ...target.shape,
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
