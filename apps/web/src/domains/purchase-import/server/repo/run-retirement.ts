import { runEntityId } from "@cubby/schemas/identifiers";
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { and, asc, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { email, run as runTable } from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
/**
 * Coordinator disposal for settled terminal agent Runs. A Mail import
 * transcript holds the Email text the agent read. Disposal destroys that
 * retained conversation after the retention window; `Run.retiredAt` records
 * that the coordinator can never execute again. `needs_review`, active or
 * paused Runs, and Runs still holding a `researching` Email are never retired.
 */

const TERMINAL = [
  "completed",
  "failed",
  "cancelled",
  "dispatch_failed",
] as const;

const DEFAULT_RETIREMENT_CONCURRENCY = 5;

type CoordinatorRetirementCursor = {
  updatedAt: string;
  id: string;
};

export type RetireSettledCoordinatorsOptions = {
  limit?: number;
  after?: CoordinatorRetirementCursor | null;
  budgetMs?: number;
  concurrency?: number;
  now?: () => number;
};

export type RetireSettledCoordinatorsPage = {
  considered: number;
  retired: number;
  failures: Array<{ runId: string; error: string }>;
  nextAfter: CoordinatorRetirementCursor | null;
  more: boolean;
};

/**
 * A Run still holding a `researching` Email is not settled: retiring it would
 * leave that Email researching with no coordinator, forever.
 */
// includes-deleted: any Email still marked researching keeps its holder unsettled.
// Literal qualification keeps the outer correlation in single-table statements.
const noResearchingEmail = sql`NOT EXISTS (SELECT 1 FROM ${email} held WHERE held."runId" = "Run"."id" AND held.status = ${emailStatus.enum.researching})`;

export async function coordinatorRetired(db: Database, runId: string) {
  const [row] = await getDb(db)
    .select({ retiredAt: runTable.retiredAt })
    .from(runTable)
    .where(eq(runTable.id, runEntityId.parse(runId)))
    .limit(1);
  return !row || row.retiredAt !== null;
}

/**
 * Only a settled Run's coordinator may be destroyed. `current` is false for a
 * retired purpose, whose stored identity the current agent cannot open.
 */
export async function assertRetirableRun(db: Database, runId: string) {
  const [row] = await getDb(db)
    .select({ status: runTable.status, purpose: runTable.purpose })
    .from(runTable)
    .where(and(eq(runTable.id, runEntityId.parse(runId)), noResearchingEmail))
    .limit(1);
  if (!row || !TERMINAL.some((status) => status === row.status))
    throw new Error("Only a settled Run's coordinator can be retired.");
  return { current: agentImportRunPurpose.safeParse(row.purpose).success };
}

/**
 * Retirement-only authority for a coordinator name that is not an import Run
 * identity: legacy account_sync Runs stored a bare session UUID as
 * `agentSessionId`. Exactly one settled Run of a retired purpose must store
 * that exact name; execution never resolves such names.
 */
export async function assertRetirableLegacySession(
  db: Database,
  agentSessionId: string,
) {
  const rows = await getDb(db)
    .select({
      status: runTable.status,
      purpose: runTable.purpose,
      noResearchingEmail: sql<boolean>`${noResearchingEmail}`,
    })
    .from(runTable)
    .where(eq(runTable.agentSessionId, agentSessionId))
    .limit(2);
  const [row] = rows;
  if (
    rows.length !== 1 ||
    !row ||
    !TERMINAL.some((status) => status === row.status) ||
    !row.noResearchingEmail ||
    agentImportRunPurpose.safeParse(row.purpose).success
  )
    throw new Error(
      "Only one settled Run storing this coordinator name can retire it.",
    );
}

/**
 * Destroy one keyset-paged slice of coordinators for terminal agent Runs that
 * settled before `before`, oldest first, bounded by `limit`, `concurrency`,
 * and an optional wall-time `budgetMs`. A destroying call reports
 * `disposed: false` (SDK destroy may even abort it); an immediate follow-up
 * reaches a fresh instance whose empty inventory acknowledges disposal, which
 * stamps `retiredAt`. Any Run with an agent session qualifies, including
 * retired purposes (account_sync, product_enrichment, ...), addressed by the
 * identity stored at creation. A failing coordinator does not stall the Runs
 * behind it; failures are returned alongside the advancing keyset cursor.
 */
export async function retireSettledCoordinatorsPage(
  db: Database,
  coordinator: (agentId: string) => {
    retire(): Promise<{ disposed: boolean }>;
  },
  before: Date,
  options: RetireSettledCoordinatorsOptions = {},
): Promise<RetireSettledCoordinatorsPage> {
  const limit = options.limit ?? 200;
  if (limit <= 0) {
    return {
      considered: 0,
      retired: 0,
      failures: [],
      nextAfter: null,
      more: false,
    };
  }
  const after = options.after ?? null;
  const concurrency = Math.max(
    1,
    Math.floor(options.concurrency ?? DEFAULT_RETIREMENT_CONCURRENCY),
  );
  const now = options.now ?? (() => performance.now());
  const deadline =
    options.budgetMs !== undefined
      ? now() + Math.max(0, options.budgetMs)
      : undefined;

  const fetched = await getDb(db)
    .select({
      id: runTable.id,
      agentId: runTable.agentSessionId,
      status: runTable.status,
      // Text, not a Date: microsecond precision survives the round trip.
      observedAt: sql<string>`${runTable.updatedAt}::text`,
    })
    .from(runTable)
    .where(
      and(
        isNotNull(runTable.agentSessionId),
        // SQL constants let generic plans match `Run_retirable_coordinator_updatedAt_idx`.
        sql`${runTable.purpose} <> ${sqlEnumConstant(runPurpose, "agent_work")}`,
        sql`${runTable.status} IN (${sqlEnumList(runStatus, TERMINAL)})`,
        isNull(runTable.retiredAt),
        lt(runTable.updatedAt, before),
        noResearchingEmail,
        after
          ? sql`(${runTable.updatedAt}, ${runTable.id}) > (${after.updatedAt}::timestamp, ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(runTable.updatedAt), asc(runTable.id))
    .limit(limit + 1);

  const hasMoreAfterPage = fetched.length > limit;
  const rows = hasMoreAfterPage ? fetched.slice(0, limit) : fetched;

  let considered = 0;
  let retired = 0;
  const failures: Array<{ runId: string; error: string }> = [];
  let lastProcessed: (typeof rows)[number] | null = null;

  for (let offset = 0; offset < rows.length; offset += concurrency) {
    if (offset > 0 && deadline !== undefined && now() >= deadline) break;
    const wave = rows.slice(offset, offset + concurrency);
    const disposals = await Promise.all(
      wave.map(async (row) => {
        if (!row.agentId) return { row, outcome: "skip" as const };
        try {
          // Disposal and its empty-storage receipt are separate coordinator phases.
          // Disposal aborts the isolate, so the first call may reject after it
          // took effect; a real failure repeats on the follow-up, which reports it.
          const disposed = await coordinator(row.agentId)
            .retire()
            .then(
              (result) => result.disposed,
              () => false,
            );
          if (!disposed && !(await coordinator(row.agentId).retire()).disposed)
            return { row, outcome: "not_disposed" as const };
          return { row, outcome: "disposed" as const };
        } catch (error) {
          return { row, outcome: "error" as const, error };
        }
      }),
    );

    for (const entry of disposals) {
      const { row } = entry;
      considered += 1;
      lastProcessed = row;
      if (entry.outcome === "error") {
        failures.push({ runId: row.id, error: String(entry.error) });
        continue;
      }
      if (entry.outcome !== "disposed") continue;
      try {
        // Reopened Runs must neither be stamped retired nor lose their findings.
        const stamped = await withTransaction(db, async (tx) => {
          const stampedAt = new Date();
          const [retiredRun] = await tx
            .update(runTable)
            .set({ retiredAt: stampedAt, retirementReason: "settled" })
            .where(
              and(
                eq(runTable.id, row.id),
                eq(runTable.status, row.status),
                sql`${runTable.updatedAt}::text = ${row.observedAt}`,
                isNull(runTable.retiredAt),
                noResearchingEmail,
              ),
            )
            .returning({ id: runTable.id });
          return Boolean(retiredRun);
        });
        if (stamped) retired += 1;
      } catch (error) {
        failures.push({ runId: row.id, error: String(error) });
      }
    }
  }

  const stoppedEarly = considered < rows.length;
  const more = stoppedEarly || hasMoreAfterPage;
  const nextAfter =
    more && lastProcessed
      ? { updatedAt: lastProcessed.observedAt, id: lastProcessed.id }
      : null;

  return { considered, retired, failures, nextAfter, more };
}

/**
 * Destroy the coordinators of agent Runs that settled before `before`, oldest
 * first, a bounded batch per call (one catch-up makes at most two coordinator
 * RPCs per Run). Failures are thrown after the batch completes.
 */
export async function retireSettledCoordinators(
  db: Database,
  coordinator: (agentId: string) => {
    retire(): Promise<{ disposed: boolean }>;
  },
  before: Date,
  limit = 200,
) {
  const page = await retireSettledCoordinatorsPage(db, coordinator, before, {
    limit,
  });
  if (page.failures.length)
    throw new Error(
      `Coordinator retirement failed for ${page.failures.length} of ${page.considered} Runs (${page.retired} retired): ${page.failures.map((entry) => `${entry.runId}: ${entry.error}`).join("; ")}`,
    );
  return { considered: page.considered, retired: page.retired };
}
