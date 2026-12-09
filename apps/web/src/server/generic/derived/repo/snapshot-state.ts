import {
  snapshotProgress,
  type SnapshotProgress,
} from "@cubby/schemas/derived-snapshot";
import { searchableEntitySchema } from "@cubby/schemas/search";
import { z } from "zod";

import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { getScheduledMachineryPassRpc } from "~/server/machinery/client";
import type { PageJson } from "~/server/workflows/background-tasks/direct-page";

export const DERIVED_SNAPSHOT_PASS = "derived.snapshot";
export const DERIVED_SNAPSHOT_KEY = "default";
export const DERIVED_CATCH_UP_PASS = "derived.catch-up";
export const DERIVED_CATCH_UP_KEY = "default";
export const SNAPSHOT_FOLLOW_UP_LIMIT = 200;

const empty = {
  target: null,
  afterId: null,
  startedAt: null,
  finishedAt: null,
  lastMovementAt: null,
  cleanAt: null,
  failures: 0,
  error: null,
  durationsMs: [],
  pages: 0,
  processedRecords: 0,
  failedPages: 0,
  history: [],
  cursorAttempts: 0,
  passFailures: 0,
  followUps: 0,
};
export const workInputPublishers = [
  "quality.email",
  "quality.expense",
  "product.price",
  "product.conversionCoverage",
  "quality.product",
] as const;

const cursorSchema = snapshotProgress.omit({ running: true }).extend({
  afterId: z.uuid().nullable(),
  cursorAttempts: z.int().nonnegative(),
  passFailures: z.int().nonnegative(),
  followUps: z.int().nonnegative(),
  workInputCatchUp: z
    .object({
      publisher: z.enum(workInputPublishers),
      afterId: z.uuid().nullable(),
    })
    .nullable()
    .optional(),
});
export type SnapshotCursor = z.infer<typeof cursorSchema>;

export function snapshotCursor(
  raw: PageJson | null | undefined,
): SnapshotCursor {
  return cursorSchema.parse({
    ...empty,
    ...z.record(z.string(), z.json()).parse(raw ?? {}),
  });
}

const dirtySearchRefSchema = z.object({
  entityKind: searchableEntitySchema,
  entityId: z.uuid(),
});
export type DirtySearchRef = z.infer<typeof dirtySearchRefSchema>;

const catchUpCursorSchema = z.object({
  phase: z.enum(["recipe_totals", "search"]).default("recipe_totals"),
  afterRecipeId: z.uuid().nullable().default(null),
  kindIndex: z.int().nonnegative().default(0),
  skippedIds: z.array(z.uuid()).default([]),
  dirtySearchRefs: z.array(dirtySearchRefSchema).default([]),
  processed: z.int().nonnegative().default(0),
});
export type DerivedCatchUpCursor = z.infer<typeof catchUpCursorSchema>;

export function catchUpCursor(
  raw: PageJson | null | undefined,
): DerivedCatchUpCursor {
  return catchUpCursorSchema.parse(
    z.record(z.string(), z.json()).parse(raw ?? {}),
  );
}

/** Published observation and resumable position live on HouseholdMachineryDO. */
export async function readSnapshotState(
  _db?: RepositoryQueryInput,
): Promise<SnapshotProgress> {
  const entry = await getScheduledMachineryPassRpc(
    DERIVED_SNAPSHOT_PASS,
    DERIVED_SNAPSHOT_KEY,
  );
  const cursor = snapshotCursor(entry?.cursor);
  const running = entry !== null && entry.state !== "idle";
  return snapshotProgress.parse({
    ...cursor,
    running,
    error: cursor.error ?? entry?.lastError ?? null,
  });
}
