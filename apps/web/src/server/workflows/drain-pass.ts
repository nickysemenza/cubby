import { drainProgress } from "@cubby/schemas/kernel/background-work";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  admissionClockOffset,
  householdLocalDate,
  quietHoursEnd,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ClaimLapsedError, drainWorkState } from "~/server/kernel/claim";
import { touchDrainWork, withExplicitDrain } from "~/server/kernel/context";
import { definePass } from "~/server/kernel/define";
import { householdWrite } from "~/server/kernel/gate";
import { KERNEL_SLICE_MS } from "~/server/kernel/runner";
import { startMailCheck } from "~/server/worker/mail-check";

export const DRAIN_PASS = "household.drain";
const target = { table: "Pass", name: DRAIN_PASS, key: "default" } as const;

const MAX_DRAIN_MS = 30 * 60_000;
const cursorSchema = drainProgress.extend({
  pending: z
    .array(
      z.object({
        kind: z.enum(["pass", "ask", "scope"]),
        name: z.string(),
        key: z.string(),
      }),
    )
    .optional(),
});

export const drainPass = definePass({
  name: DRAIN_PASS,
  routinePriority: true,
  separateFromDrain: true,
  activeStart: "restart-now",
  async run(db, raw, claim) {
    const { pending, ...progress } = cursorSchema.parse(raw);
    const end = Date.parse(progress.startedAt) + MAX_DRAIN_MS;
    const heartbeat = setInterval(() => {
      void claim.renew().catch(() => {
        // SILENT: the next fence rejects a lost claim.
      });
    }, 30_000);
    try {
      const { runProductionKernel } = await import("~/server/kernel/api");
      return await withExplicitDrain(async () => {
        for (const work of pending ?? [])
          touchDrainWork(work.kind, work.name, work.key);
        const { registry } = await (
          await import("~/server/kernel/kernel")
        ).productionKernel();
        if (Date.now() >= end) {
          const { runnable } = await drainWorkState(db, registry, true);
          return {
            done: true,
            cursor: {
              ...progress,
              phase: "capped",
              runnableRemaining: runnable,
            },
          };
        }
        if (progress.phase === "admitting") {
          const requestedAt = new Date(
            Date.parse(progress.startedAt) + admissionClockOffset(),
          );
          const localDay = householdLocalDate(requestedAt);
          const morning = quietHoursEnd(requestedAt);
          const day =
            morning && householdLocalDate(morning) === localDay
              ? shiftPlainDate(localDay, -1)
              : localDay;
          await startMailCheck(db, {
            day,
            claim,
            admitted: (tx) =>
              claim.checkpoint!(tx, { ...progress, phase: "draining" }),
          });
        }
        if (!(await claim.renew())) throw new ClaimLapsedError();
        const result = await runProductionKernel(db, {
          budgetMs: Math.min(KERNEL_SLICE_MS, Math.max(0, end - Date.now())),
        });
        // Coordinator pages can outlast the drain slice. The ordinary consumer
        // takes these rows with their own fence and one-shot admission.
        if (Date.now() < end && quietHoursEnd()) {
          await claim.fenced(async (tx) => {
            await repositoryQueries(tx).execute(sql`
              WITH due AS (
                SELECT key FROM "Pass" WHERE name=${"run.execute"} AND cursor ? ${"coordinator"}
                  AND "doneAt" IS NULL AND "cancelledAt" IS NULL
                  AND attempts < "maxAttempts" AND "claimToken" IS NULL
                  AND "availableAt" <= now() AND "waitCause" IS DISTINCT FROM ${"stopped"}
                FOR UPDATE SKIP LOCKED
              )
              UPDATE "Pass" p SET "admittedAt"=coalesce(p."admittedAt",now()),
                cursor=p.cursor || '{"drainAdmitted":true}'::jsonb
              FROM due WHERE p.name=${"run.execute"} AND p.key=due.key`);
          });
        }
        const capped = Date.now() >= end;
        const state = await drainWorkState(db, registry, capped);
        const next =
          !result.exhausted && state.at
            ? new Date(Math.min(Date.parse(state.at), end))
            : undefined;
        const continuing = !capped && (result.exhausted || next !== undefined);
        return {
          done: !continuing,
          ...(continuing &&
            next && { availableAt: next, waitCause: "in_flight" as const }),
          cursor: {
            ...progress,
            phase: capped ? "capped" : continuing ? "draining" : "idle",
            processed: progress.processed + result.ran,
            ...(capped
              ? { runnableRemaining: state.runnable }
              : continuing
                ? { pending: state.pending }
                : {}),
          },
        };
      });
    } finally {
      clearInterval(heartbeat);
    }
  },
});

export async function readDrainProgress(db: Database, lock = false) {
  const { rows } = await repositoryQueries(db).execute<{
    cursor: unknown;
    failed: boolean;
  }>(sql`
    SELECT cursor, attempts >= "maxAttempts" AS failed
    FROM "Pass" WHERE name=${target.name} AND key=${target.key}
      AND "cancelledAt" IS NULL ${lock ? sql`FOR UPDATE` : sql``}`);
  const row = rows[0];
  if (!row) return null;
  const progress = drainProgress.parse(row.cursor);
  return row.failed ? { ...progress, phase: "failed" as const } : progress;
}

export function requestDrainNow(db: Database) {
  return householdWrite(db, async (tx) => {
    const active = await readDrainProgress(tx, true);
    const existing =
      active?.phase === "admitting" || active?.phase === "draining";

    const { cancelWork, startPass } = await import("~/server/kernel/api");
    if (active?.phase === "failed") await cancelWork(tx, target);
    const id = existing ? active.id : `drain-${crypto.randomUUID()}`;
    await startPass(tx, drainPass, {
      memberRequested: true,
      cursor: {
        id,
        phase: "admitting",
        startedAt: existing ? active.startedAt : new Date().toISOString(),
        processed: existing ? active.processed : 0,
      },
    });
    return { id, existing };
  });
}
