import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema } from "./identifiers";
import { RECONCILIATION_SWEEP_LIMIT, sweepFieldTargets } from "./run-fields";

/** A Sweep as a member or agent asks for it: entity scopes by shortcode. */
export const sweepStartInput = withNativeMeta(
  z.strictObject({
    families: z
      .array(
        z.discriminatedUnion("family", [
          z.strictObject({
            family: z.literal("reconciliation"),
            records: z
              .array(
                z.strictObject({
                  entity: z.enum(shortcodeEntities),
                  id: anyShortcodeSchema(shortcodeEntities),
                }),
              )
              .min(1)
              .max(RECONCILIATION_SWEEP_LIMIT),
          }),
          z.strictObject({
            family: z.literal("field"),
            targets: sweepFieldTargets.optional(),
          }),
        ]),
      )
      .min(1)
      .max(2),
  }),
  { nativeRecord: true },
);
export type SweepStartInput = z.infer<typeof sweepStartInput>;
export const sweepEstimateOut = z.object({
  families: z.array(
    z.object({
      family: z.enum(["field", "reconciliation"]),
      records: z.number().int().nonnegative(),
    }),
  ),
});
