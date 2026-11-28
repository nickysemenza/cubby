import { z } from "zod";

import { entitySchema } from "../entity";

const workWindow = z.object({ start: z.iso.datetime(), end: z.iso.datetime() });
const publicRecord = z.object({ entity: entitySchema, id: z.string() });

/** A bounded observation of work, with public identities and no frozen inputs. */
export const backgroundWork = z.object({
  observedAt: z.iso.datetime(),
  schedule: z.object({
    timeZone: z.literal("America/Los_Angeles"),
    current: workWindow.nullable(),
    next: workWindow,
    windows: z.array(
      z.object({
        startHour: z.number(),
        durationMinutes: z.number(),
        opens: z.array(z.enum(["mail.new", "maintenance.daily"])),
      }),
    ),
  }),
  items: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["scope", "ask", "pass"]),
      workClass: z.enum(["routine", "immediate"]),
      label: z.string(),
      state: z.enum(["active", "eligible", "waiting"]),
      reason: z.string(),
      eligibleAt: z.iso.datetime().nullable(),
      record: publicRecord.nullable(),
      run: publicRecord.nullable(),
    }),
  ),
  count: z.number().int().nonnegative(),
  nextRelevantAt: z.iso.datetime().nullable(),
});
export type BackgroundWork = z.infer<typeof backgroundWork>;
