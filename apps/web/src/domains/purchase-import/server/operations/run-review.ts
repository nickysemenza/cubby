/**
 * Run settlement and stop-for-review.
 */
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { AgentFailureCode } from "@cubby/schemas/purchase-agent-services";
import { runPurpose } from "@cubby/schemas/purchase-import";
import {
  runProgressEvent,
  runProgressStamp,
  EXECUTED_RUN_PURPOSES,
} from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import {
  and,
  asc,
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

import { advancePhotoRunQuietly } from "~/domains/photo-import/server/repo/run/lifecycle";
import {
  hasPublicResearchResult,
  publicResearchProductId,
} from "~/domains/product/server/repo/public-product-research";
import { reconcileReleasedMail } from "~/domains/purchase-import/server/repo/mail-run-kernel";
import { releaseUnsettledMailRunSources } from "~/domains/purchase-import/server/repo/mail-run-membership";
import { repairLeftWork } from "~/domains/retailer-capture/server/repo/repair-writes";
import {
  loadRunScope,
  STALE_RUN_MS,
  markRunFailed,
} from "~/domains/run/server/repo/run-control";
import { preparedImportWaitingSql } from "~/domains/run/server/repo/run-execution";
import { failOperationsForRun } from "~/domains/run/server/repo/run-operation";
import { requestHostedTurnRetirement } from "~/domains/run/server/repo/run-work-retirement";
import { stopForFunding } from "~/server/ai/funding-wait";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { outer } from "~/server/db/helpers/related";
import {
  photoGroupProposal,
  run as runTable,
  runOperation,
  photoRunImage,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { memoryCheckpoint } from "~/server/observability/isolate-activity";

import {
  completeSettledMailRun,
  readMailRunSettlement,
  unresolvedTargetsSummary,
} from "../repo/mail-run-settlement";
import { loadBrowserRepair } from "./browser-repair-loader";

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
  const started = Date.now();
  const scope = await loadRunScope(db, input.runId);
  const loaded = Date.now();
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
        await reconcileReleasedMail(
          tx,
          scope.public.runId,
          await releaseUnsettledMailRunSources(tx, scope.public.runId),
        );
    });
  }
  if (scope.public.status !== "running")
    return { reconciled: false as const, status: scope.public.status };
  if (input.receivedEventIds && unreceivedWake(scope, input.receivedEventIds))
    return { reconciled: false as const, status: "running" as const };
  // The model failed after Pi saved something, perhaps before it did everything.
  const stoppedAfterSaving =
    scope.public.purpose === "purchase_repair" &&
    input.failure?.failureCode === "agent_transient" &&
    input.generation !== null &&
    (await repairLeftWork(db, scope.public.runId, input.generation, {
      asks: false,
    }));
  if (input.failure && (input.fundingUnavailable || !stoppedAfterSaving)) {
    // ADR 0027: with no funding the Run waits for the next window and keeps its
    // Emails. Failing would release them to a discovery pass that fails the same way.
    if (input.fundingUnavailable) {
      // The agent's last turn found no funding — an empty paid gateway or an
      // exhausted provider credit balance. The pause names that refusal.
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
    const status = failed
      ? "failed"
      : (await loadRunScope(db, input.runId)).public.status;
    return {
      reconciled: status === "failed" || status === "completed",
      status,
    };
  }
  if (scope.public.purpose === "purchase_repair") {
    const { closeOpenRepairWork, repairRunFinished } =
      await loadBrowserRepair();
    const outcome = await withTransaction(db, async (tx) => {
      const [locked] = await tx
        .select({
          status: runTable.status,
          generation: runTable.dispatchEventId,
          input: runTable.input,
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
        return null;
      const txDb = databaseForTransaction(tx);
      const publicResearch = publicResearchProductId(locked.input) !== null;
      const terminal =
        stoppedAfterSaving ||
        (input.staleBefore === undefined &&
          input.generation !== null &&
          (publicResearch
            ? await hasPublicResearchResult(
                tx,
                scope.public.runId,
                input.generation,
              )
            : await repairRunFinished(
                txDb,
                scope.public.runId,
                input.generation,
                {
                  stopped: input.detail !== undefined,
                },
              )));
      await closeOpenRepairWork(tx, scope.public.runId);
      if (terminal) {
        const now = new Date();
        await tx
          .update(runTable)
          .set({
            status: "completed",
            // On a completed repair this says that Pi stopped before it finished.
            dispatchError: input.failure?.detail ?? null,
            endedAt: now,
            updatedAt: now,
          })
          .where(eq(runTable.id, scope.public.runId));
        return "completed" as const;
      }
      const { failed } = await markRunFailed(txDb, {
        runId: scope.public.runId,
        failureCode: "agent_failed",
        dispatchEventId: input.generation,
        detail:
          input.detail ??
          (input.staleBefore !== undefined
            ? publicResearch
              ? "Public product research timed out"
              : "Browser investigation timed out without completing"
            : "Browser investigation ended without a terminal proposal"),
      });
      return failed ? ("failed" as const) : null;
    });
    if (outcome) {
      return { reconciled: true as const, status: outcome };
    }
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
  // Pi's settled submission completes it. Each unresolved Email is its own
  // Work item, routed by its gap. Open findings or an unresolved Email without
  // an outcome stop it for review; researching Emails mean the coordinator
  // ended early.
  if (scope.public.purpose === "mail_import") {
    const requested = Date.now();
    let lockedAt = requested;
    let readAt = requested;
    let completedAt = requested;
    const settled = await withTransaction(db, async (tx) => {
      const [locked] = await tx
        .select({
          status: runTable.status,
          generation: runTable.dispatchEventId,
          input: runTable.input,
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
      lockedAt = Date.now();
      const settlement = await readMailRunSettlement(tx, scope.public.runId);
      readAt = Date.now();
      if (!settlement) return null;
      if (settlement.unresolved.length || settlement.findings.length)
        return {
          unresolved: settlement.unresolved,
          findings: settlement.findings,
        };
      await completeSettledMailRun(tx, scope.public.runId);
      completedAt = Date.now();
      return { unresolved: [], findings: [] };
    });
    if (settled && !settled.unresolved.length && !settled.findings.length) {
      const finished = Date.now();
      memoryCheckpoint(
        "mail.settle",
        {
          scopeMs: loaded - started,
          preflightMs: requested - loaded,
          lockAndEligibilityMs: lockedAt - requested,
          outcomesMs: readAt - lockedAt,
          completeMs: completedAt - readAt,
          releaseMs: finished - completedAt,
          elapsedMs: finished - started,
        },
        input.runId,
      );
      return { reconciled: true as const, status: "completed" as const };
    }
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
  await stopRunForReview(db, {
    runId: input.runId,
    operationId: input.operationId,
    kind: "other",
    dispatchEventId: input.generation,
    summary: input.detail ?? "Coordinator ended without finishing the run",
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
  return and(
    eq(runTable.status, "running"),
    lt(runTable.updatedAt, cutoff),
    sql`NOT EXISTS (SELECT 1 FROM ${runOperation} WHERE ${runOperation.runId} = ${runTable.id} AND ${runOperation.startedAt} >= ${cutoff.toISOString()}::timestamp)`,
    or(isNull(runTable.heartbeatAt), lt(runTable.heartbeatAt, cutoff)),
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

const EXPIRE_STALE_RUNS_LIMIT = 25;

export type ExpireStaleRunsCursor = {
  updatedAt: string;
  id: string;
};

/**
 * Bounded page of stale-Run expiry. Activity is the newest of the Run row, its
 * operations and progress reports. Agent settlement retains its Mail/photo
 * review behavior; other abandoned Runs fail without requiring an agent session
 * or removing committed writes.
 */
export async function expireStaleRunsPage(
  db: Database,
  now = new Date(),
  {
    exempt = [],
    limit = EXPIRE_STALE_RUNS_LIMIT,
    after = null,
  }: {
    /** Runs holding or queued for a coordinator turn: alive however long. */
    exempt?: readonly string[];
    limit?: number;
    after?: ExpireStaleRunsCursor | null;
  } = {},
) {
  const cutoff = new Date(now.getTime() - STALE_RUN_MS);
  const staleRows = await getDb(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      generation: runTable.dispatchEventId,
      agentSessionId: runTable.agentSessionId,
      updatedAt: sql<string>`${runTable.updatedAt}::text`,
    })
    .from(runTable)
    .where(
      and(
        staleRunWhere(cutoff),
        exempt.length
          ? notInArray(
              runTable.id,
              exempt.map((id) => runEntityId.parse(id)),
            )
          : undefined,
        after
          ? sql`(${runTable.updatedAt}, ${runTable.id}) > (${after.updatedAt}::timestamp, ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(runTable.updatedAt), asc(runTable.id))
    .limit(limit + 1);
  const more = staleRows.length > limit;
  const stale = more ? staleRows.slice(0, limit) : staleRows;
  let expired = 0;
  const gateBusy = false;
  let lastCompleted: ExpireStaleRunsCursor | null = after;
  const failures: Array<{ runId: RunId; error: string }> = [];
  for (const run of stale) {
    try {
      let reconciled = false;
      if (run.agentSessionId) {
        const result = await reconcileSettledRun(db, {
          runId: run.id,
          operationId: `stale-run:${now.toISOString()}`,
          generation: run.generation,
          staleBefore: cutoff,
          detail: "No coordinator activity for two hours",
        });
        reconciled = result.reconciled;
      } else {
        reconciled = await withTransactionDatabase(
          db,
          async (transactionDb) => {
            const database = getDb(transactionDb);
            const [locked] = await database
              .select({
                generation: runTable.dispatchEventId,
              })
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
            const detail = "No Run activity for two hours";
            const { failed } = await markRunFailed(transactionDb, {
              runId: run.id,
              failureCode: "agent_failed",
              dispatchEventId: run.generation,
              detail,
            });
            if (failed) {
              await failOperationsForRun(database, run.id, detail);
            }
            return failed;
          },
        );
      }
      if (reconciled) expired += 1;
      lastCompleted = { updatedAt: run.updatedAt, id: run.id };
    } catch (error) {
      failures.push({
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
      lastCompleted = { updatedAt: run.updatedAt, id: run.id };
    }
  }
  const last = stale.at(-1);
  return {
    expired,
    failures,
    gateBusy,
    more: gateBusy || more,
    nextAfter: gateBusy
      ? lastCompleted
      : more && last
        ? { updatedAt: last.updatedAt, id: last.id }
        : null,
  };
}

/**
 * Activity is the newest of the Run row, its operations and progress reports.
 * Agent settlement retains its Mail/photo review behavior; other abandoned
 * Runs fail without requiring an agent session or removing committed writes.
 */
export async function expireStaleRuns(
  db: Database,
  now = new Date(),
  options: {
    /** Runs holding or queued for a coordinator turn: alive however long. */
    exempt?: readonly string[];
    limit?: number;
  } = {},
) {
  const { expired, failures } = await expireStaleRunsPage(db, now, options);
  return { expired, failures };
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
  },
) {
  const scope = await loadRunScope(db, input.runId);
  const runId = runEntityId.parse(input.runId);
  const summary = z.string().trim().min(1).max(1_000).parse(input.summary);
  z.enum([
    "auth_required",
    "expected_order_not_found",
    "unclassified_vendor",
    "unresolved_targets",
    "other",
  ]).parse(input.kind);
  // A paused run (its browser stuck on one step) is stopped too: refusing it
  // once left an agent retrying the same step for hours.
  if (
    scope.public.status !== "needs_review" &&
    !ACTIVE_RUN_STATUSES.some((status) => status === scope.public.status)
  ) {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Import run is fenced in status ${scope.public.status}`,
    );
  }
  const auditedAt = new Date();
  return withTransaction(db, async (tx) => {
    const [current] = await tx
      .select({
        generation: runTable.dispatchEventId,
        status: runTable.status,
        failureCode: runTable.failureCode,
        purpose: runTable.purpose,
        input: runTable.input,
      })
      .from(runTable)
      .where(eq(runTable.id, runId))
      .for("no key update");
    if (
      !current ||
      // A funding pause waits for the next AI window, whose resume continues
      // its pending targets; stopping it for review fenced it from both.
      (current.status === "paused_auth" &&
        current.failureCode === "execution_limit") ||
      (current.status !== "needs_review" &&
        !ACTIVE_RUN_STATUSES.some((status) => status === current.status)) ||
      (input.dispatchEventId !== undefined &&
        current.generation !== input.dispatchEventId) ||
      !(await staleRunStillEligible(tx, runId, input.staleBefore))
    )
      return { stopped: false };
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
        status: "needs_review",
        dispatchError: summary,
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
      await requestHostedTurnRetirement(databaseForTransaction(tx));
      await recordChange(tx, { kind: "source", categories: ["run"] });
    }
    // A Run without a roster (erased, or a legacy/manual Mail import) has no
    // Email to return, and stopping it for review must never fail on parsing one.
    if (current.purpose === "mail_import" && current.input !== null)
      await reconcileReleasedMail(
        tx,
        runId,
        await releaseUnsettledMailRunSources(tx, runId),
      );
    return { stopped: !!stopped };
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
  await advancePhotoRunQuietly(args[0], args[1].runId);
  return outcome;
}
