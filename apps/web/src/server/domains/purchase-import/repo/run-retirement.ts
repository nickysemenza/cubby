import { suggestionStatus } from "@cubby/schemas/ai";
import { runEntityId } from "@cubby/schemas/identifiers";
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { quotedTable } from "~/server/db/helpers/related";
import { email, run as runTable, runFinding } from "~/server/db/schema";
/**
 * Coordinator disposal for settled agent Runs. A Mail import transcript holds
 * the Email text the agent read. Disposal destroys that retained conversation;
 * `Run.retiredAt` records that the coordinator can never execute again.
 * Automatic disposal is disabled; docs/jobs.md owns the explicit-retirement policy.
 */
import { publishPreparedImport } from "~/server/domains/run/repo/prepared-import-work";
import { recordChange } from "~/server/generic/changes/repo/change";

// includes-deleted: retirement closes obsolete execution alerts even on retained deleted Run identities.
/** Legacy coordinator alerts have exact machine-written summaries; source review stays open. */
export const obsoleteExecutionFindingSql = (findingAlias: string) =>
  sql.raw(`(
  ${findingAlias}."entityKind" = 'run'
  AND ${findingAlias}."entityId" = ${findingAlias}."runId"
  AND ${findingAlias}.kind = 'other'
  AND jsonb_typeof(${findingAlias}."proposedFix") IS DISTINCT FROM 'object'
  AND ${findingAlias}.summary IN ('No coordinator activity for two hours', 'Coordinator ended without finishing the run')
  /* includes-deleted: retired identity history still owns obsolete execution alerts. */
  AND EXISTS (SELECT 1 FROM "Run" retired WHERE retired.id = ${findingAlias}."runId" AND retired."retiredAt" IS NOT NULL)
)`);

const openFinding = and(
  eq(runFinding.active, true),
  eq(runFinding.status, suggestionStatus.enum.pending),
);

/** Retired coordinators' execution alerts close without a member resolution. */
async function closeExecutionFindings(
  db: Parameters<typeof getDb>[0],
  runId?: typeof runFinding.$inferSelect.runId,
) {
  const closed = await getDb(db)
    .update(runFinding)
    .set({ status: suggestionStatus.enum.rejected })
    .where(
      and(
        runId ? eq(runFinding.runId, runId) : undefined,
        openFinding,
        obsoleteExecutionFindingSql(quotedTable(runFinding)),
      ),
    )
    .returning({ id: runFinding.id });
  if (closed.length)
    await recordChange(db, {
      kind: "projection",
      categories: ["ai", "suggestions", "problems", "run"],
    });
}

const TERMINAL = ["completed", "failed", "needs_review"] as const;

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
    .where(eq(runTable.id, runEntityId.parse(runId)))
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
    .select({ status: runTable.status, purpose: runTable.purpose })
    .from(runTable)
    .where(eq(runTable.agentSessionId, agentSessionId))
    .limit(2);
  const [row] = rows;
  if (
    rows.length !== 1 ||
    !row ||
    !TERMINAL.some((status) => status === row.status) ||
    agentImportRunPurpose.safeParse(row.purpose).success
  )
    throw new Error(
      "Only one settled Run storing this coordinator name can retire it.",
    );
}

/**
 * Destroy the coordinators of agent Runs that settled before `before`, oldest
 * first, a bounded batch per call (one catch-up makes at most two coordinator
 * RPCs per Run). A destroying call reports `disposed: false` (SDK destroy may
 * even abort it); an immediate follow-up reaches a fresh instance whose empty
 * inventory acknowledges disposal, which stamps `retiredAt`. Any Run with an
 * agent session qualifies, including retired purposes (account_sync,
 * product_enrichment, ...), addressed by the identity stored at creation. A
 * failing coordinator does not stall the Runs behind it; failures are thrown
 * after the batch.
 */
export async function retireSettledCoordinators(
  db: Database,
  coordinator: (agentId: string) => {
    retire(): Promise<{ disposed: boolean }>;
  },
  before: Date,
  limit = 200,
) {
  await closeExecutionFindings(db);
  const rows = await getDb(db)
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
        inArray(runTable.status, [...TERMINAL]),
        isNull(runTable.retiredAt),
        lt(runTable.updatedAt, before),
        noResearchingEmail,
      ),
    )
    .orderBy(asc(runTable.updatedAt), asc(runTable.id))
    .limit(limit);
  let retired = 0;
  const failures: string[] = [];
  for (const { id, agentId, status, observedAt } of rows) {
    if (!agentId) continue;
    try {
      // Disposal and its empty-storage receipt are separate coordinator phases.
      // Disposal aborts the isolate, so the first call may reject after it
      // took effect; a real failure repeats on the follow-up, which reports it.
      const disposed = await coordinator(agentId)
        .retire()
        .then(
          (result) => result.disposed,
          () => false,
        );
      if (!disposed && !(await coordinator(agentId).retire()).disposed)
        continue;
      // Reopened Runs must neither be stamped retired nor lose their findings.
      const stamped = await withTransaction(db, async (tx) => {
        const now = new Date();
        const [retiredRun] = await tx
          .update(runTable)
          .set({ retiredAt: now, retirementReason: "settled" })
          .where(
            and(
              eq(runTable.id, id),
              eq(runTable.status, status),
              sql`${runTable.updatedAt}::text = ${observedAt}`,
              isNull(runTable.retiredAt),
              noResearchingEmail,
            ),
          )
          .returning({ id: runTable.id });
        if (!retiredRun) return false;
        await publishPreparedImport(databaseForTransaction(tx), id, null);
        await closeExecutionFindings(databaseForTransaction(tx), id);
        return true;
      });
      if (stamped) retired += 1;
    } catch (error) {
      failures.push(`${id}: ${String(error)}`);
    }
  }
  if (failures.length)
    throw new Error(
      `Coordinator retirement failed for ${failures.length} of ${rows.length} Runs (${retired} retired): ${failures.join("; ")}`,
    );
  return { considered: rows.length, retired };
}
