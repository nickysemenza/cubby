/**
 * Run settlement and stop-for-review. Both run the required import audit,
 * a model call (`agents/extract`), before they commit, so they compose the
 * run-service repo with the audit here rather than inside the repo.
 */
import { buildActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  purchaseId,
  runEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { COHORT_LIFETIME_MS } from "@cubby/schemas/import-run-agent";
import type { AgentFailureCode } from "@cubby/schemas/purchase-agent-services";
import {
  importOperationStatusOut,
  runPurpose,
} from "@cubby/schemas/purchase-import";
import {
  runProgressEvent,
  runProgressStamp,
  EXECUTED_RUN_PURPOSES,
} from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
import { sha256Hex } from "@cubby/shared/sha256";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { stopForFunding } from "~/server/ai/funding-wait";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import {
  purchase,
  ledgerParty,
  photoGroupProposal,
  run as runTable,
  runOperation,
  photoRunImage,
} from "~/server/db/schema";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import { releaseUnsettledMailRunSources } from "~/server/domains/purchase-import/repo/mail-run-membership";
import {
  loadRunScope,
  STALE_RUN_MS,
  assertRunActive,
  markRunFailed,
} from "~/server/domains/run/repo/run-control";
import { preparedImportWaitingSql } from "~/server/domains/run/repo/run-execution";
import {
  publishRunFinding,
  updateRunFinding,
} from "~/server/domains/run/repo/run-finding";
import {
  failOperation,
  readOperation,
  failOperationsForRun,
} from "~/server/domains/run/repo/run-operation";
import { recordChange } from "~/server/generic/changes/repo/change";

import {
  loadPurchaseAuditBatch,
  purchaseImportJudgmentSql,
} from "../repo/audit-batch";
import { resolveRunFinding } from "../repo/findings";
import {
  completeSettledMailRun,
  readMailRunSettlement,
  unresolvedTargetsSummary,
} from "../repo/mail-run-settlement";

/**
 * Whether the server issued a wake the reporting agent has not received: the
 * current dispatch generation. It is a queue event that resumes the conversation,
 * so the stop the settled submission reported is not where the run ends.
 * Event ids, not clocks: the two Workers' clocks are not comparable.
 */
function unreceivedWake(
  scope: Awaited<ReturnType<typeof loadRunScope>>,
  received: ReadonlySet<string>,
): boolean {
  if (
    scope.public.dispatchEventId &&
    !received.has(scope.public.dispatchEventId)
  )
    return true;
  return false;
}

/**
 * A run still `running` after its agent submission settled means the
 * coordinator stopped without a terminal tool call: a `review` progress
 * report, a turn budget, or a model that simply ended its turn. The
 * legitimate ways to settle while running are a wake the agent has not
 * received yet (`unreceivedWake`) and photo groups awaiting a household
 * review, so those cases are left alone.
 */
async function reconcileSettledRunOnce(
  db: Database,
  input: {
    runId: RunId;
    operationId: string;
    generation: string | null;
    /** The activity window observed by stale recovery, rechecked at its terminal write. */
    staleBefore?: Date;
    sequence?: number;
    detail?: string;
    /**
     * Every queue event id the reporting agent has received; absent for the
     * stale-run sweep, which reconciles regardless.
     */
    receivedEventIds?: ReadonlySet<string>;
    /**
     * The settled submission went unanswered: fail the run instead. Its class
     * (`agentFailureCode`) decides retry: a transient Mail import failure
     * retries as a successor Run (`markRunFailed`).
     */
    failure?: {
      failureCode: AgentFailureCode;
      detail?: string;
    };
    /** That submission's own last turn found no paid funding: wait instead of failing. */
    fundingUnavailable?: boolean;
  },
) {
  const scope = await loadRunScope(db, input.runId);
  const stamp = input.receivedEventIds
    ? runProgressStamp.parse({
        generation: input.generation,
        sequence: input.sequence,
      })
    : null;
  if (scope.public.dispatchEventId !== input.generation)
    return { reconciled: false as const, status: scope.public.status };
  if (
    scope.public.status === "needs_review" &&
    scope.public.purpose === "mail_import"
  ) {
    await withTransaction(db, async (tx) => {
      // The gate before the Run row lock; releasing its Emails dirties them.
      await (
        await import("~/server/kernel/api")
      ).enterHouseholdGate(databaseForTransaction(tx));
      const [current] = await tx
        .select({
          status: runTable.status,
          generation: runTable.dispatchEventId,
          input: runTable.input,
        })
        .from(runTable)
        .where(eq(runTable.id, scope.public.runId))
        .for("no key update");
      if (
        current?.status === "needs_review" &&
        current.generation === input.generation &&
        current.input !== null
      )
        await emitEmailRunAssignment(
          tx,
          (await releaseUnsettledMailRunSources(tx, scope.public.runId)).map(
            (row) => row.id,
          ),
        );
    });
  }
  if (scope.public.status !== "running")
    return { reconciled: false as const, status: scope.public.status };
  if (input.receivedEventIds && unreceivedWake(scope, input.receivedEventIds))
    return { reconciled: false as const, status: "running" as const };
  if (input.failure) {
    // ADR 0027: with no funding the Run waits for the next window and keeps its
    // Emails. Failing would release them to a discovery pass that fails the same way.
    if (input.fundingUnavailable) {
      // The agent's last turn found no funding — an empty paid gateway or an
      // exhausted provider credit balance. The window budget was not reached,
      // so the pause names the refusal it carries.
      await stopForFunding(
        db,
        input.runId,
        input.failure.detail ?? "",
        input.generation,
      );
      return {
        reconciled: false as const,
        status: (await loadRunScope(db, input.runId)).public.status,
      };
    }
    const { failed } = await markRunFailed(db, {
      runId: input.runId,
      ...input.failure,
      dispatchEventId: input.generation,
    });
    return failed
      ? { reconciled: true as const, status: "failed" as const }
      : {
          reconciled: false as const,
          status: (await loadRunScope(db, input.runId)).public.status,
        };
  }
  if (scope.public.purpose === "photo_inventory") {
    const awaitingPhotoReview = await withTransaction(db, async (tx) => {
      const [locked] = await tx
        .select({ run: runTable })
        .from(runTable)
        .where(eq(runTable.id, scope.public.runId))
        .for("no key update");
      if (
        locked?.run.status !== "running" ||
        locked.run.dispatchEventId !== input.generation ||
        !(await staleRunStillEligible(
          tx,
          scope.public.runId,
          input.staleBefore,
        ))
      )
        return false;
      const [proposal] = await tx
        .select({ id: photoGroupProposal.id })
        .from(photoGroupProposal)
        .where(
          and(
            eq(photoGroupProposal.runId, scope.public.runId),
            eq(photoGroupProposal.state, "proposed"),
          ),
        )
        .limit(1);
      if (!proposal) return false;
      if (!locked.run.liveProgress?.awaitingApproval && stamp) {
        const eventId = `photo-review-handoff:${input.operationId}`;
        const previous = locked.run.liveProgress;
        const ids = locked.run.progressEventIds ?? [];
        if (
          !ids.includes(eventId) &&
          (previous?.generation !== stamp.generation ||
            previous.sequence < stamp.sequence)
        ) {
          const now = new Date();
          const event = runProgressEvent.parse({
            ...stamp,
            eventId,
            phase: "awaiting_approval",
            currentItem: "Review proposed photo groups",
            awaitingApproval: true,
            detail: "Photo groups are ready for human review",
            createdAt: now.toISOString(),
          });
          await tx
            .update(runTable)
            .set({
              liveProgress: event,
              progressHistory: [
                ...(locked.run.progressHistory ?? []),
                event,
              ].slice(-100),
              progressEventIds: [...ids, eventId],
              heartbeatAt: now,
            })
            .where(eq(runTable.id, scope.public.runId));
        }
      }
      return true;
    });
    if (awaitingPhotoReview)
      return { reconciled: false as const, status: "running" as const };
  }
  // A Mail import has no explicit finish tool: once every admitted Email is
  // imported, linked, excluded or resolved unresolved with a recorded outcome,
  // Pi's settled submission completes it after auditing every batch. Each
  // unresolved Email is its own Work item, routed by its gap. Open findings or
  // an unresolved Email without an outcome stop it for review; researching
  // Emails mean the coordinator ended early.
  if (scope.public.purpose === "mail_import") {
    await auditAllImportBatches(db, {
      runId: input.runId,
      operationId: `${input.operationId}:required-audit`,
    });
    const settled = await withTransaction(db, async (tx) => {
      // The gate before the Run row lock; completing the Run dirties it.
      await (
        await import("~/server/kernel/api")
      ).enterHouseholdGate(databaseForTransaction(tx));
      const [locked] = await tx
        .select({
          status: runTable.status,
          generation: runTable.dispatchEventId,
        })
        .from(runTable)
        .where(eq(runTable.id, scope.public.runId))
        .for("no key update");
      if (
        locked?.status !== "running" ||
        locked.generation !== input.generation ||
        !(await staleRunStillEligible(
          tx,
          scope.public.runId,
          input.staleBefore,
        ))
      )
        return false;
      const settlement = await readMailRunSettlement(tx, scope.public.runId);
      if (!settlement) return null;
      if (settlement.unresolved.length || settlement.findings.length)
        return {
          unresolved: settlement.unresolved,
          findings: settlement.findings,
        };
      await completeSettledMailRun(tx, scope.public.runId);
      return { unresolved: [], findings: [] };
    });
    if (settled && !settled.unresolved.length && !settled.findings.length)
      return { reconciled: true as const, status: "completed" as const };
    if (settled) {
      await stopRunForReview(db, {
        runId: input.runId,
        operationId: input.operationId,
        kind: "unresolved_targets",
        dispatchEventId: input.generation,
        summary: unresolvedTargetsSummary(settled.unresolved, settled.findings),
        staleBefore: input.staleBefore,
      });
      const status = (await loadRunScope(db, input.runId)).public.status;
      return { reconciled: status === "needs_review", status };
    }
  }
  if (scope.public.purpose === "agent_work" && !input.staleBefore) {
    const { settleCohortReceipts } =
      await import("~/server/domains/run/operations/agent-work");
    await settleCohortReceipts(db, input.runId, true);
    if ((await loadRunScope(db, input.runId)).public.status === "completed")
      return { reconciled: true as const, status: "completed" as const };
  }
  await stopRunForReview(db, {
    runId: input.runId,
    operationId: input.operationId,
    kind:
      scope.public.purpose === "agent_work" ? "unresolved_targets" : "other",
    dispatchEventId: input.generation,
    summary:
      input.detail ??
      (scope.public.purpose === "agent_work"
        ? "Waiting for a verified outcome for the assigned gap"
        : "Coordinator ended without finishing the run"),
    staleBefore: input.staleBefore,
  });
  const settledStatus = (await loadRunScope(db, input.runId)).public.status;
  return {
    reconciled:
      settledStatus === "needs_review" || settledStatus === "completed",
    status: settledStatus,
  };
}

/** The existing two-hour backstop excludes Workflow sleeps and undispatched native uploads. */
function staleRunWhere(cutoff: Date) {
  const sessionCutoff = new Date(cutoff.getTime() + STALE_RUN_MS - 30 * 60_000);
  return and(
    eq(runTable.status, "running"),
    or(
      and(
        eq(runTable.purpose, runPurpose.enum.member_session),
        sql`NOT EXISTS (SELECT 1 FROM ${runOperation} WHERE ${runOperation.runId} = ${runTable.id} AND ${runOperation.kind} = 'member_session_assignment' AND ${eq(runOperation.state, importOperationStatusOut.shape.state.enum.started)} AND ${runOperation.updatedAt} >= ${sessionCutoff.toISOString()}::timestamp)`,
      ),
      and(
        ne(runTable.purpose, runPurpose.enum.member_session),
        lt(runTable.updatedAt, cutoff),
        sql`NOT EXISTS (SELECT 1 FROM ${runOperation} WHERE ${runOperation.runId} = ${runTable.id} AND ${runOperation.startedAt} >= ${cutoff.toISOString()}::timestamp)`,
        or(isNull(runTable.heartbeatAt), lt(runTable.heartbeatAt, cutoff)),
      ),
    ),
    // A prepared file import waits for its caller's resolutions. A gate refusal
    // leaves no commit row, so age alone cannot distinguish it from review.
    sql`NOT ${preparedImportWaitingSql({ id: outer(runTable.id), purpose: sql`${runTable.purpose}`, status: sql`${runTable.status}` })}`,
    notInArray(runTable.purpose, [...EXECUTED_RUN_PURPOSES]),
    or(
      ne(runTable.purpose, runPurpose.enum.photo_inventory),
      isNotNull(runTable.coordinatorStartedAt),
    ),
  );
}

/** A fresh statement after the Run lock sees activity committed while that lock waited. */
async function staleRunStillEligible(
  tx: DrizzleClient | DrizzleTransaction,
  runId: RunId,
  cutoff?: Date,
) {
  if (!cutoff) return true;
  const [current] = await tx
    .select({ id: runTable.id })
    .from(runTable)
    .where(and(eq(runTable.id, runId), staleRunWhere(cutoff)));
  return Boolean(current);
}

export function expireCohort(
  db: Database,
  runId: RunId,
  generation: string | null,
  now = new Date(),
) {
  return stopRunForReview(db, {
    runId,
    dispatchEventId: generation,
    expiredCohortAt: now,
    operationId: "cohort-time-limit",
    kind: "unresolved_targets",
    summary:
      "The cohort reached its one-hour lifetime before these assignments settled",
  });
}

/**
 * Activity is the newest of the Run row, its operations and progress reports.
 * Agent settlement retains its Mail/photo review behavior; other abandoned
 * Runs fail without requiring an agent session or removing committed writes.
 */
export async function expireStaleRuns(
  db: Database,
  now = new Date(),
  {
    exempt = [],
  }: {
    /** Runs holding or queued for a coordinator turn: alive however long. */
    exempt?: readonly string[];
  } = {},
) {
  const cutoff = new Date(now.getTime() - STALE_RUN_MS);
  const lifetime = and(
    eq(runTable.purpose, "agent_work"),
    inArray(runTable.status, [...ACTIVE_RUN_STATUSES]),
    lt(runTable.startedAt, new Date(now.getTime() - COHORT_LIFETIME_MS)),
  );
  const stale = await getDb(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      generation: runTable.dispatchEventId,
      agentSessionId: runTable.agentSessionId,
      pastLifetime: sql<boolean>`${lifetime}`,
    })
    .from(runTable)
    .where(
      or(
        lifetime,
        and(
          staleRunWhere(cutoff),
          exempt.length
            ? notInArray(
                runTable.id,
                exempt.map((id) => runEntityId.parse(id)),
              )
            : undefined,
        ),
      ),
    );
  let expired = 0;
  const failures: Array<{ runId: RunId; error: string }> = [];
  for (const run of stale) {
    try {
      if (run.pastLifetime) {
        if ((await expireCohort(db, run.id, run.generation, now)).findingId)
          expired++;
        continue;
      }
      const reconciled = run.agentSessionId
        ? (
            await reconcileSettledRun(db, {
              runId: run.id,
              operationId: `stale-run:${now.toISOString()}`,
              generation: run.generation,
              staleBefore: cutoff,
              detail: "No coordinator activity for two hours",
            })
          ).reconciled
        : await withTransactionDatabase(db, async (transactionDb) => {
            // The gate before the Run row lock; failing the Run dirties it.
            await (
              await import("~/server/kernel/api")
            ).enterHouseholdGate(transactionDb);
            const database = getDb(transactionDb);
            const [locked] = await database
              .select({ generation: runTable.dispatchEventId })
              .from(runTable)
              .where(eq(runTable.id, run.id))
              .for("no key update");
            if (!locked || locked.generation !== run.generation) return false;
            const eligible = await staleRunStillEligible(
              database,
              run.id,
              cutoff,
            );
            if (!eligible) return false;
            const detail =
              run.purpose === "member_session"
                ? "Member session assignments expired"
                : "No Run activity for two hours";
            const { failed } = await markRunFailed(transactionDb, {
              runId: run.id,
              failureCode: "agent_failed",
              dispatchEventId: run.generation,
              detail,
            });
            if (failed) await failOperationsForRun(database, run.id, detail);
            return failed;
          });
      if (reconciled) expired += 1;
    } catch (error) {
      failures.push({
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { expired, failures };
}

export async function auditImportBatch(
  db: Database,
  input: {
    runId: RunId;
    operationId: string;
    offset: number;
    /** A stop for review audits a paused run's writes before it ends. */
    allowPaused?: boolean;
  },
  assessor?: typeof import("~/server/domains/purchase-import/operations/agents/extract").auditPurchaseImportBatch,
) {
  // A member import has audit authority without a coordinator session.
  const runId = runEntityId.parse(input.runId);
  const [scope] = await getDb(db)
    .select({
      status: runTable.status,
      actorUserId: runTable.actorUserId,
      ledgerPartyId: ledgerParty.id,
    })
    .from(runTable)
    .innerJoin(
      ledgerParty,
      and(eq(ledgerParty.id, runTable.ledgerPartyId), notDeleted(ledgerParty)),
    )
    .where(and(eq(runTable.id, runId), notDeleted(runTable)))
    .limit(1);
  if (!scope?.actorUserId)
    throw new Error("Import run ownership is unavailable");
  if (
    !input.allowPaused ||
    !ACTIVE_RUN_STATUSES.some((status) => status === scope.status)
  )
    assertRunActive(scope.status);
  const renderedBatch = await loadPurchaseAuditBatch(
    db,
    runId,
    z.number().int().nonnegative().parse(input.offset),
  );
  if (renderedBatch.length === 0) return { findings: 0, nextOffset: null };
  const purchaseIds = renderedBatch.map(({ id }) => id);
  const writablePurchases = new Set(
    (
      await getDb(db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(
          and(
            inArray(
              purchase.id,
              purchaseIds.map((id) => parseEntityId("purchase", id)),
            ),
            purchaseImportJudgmentSql(sql`SELECT ${runId}::uuid`),
          ),
        )
    ).map((row) => row.id),
  );
  const auditBatch =
    assessor ??
    (await import("~/server/domains/purchase-import/operations/agents/extract"))
      .auditPurchaseImportBatch;
  const audit = await auditBatch({
    db,
    runId: input.runId,
    renderedBatch,
  });
  const actor = buildActorContext(scope.actorUserId, "mcp", {
    runId: runEntityId.parse(input.runId),
  });
  const batchExpenseIds = new Set(
    renderedBatch.flatMap((purchaseRow) =>
      purchaseRow.expenses.map((expenseRow) => expenseRow.id),
    ),
  );
  // An allocation never carries a Product (unpriced itemization keeps the
  // total there by design), so a relink onto one is a false finding that
  // would stop a finished Run for review.
  const allocationExpenseIds = new Set(
    renderedBatch.flatMap((purchaseRow) =>
      purchaseRow.expenses
        .filter((expenseRow) => expenseRow.lineBasis === "allocation")
        .map((expenseRow) => expenseRow.id),
    ),
  );
  let stored = 0;
  // Retry lineage admits inspection, never a fix on predecessor-only writes.
  const findings = audit.findings
    .filter((finding) =>
      purchaseIds.includes(purchaseId.parse(finding.targetPurchaseId)),
    )
    .map((finding) => {
      const fix = finding.proposedFix;
      const target = renderedBatch.find(
        (row) => row.id === finding.targetPurchaseId,
      );
      const matchesTarget =
        fix?.kind === "relink_product"
          ? target?.expenses.some((row) => row.id === fix.expenseId)
          : fix &&
            "purchaseId" in fix &&
            fix.purchaseId === finding.targetPurchaseId;
      return {
        ...finding,
        proposedFix:
          writablePurchases.has(finding.targetPurchaseId) && matchesTarget
            ? fix
            : null,
      };
    });
  for (const finding of findings) {
    const proposedFix = finding.proposedFix;
    const relinkExpenseId =
      proposedFix?.kind === "relink_product" ? proposedFix.expenseId : null;
    if (
      relinkExpenseId &&
      (!batchExpenseIds.has(parseEntityId("expense", relinkExpenseId)) ||
        allocationExpenseIds.has(parseEntityId("expense", relinkExpenseId)))
    )
      continue;
    const inserted = await publishRunFinding(db, {
      runId,
      ledgerPartyId: scope.ledgerPartyId,
      entityKind: relinkExpenseId ? "expense" : "purchase",
      entityId: relinkExpenseId ?? finding.targetPurchaseId,
      kind: finding.kind,
      summary: finding.summary,
      proposedFix,
      evidenceFingerprint: await sha256Hex(JSON.stringify(finding)),
      probability: finding.probability,
    });
    if (!inserted.created) continue;
    stored += 1;
    if (finding.probability >= 0.95 && proposedFix?.kind === "relink_product") {
      try {
        await resolveRunFinding(
          db,
          { id: inserted.id, action: "apply" },
          actor,
        );
      } catch (error) {
        const detail =
          error instanceof Error ? error.message : "Automated fix was refused";
        await updateRunFinding(db, inserted.id, {
          summary: `${finding.summary} Auto-fix refused: ${detail}`.slice(
            0,
            1_000,
          ),
          proposedFix: null,
        });
      }
    }
  }
  return {
    findings: stored,
    nextOffset: renderedBatch.length === 25 ? input.offset + 25 : null,
  };
}

/** Server-side finalization guard: every judgment write is audited in pages of 25. */
export async function auditAllImportBatches(
  db: Database,
  input: { runId: RunId; operationId: string; allowPaused?: boolean },
) {
  let offset = 0;
  let findings = 0;
  while (true) {
    const page = await auditImportBatch(db, {
      ...input,
      operationId: `${input.operationId}:${offset}`,
      offset,
    });
    findings += page.findings;
    if (page.nextOffset === null) return { findings };
    offset = page.nextOffset;
  }
}

async function stopRunForReviewOnce(
  db: Database,
  input: {
    runId: RunId;
    operationId: string;
    kind: string;
    summary: string;
    dispatchEventId?: string | null;
    staleBefore?: Date;
    expiredCohortAt?: Date;
  },
) {
  const scope = await loadRunScope(db, input.runId);
  const runId = runEntityId.parse(input.runId);
  const summary = z.string().trim().min(1).max(1_000).parse(input.summary);
  const kind = z
    .enum([
      "auth_required",
      "expected_order_not_found",
      "unclassified_vendor",
      "unresolved_targets",
      "other",
    ])
    .parse(input.kind);
  // A paused run (its browser stuck on one step) is stopped too: refusing it
  // once left an agent retrying the same step for hours.
  if (
    scope.public.status !== "needs_review" &&
    !ACTIVE_RUN_STATUSES.some((status) => status === scope.public.status)
  ) {
    if (input.expiredCohortAt) return { findingId: null };
    throw new Error(`Import run is fenced in status ${scope.public.status}`);
  }
  const cohort =
    scope.public.purpose === "agent_work" && kind === "unresolved_targets";
  // Audit before stopping when possible; a successor inspects matching
  // unaudited predecessor writes if this required audit fails.
  if (scope.public.purpose === "account_sync")
    await auditAllImportBatches(db, {
      runId: input.runId,
      operationId: `${input.operationId}:required-audit`,
      allowPaused: true,
    });
  const auditedAt = new Date();
  return withTransaction(db, async (tx) => {
    // The gate before the Run row lock; releasing its Emails dirties them.
    await (
      await import("~/server/kernel/api")
    ).enterHouseholdGate(databaseForTransaction(tx));
    const [current] = await tx
      .select({
        generation: runTable.dispatchEventId,
        startedAt: runTable.startedAt,
        status: runTable.status,
        failureCode: runTable.failureCode,
        purpose: runTable.purpose,
        input: runTable.input,
        progress: runTable.progressHistory,
      })
      .from(runTable)
      .where(eq(runTable.id, runId))
      .for("no key update");
    if (
      !current ||
      (input.expiredCohortAt &&
        (!cohort ||
          current.startedAt.getTime() + COHORT_LIFETIME_MS >
            input.expiredCohortAt.getTime() ||
          !ACTIVE_RUN_STATUSES.some((status) => status === current.status))) ||
      // A funding pause waits for the next AI window, whose resume continues
      // its pending targets; stopping it for review fenced it from both.
      (!input.expiredCohortAt &&
        current.status === "paused_auth" &&
        current.failureCode === "execution_limit") ||
      (current.status !== "needs_review" &&
        !ACTIVE_RUN_STATUSES.some((status) => status === current.status)) ||
      (input.dispatchEventId !== undefined &&
        current.generation !== input.dispatchEventId) ||
      !(await staleRunStillEligible(tx, runId, input.staleBefore))
    )
      return { findingId: null };
    if (cohort && current.status === "needs_review") return { findingId: null };
    let finding;
    let cohortSummary: string | undefined;
    if (cohort) {
      const receipt = await readOperation(tx, { runId, operationId: "cohort" });
      const metadata = z
        .object({
          workCause: z.string().optional(),
          cause: z.string(),
          work: z
            .array(
              z.object({
                record: z.string(),
                gap: z.string().optional(),
                fields: z.array(z.string()).optional(),
              }),
            )
            .default([]),
        })
        .parse(receipt?.result);
      const assignments = await tx
        .select({
          operationId: runOperation.operationId,
          result: runOperation.result,
          state: runOperation.state,
        })
        .from(runOperation)
        .where(
          and(
            eq(runOperation.runId, runId),
            eq(runOperation.kind, "member_session_assignment"),
          ),
        );
      const toolWaits = await tx
        .select({ result: runOperation.result })
        .from(runOperation)
        .where(
          and(
            eq(runOperation.runId, runId),
            sql`${runOperation.result} ? 'recordWait'`,
          ),
        )
        .orderBy(desc(runOperation.updatedAt));
      const waitReasons = toolWaits.flatMap(({ result }) => {
        const stored = z
          .object({
            recordWait: z.object({
              records: z.array(z.string()),
              reason: z.string(),
            }),
          })
          .safeParse(result);
        return stored.success ? [stored.data.recordWait] : [];
      });
      const remaining = assignments.filter((row) => row.state === "started");
      const settled = assignments.filter(
        (row) => row.state === "completed",
      ).length;
      cohortSummary = `${settled} settled, ${remaining.length} waiting on evidence. ${summary}`;
      for (const item of remaining) {
        const target = z
          .object({
            record: z.string(),
            entityId: z.uuid(),
            entityKind: z.string(),
          })
          .parse(item.result);
        const reported = current.progress?.find(
          (event) =>
            event.phase === "record_wait" &&
            event.currentItem === target.record,
        )?.detail;
        const offer = metadata.work.find(
          (item) => item.record === target.record,
        );
        const fields = offer?.fields?.join(", ");
        const reason =
          waitReasons.find((wait) => wait.records.includes(target.record))
            ?.reason ??
          reported ??
          (fields
            ? `Waiting for source evidence that establishes ${fields}.`
            : `Waiting for source evidence that proves a result for ${offer?.gap ?? metadata.cause}.`);
        await failOperation(
          tx,
          { runId, operationId: item.operationId },
          reason,
          {
            ...target,
            wait: { cause: metadata.workCause ?? metadata.cause, reason },
          },
        );
      }
    } else {
      finding = await publishRunFinding(tx, {
        runId,
        ledgerPartyId: scope.ledgerPartyId,
        entityKind: "run",
        entityId: runId,
        kind,
        summary,
        proposedFix: null,
        evidenceFingerprint: await sha256Hex(`${kind}:${summary}`),
      });
    }
    await tx
      .update(photoRunImage)
      .set({ state: "unresolved", outcome: null, updatedAt: new Date() })
      .where(
        and(
          eq(photoRunImage.runId, runId),
          inArray(photoRunImage.state, [
            "pending",
            "prepared",
            "needs_evidence",
          ]),
        ),
      );
    const [stopped] = await tx
      .update(runTable)
      .set({
        status: cohort ? "completed" : "needs_review",
        ...(cohortSummary && { dispatchError: cohortSummary }),
        auditedAt,
        endedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(runTable.id, runId),
          inArray(runTable.status, [...ACTIVE_RUN_STATUSES]),
        ),
      )
      .returning({ purpose: runTable.purpose, input: runTable.input });
    if (stopped) {
      await recordChange(tx, { kind: "source", categories: ["run"] });
      // An Email kept on the stopped Run reads its outcome from the Run's status.
      await (
        await import("~/server/kernel/api")
      ).emitWrites(databaseForTransaction(tx), {
        table: runTable,
        entity: "run",
        ids: [runId],
        columns: ["status", "endedAt"],
      });
    }
    // A Run without a roster (erased, or a legacy/manual Mail import) has no
    // Email to return, and stopping it for review must never fail on parsing one.
    if (current.purpose === "mail_import" && current.input !== null)
      await emitEmailRunAssignment(
        tx,
        (await releaseUnsettledMailRunSources(tx, runId)).map((row) => row.id),
      );
    if (cohort && stopped) {
      const { agentAdmissionPass } =
        await import("~/server/workflows/purchase-discovery-pass");
      await (
        await import("~/server/kernel/api")
      ).startPass(databaseForTransaction(tx), agentAdmissionPass);
    }
    return { findingId: finding?.open ? finding.id : null };
  });
}

/**
 * Settle a coordinator submission. A photo Run's lifecycle moves with it (review ready or stopped), so
 * its Live Activity is pushed after the commit.
 */
export async function reconcileSettledRun(
  ...args: Parameters<typeof reconcileSettledRunOnce>
): ReturnType<typeof reconcileSettledRunOnce> {
  const outcome = await reconcileSettledRunOnce(...args);
  const { advancePhotoRunQuietly } =
    await import("~/server/domains/photo-import/repo/run/lifecycle");
  await advancePhotoRunQuietly(args[0], args[1].runId);
  return outcome;
}

/**
 * Stop a Run for member review. A photo Run's lifecycle moves with it (review ready or stopped), so
 * its Live Activity is pushed after the commit.
 */
export async function stopRunForReview(
  ...args: Parameters<typeof stopRunForReviewOnce>
): ReturnType<typeof stopRunForReviewOnce> {
  const outcome = await stopRunForReviewOnce(...args);
  const { advancePhotoRunQuietly } =
    await import("~/server/domains/photo-import/repo/run/lifecycle");
  await advancePhotoRunQuietly(args[0], args[1].runId);
  return outcome;
}
