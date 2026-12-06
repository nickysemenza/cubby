import { z } from "zod";

import { entitySchema } from "../entity";

export const STATEMENT_HISTORY_FAILURE_SCOPE = "statementHistoryFailure";
export const STALE_STATEMENT_ACCEPTANCE = "statement-history:stale-acceptance";
export const STALE_STATEMENT_OBSERVATION =
  "Waiting for fresh acceptance of the current statement observation";
export const STALE_STATEMENT_ACCOUNT =
  "Waiting for fresh acceptance of the current statement account";

export const PREPARED_IMPORT_SCOPE = "preparedImport";

const publicRecord = z.object({ entity: entitySchema, id: z.string() });
const target = z.object({
  record: publicRecord.nullable(),
  run: publicRecord.nullable(),
});
const workSummary = z.object({
  id: z.string(),
  kind: z.enum(["scope", "ask", "pass", "run", "finding"]),
  workClass: z.enum(["routine", "immediate"]),
  label: z.string(),
  actor: z.literal("agent").nullable().default(null),
  state: z.enum(["active", "eligible", "waiting"]),
  reason: z.string(),
});

export const drainProgress = z.object({
  id: z.string().regex(/^drain-[0-9a-f-]{36}$/),
  phase: z.enum(["admitting", "draining", "idle", "failed"]),
  startedAt: z.iso.datetime(),
  processed: z.number().int().nonnegative(),
});

export const backgroundWorkSources = z.object({
  passesAvailable: z.boolean(),
  runsAvailable: z.boolean(),
  runsTruncated: z.boolean(),
});
export type BackgroundWorkSources = z.infer<typeof backgroundWorkSources>;

/** A bounded observation of work, with public identities and no frozen inputs. */
export const backgroundWork = z.object({
  observedAt: z.iso.datetime(),
  drain: drainProgress.nullable().optional(),
  items: z.array(
    workSummary.extend({
      ...target.shape,
      producer: z.string().optional(),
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
  count: z.number().int().nonnegative().optional(),
  imagesWaitingForDevice: z.number().int().nonnegative().optional(),
  nextCursor: z.string().nullable(),
  groupKey: z.string().optional(),
  partialReason: z
    .enum([
      "time_budget",
      "statement_budget",
      "machinery_partial",
      "runs_truncated",
    ])
    .optional(),
  sources: backgroundWorkSources.optional(),
  nextRelevantAt: z.iso.datetime().nullable(),
});
export type BackgroundWork = z.infer<typeof backgroundWork>;
