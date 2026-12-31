import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import type { WorkStatus } from "@cubby/schemas/work-status";
import { z } from "zod";

import { countOpenNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import {
  composeKernelHealth,
  kernelRunHealthSchema,
  readKernelHealth,
  readKernelRunHealth,
} from "~/domains/work/server/repo/kernel-diagnostics";
import { readCronGate } from "~/domains/work/server/repo/read-cron-gate";
import type { Database } from "~/server/db";
import { readLiveWithNightSnapshot } from "~/server/observability/snapshot-cache";

const workStatusDbSnapshotSchema = z.object({
  runHealth: kernelRunHealthSchema.nullable(),
  alertCount: z.number().int().nonnegative().nullable(),
  needsYouCount: z.number().int().nonnegative().nullable(),
});

const workStatusSnapshotKey = (userId: UserId, directMember: boolean) =>
  `work-status:${userId}:${directMember ? "direct" : "shared"}`;

export async function readWorkStatus(
  db: Database,
  now: Date,
  memberPartyId: string | null = null,
  directMember = false,
): Promise<WorkStatus> {
  const [health, needsYou] = await Promise.all([
    readKernelHealth(db, now),
    countOpenNeedsYouQuestions(db, memberPartyId, null, directMember).catch(
      () => null,
    ),
  ]);
  return {
    ...health,
    alertCount: needsYou?.alertCount ?? null,
    needsYouCount: needsYou?.totalCount ?? null,
  };
}

/**
 * Quiet-hours-safe sidebar status read. Computes live by day (refreshing the
 * viewer-and-access-scoped Durable Object copy when stale), keeps party lookup
 * inside the daytime compute, and merges retained DB facts with live CronGate
 * and clock state at night without touching Postgres.
 */
export async function readWorkStatusSnapshot(
  db: Database,
  options: {
    userId: UserId;
    directMember: boolean;
    resolveParty: () => Promise<{ id: LedgerPartyId } | null>;
    now?: Date;
  },
): Promise<WorkStatus> {
  const now = options.now ?? new Date();
  const [gate, snapshot] = await Promise.all([
    readCronGate(),
    readLiveWithNightSnapshot(
      workStatusSnapshotKey(options.userId, options.directMember),
      workStatusDbSnapshotSchema,
      async () => {
        const memberPartyId = options.directMember
          ? ((await options.resolveParty())?.id ?? null)
          : null;
        const [runHealth, needsYou] = await Promise.all([
          readKernelRunHealth(db, now),
          countOpenNeedsYouQuestions(
            db,
            memberPartyId,
            null,
            memberPartyId !== null,
          ).catch(() => null),
        ]);
        return {
          runHealth,
          alertCount: needsYou?.alertCount ?? null,
          needsYouCount: needsYou?.totalCount ?? null,
        };
      },
    ),
  ]);
  const observedAt = snapshot.meta.fromCache
    ? (snapshot.meta.computedAt ?? now.toISOString())
    : now.toISOString();
  return {
    ...composeKernelHealth(
      snapshot.data?.runHealth ?? null,
      gate,
      now,
      observedAt,
    ),
    alertCount: snapshot.data?.alertCount ?? null,
    needsYouCount: snapshot.data?.needsYouCount ?? null,
  };
}
