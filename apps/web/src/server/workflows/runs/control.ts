import { MEMBER_CANCELLED_AI_WORK } from "@cubby/schemas/ai-evaluation";
import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import {
  type RunControlAction,
  type ExecutedRunPurpose,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import { runStepState } from "@cubby/schemas/run-step";
import { and, eq, inArray, sql } from "drizzle-orm";

import { getShopAccountNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { outer, related } from "~/server/db/helpers/related";
import { ledgerParty, runStep, run as runTable } from "~/server/db/schema";
import {
  lockMailDiscoveryRunAdmission,
  mailDiscoveryLineFront,
  retainedMailDiscoveryScope,
} from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import { listMemberMailboxes } from "~/server/domains/purchase-import/repo/gmail/targets";
import { workflowRunControlledBy } from "~/server/domains/run/repo/control-scope";
import { wakeNextScheduledSweep } from "~/server/domains/run/repo/run-step";
import { reopenRunStep } from "~/server/domains/run/repo/run-step";
import { runControlRefusal } from "~/server/domains/run/run-control-rules";
import { createAppError } from "~/server/errors/app-error";
import { cancelRunAsks, lockWrites, changed } from "~/server/kernel/api";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import { retryDoCall } from "~/server/lib/do-retry";
import {
  getHouseholdMachineryStub,
  getProviderGateStub,
  getRunStub,
  hasRunActorBinding,
  isRunActorHostedPurpose,
} from "~/server/machinery/client";

import {
  announceMailDiscoveryVacancy,
  launchWorkflowRun,
  recordRunProgress,
} from "./lifecycle";

/**
 * Notify a hosted Run actor and clear any parked provider/shop waiters after
 * the Neon pause or cancellation commits. A cancellation also settles the
 * Run's HouseholdMachinery summary, since a missing or emptied actor never
 * lands its own `finishRun` and would otherwise read as live work.
 */
export async function stopHostedRunWork(
  tx: Database,
  owner: {
    id: RunId;
    shortcode: string | null;
    purpose: RunPurpose;
    commitSeq: number | null;
    actorUserId: string | null;
    ledgerPartyId: string | null;
  },
  action:
    | { kind: "pause"; reason: string }
    | { kind: "cancel"; generation?: number; reason: string },
): Promise<void> {
  const forwardToActor =
    hasRunActorBinding() &&
    (isRunActorHostedPurpose(owner.purpose) || owner.commitSeq !== null);
  await runAfterCommit(tx, async () => {
    if (forwardToActor) {
      const stub = getRunStub(owner.id);
      if (stub) {
        await retryDoCall(
          () =>
            action.kind === "pause"
              ? stub.pause(action.reason)
              : stub.cancel({
                  generation: action.generation,
                  reason: action.reason,
                }),
          { maxAttempts: 2 },
        ).catch(() => {
          // SILENT: RunDO stop signal is best-effort; alarm sees Neon status.
        });
      }
    }
    if (
      (owner.purpose === "mail_discovery" ||
        owner.purpose === "mail_reclassify") &&
      owner.actorUserId
    ) {
      const gate = getProviderGateStub(`gmail:${owner.actorUserId}`);
      if (gate) {
        await gate.cancelWaiter(owner.id).catch(() => {
          // SILENT: Gate waiter cleanup is best-effort.
        });
      }
    }
    if (owner.purpose === "shop_sync" && owner.ledgerPartyId) {
      await getShopAccountNamespace()
        ?.getByName(owner.ledgerPartyId)
        .cancelPendingFetch(owner.id)
        .catch(() => {
          // SILENT: DO cleanup is best-effort; an alarm wake sees the stopped Run.
        });
    }
    if (forwardToActor && action.kind === "cancel") {
      const machinery = getHouseholdMachineryStub();
      const now = new Date().toISOString();
      await machinery
        ?.finishRun({
          runId: owner.id,
          shortcode: owner.shortcode,
          purpose: owner.purpose,
          status: "cancelled",
          waitingCause: null,
          waitingGateKey: null,
          waitingDetail: null,
          retryAt: null,
          yieldedToDaylight: false,
          updatedAt: now,
          finishedAt: now,
        })
        .catch(() => {
          // SILENT: Best-effort; the watchdog prunes a summary whose actor is gone.
        });
    }
  });
}

/**
 * `run.control` stops or retries the Run and its child demand.
 * Domain progress and receipts survive an explicit retry.
 * Only the member whose mailbox or search it is may control it.
 */
export async function controlWorkflowRun(
  db: Database,
  actor: ActorContext,
  input: {
    runPublicId: string;
    action: RunControlAction;
  },
  purpose: ExecutedRunPurpose,
): Promise<void> {
  const database = getDb(db);
  const [row] = await database
    .select({
      id: runTable.id,
      shortcode: runTable.shortcode,
      status: runTable.status,
      commitSeq: runTable.commitSeq,
      input: runTable.input,
      failureCode: runTable.failureCode,
      actorUserId: runTable.actorUserId,
      ledgerPartyId: runTable.ledgerPartyId,
      controlled: workflowRunControlledBy(
        runTable.actorUserId,
        ledgerParty.userId,
        actor.userId,
      ),
      attempt: sql<number>`coalesce((${runTable.progress}->>'attempt')::int, 0)`,
    })
    .from(runTable)
    .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
    .where(eq(runTable.shortcode, runShortcode.parse(input.runPublicId)))
    .limit(1);
  if (!row) throw createAppError("RUN_NOT_FOUND", "Run was not found");
  if (!row.controlled)
    throw new Error("Only the member this Run belongs to can control it");
  if (
    input.action === "pause" ||
    input.action === "resume" ||
    input.action === "retry"
  ) {
    const refusal = runControlRefusal(input.action, {
      purpose,
      status: row.status,
      failureCode: row.failureCode,
      hasSuccessor: false,
    });
    if (refusal) throw createAppError("RUN_CONTROL_REFUSED", refusal);
  }
  if (
    purpose === "mail_discovery" &&
    (input.action === "retry" || input.action === "resume") &&
    row.input === null
  ) {
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This older mail discovery Run's input was retired after 30 days and cannot be retried in place. Start a new Gmail sync instead.",
    );
  }
  if (input.action === "pause") {
    await withTransactionDatabase(db, async (tx) => {
      await getDb(tx)
        .update(runTable)
        .set({ status: "paused" })
        .where(eq(runTable.id, row.id));
      await stopHostedRunWork(
        tx,
        {
          id: row.id,
          shortcode: row.shortcode,
          purpose,
          commitSeq: row.commitSeq,
          actorUserId: row.actorUserId,
          ledgerPartyId: row.ledgerPartyId,
        },
        { kind: "pause", reason: "member_paused" },
      );
      if (purpose === "sweep") await wakeNextScheduledSweep(tx, row.id);
    });
    return;
  }
  if (purpose === "ai_refresh")
    throw new Error("This Run has no current fields scope to resume");
  if (input.action === "resume") {
    await launchWorkflowRun(db, {
      runId: row.id,
      purpose,
      memberRequested: true,
    });
    return;
  }
  if (input.action === "retry") {
    // Relaunch, Ask revival (inside `launchWorkflowRun`), and step reopening
    // commit in one transaction so a failed relaunch never leaves orphaned live Asks.
    await withTransactionDatabase(db, async (tx) => {
      await launchWorkflowRun(tx, {
        runId: row.id,
        purpose,
        memberRequested: true,
      });
      if (row.failureCode === "user_cancelled") {
        const stoppedSteps = await getDb(tx)
          .select({ key: runStep.key })
          .from(runStep)
          .where(
            and(
              eq(runStep.runId, row.id),
              eq(runStep.state, runStepState.enum.failed),
              eq(runStep.pausedReason, MEMBER_CANCELLED_AI_WORK),
            ),
          );
        // Re-admitted items still need their interrupted evaluate step to wait for them.
        for (const step of stoppedSteps)
          await reopenRunStep(tx, row.id, step.key);
      }
    });
    return;
  }
  if (input.action !== "cancel")
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      `A ${purpose} Run supports cancel and retry only`,
    );
  if (!["running", "paused", "paused_auth"].includes(row.status))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Only active work can be cancelled (${row.status})`,
    );
  await withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    const write = {
      table: runTable,
      entity: "run",
      ids: [row.id],
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run row, the order a kernel apply takes.
    await lockWrites(tx, write);
    const [cancelled] = await database
      .update(runTable)
      .set({
        status: "failed",
        endedAt: new Date(),
        failureCode: "user_cancelled",
        dispatchError: MEMBER_CANCELLED_AI_WORK,
        progress:
          purpose === "mail_reclassify"
            ? runTable.progress
            : sql`coalesce(${runTable.progress}, '{}'::jsonb) || '{"phase":"failed"}'::jsonb`,
      })
      .where(
        and(
          eq(runTable.id, row.id),
          inArray(runTable.status, ["running", "paused", "paused_auth"]),
        ),
      )
      .returning({ id: runTable.id });
    if (!cancelled)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The Run finished before it was cancelled",
      );
    await changed(tx, write);
    await stopHostedRunWork(
      tx,
      {
        id: row.id,
        shortcode: row.shortcode,
        purpose,
        commitSeq: row.commitSeq,
        actorUserId: row.actorUserId,
        ledgerPartyId: row.ledgerPartyId,
      },
      {
        kind: "cancel",
        generation: row.attempt > 0 ? row.attempt : undefined,
        reason: "member_cancelled",
      },
    );
    if (purpose === "sweep") await wakeNextScheduledSweep(tx, row.id);
    // Cancellation ends execution, without inventing item failures or losing its retry cursor.
    await database
      .update(runStep)
      .set({
        state: runStepState.enum.failed,
        endedAt: new Date(),
        pausedReason: MEMBER_CANCELLED_AI_WORK,
        pausedUntil: null,
      })
      .where(
        and(
          eq(runStep.runId, row.id),
          eq(runStep.state, runStepState.enum.running),
        ),
      );
    await cancelRunAsks(tx, row.id);
    // A cancelled discovery frees its slot or its place in line, either of
    // which can admit a waiter; announced under the admission lock after
    // commit, since the gate is this transaction's first lock.
    if (purpose === "mail_discovery")
      await announceMailDiscoveryVacancy(tx, row.id);
  });
  await recordRunProgress(db, row.id, "cancelled", MEMBER_CANCELLED_AI_WORK, {
    attempt: row.attempt,
    sequence: Number.MAX_SAFE_INTEGER,
  });
}

/**
 * A member moves one queued Mail discovery Run of their own mailbox to the
 * front of that mailbox's admission line as recovery work, then launches it
 * as a member request: it runs now when the mailbox is free, otherwise it is
 * admitted first when the current Run finishes. Control of the live Run and
 * mailbox is rechecked under the mailbox admission lock. Run-delegated
 * callers are refused, and no Run manifest lists this operation.
 */
export async function promoteMailDiscovery(
  db: Database,
  actor: ActorContext,
  input: { runPublicId: string; ledgerPartyId: string },
): Promise<{ status: string; failureCode: string | null }> {
  if (actor.runId)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must promote Mail discovery.",
    );
  const [target] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.shortcode, runShortcode.parse(input.runPublicId)))
    .limit(1);
  if (!target) throw createAppError("RUN_NOT_FOUND", "Run was not found");
  return withTransactionDatabase(db, async (tx) => {
    const refuse = (reason: string) =>
      createAppError("RUN_CONTROL_REFUSED", reason);
    const mailbox = await lockMailDiscoveryRunAdmission(tx, target.id);
    if (!mailbox) throw refuse("Only a Mail discovery Run can be promoted");
    const [row] = await getDb(tx)
      .select({
        ledgerPartyId: runTable.ledgerPartyId,
        input: runTable.input,
        progress: runTable.progress,
        status: runTable.status,
        failureCode: runTable.failureCode,
        deletedAt: runTable.deletedAt,
        retiredAt: runTable.retiredAt,
        controlled: workflowRunControlledBy(
          runTable.actorUserId,
          ledgerParty.userId,
          actor.userId,
        ),
        hasSuccessor: related(runTable, (next) =>
          eq(next.predecessorRunId, outer(runTable.id)),
        ).exists(),
      })
      .from(runTable)
      .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
      .where(eq(runTable.id, target.id))
      .for("update", { of: runTable });
    if (!row) throw createAppError("RUN_NOT_FOUND", "Run was not found");
    const memberMailbox = (await listMemberMailboxes(tx)).some(
      (connected) =>
        connected.userId === actor.userId &&
        connected.ledgerPartyId === input.ledgerPartyId &&
        connected.mailboxId === mailbox.mailboxId,
    );
    if (
      !row.controlled ||
      row.ledgerPartyId !== input.ledgerPartyId ||
      mailbox.ledgerPartyId !== input.ledgerPartyId ||
      !memberMailbox
    )
      throw new Error(
        "Only the member whose connected mailbox this is can promote its discovery",
      );
    if (mailboxDiscoveryInput.parse(row.input).mailboxId !== mailbox.mailboxId)
      throw new Error("Mail discovery admission identity changed");
    if (
      row.deletedAt ||
      row.retiredAt ||
      row.hasSuccessor ||
      row.status !== "paused" ||
      row.failureCode !== MAIL_DISCOVERY_ADMISSION_WAIT
    )
      throw refuse(
        `Only discovery waiting for mailbox admission can be promoted (${row.status}, ${row.failureCode})`,
      );
    const promotion = {
      discoveryScope: retainedMailDiscoveryScope(row),
      admissionClass: "recovery",
      admissionRequestedAt: await mailDiscoveryLineFront(tx, {
        ...mailbox,
        runId: target.id,
      }),
      [PASS_MEMBER_KEY]: new Date().toISOString(),
    };
    await getDb(tx)
      .update(runTable)
      .set({
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || ${JSON.stringify(promotion)}::jsonb`,
      })
      .where(eq(runTable.id, target.id));
    // A member launch admits the recovery waiter now when a slot is free and
    // promotes its RunDO host past the routine window; it keeps the request time.
    const launched = await launchWorkflowRun(tx, {
      runId: target.id,
      purpose: "mail_discovery",
      memberRequested: true,
    });
    if (hasRunActorBinding()) {
      await runAfterCommit(tx, async () => {
        const stub = getRunStub(target.id);
        if (!stub) return;
        await retryDoCall(() => stub.promote(launched.attempt), {
          maxAttempts: 2,
        }).catch(() => {
          // SILENT: launchWorkflowRun already resumed the RunDO with memberRequested=true.
        });
      });
    }
    const [after] = await getDb(tx)
      .select({ status: runTable.status, failureCode: runTable.failureCode })
      .from(runTable)
      .where(eq(runTable.id, target.id));
    return after!;
  });
}

/** Withdraw this Run's demand without discarding shared paid Answers. */
export async function cancelRunAiWork(
  db: Database,
  runId: RunId,
  _reason: string,
) {
  return cancelRunAsks(db, runId);
}
