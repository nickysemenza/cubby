import {
  snapshotProgress,
  type SnapshotProgress,
} from "@cubby/schemas/derived-snapshot";
import type { KernelJson } from "@cubby/schemas/kernel/machinery";
import { z } from "zod";

import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { getScheduledMachineryPassRpc } from "~/server/machinery/client";

export const DERIVED_SNAPSHOT_PASS = "derived.snapshot";
export const DERIVED_SNAPSHOT_KEY = "default";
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
  raw: KernelJson | null | undefined,
): SnapshotCursor {
  return cursorSchema.parse({
    ...empty,
    ...z.record(z.string(), z.json()).parse(raw ?? {}),
  });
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
