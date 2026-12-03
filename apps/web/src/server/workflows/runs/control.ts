import { MEMBER_CANCELLED_AI_WORK } from "@cubby/schemas/ai-evaluation";
import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode, type RunId } from "@cubby/schemas/identifiers";
import { expectedPaidOffer } from "@cubby/schemas/mail-import-settings";
import {
  mailboxDiscoveryInput,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  MAIL_DISCOVERY_CONNECTION_FAILED,
} from "@cubby/schemas/mailbox-research";
import {
  type RunControlAction,
  type ExecutedRunPurpose,
} from "@cubby/schemas/run-fields";
import { runStepState } from "@cubby/schemas/run-step";
import { and, eq, inArray, or, sql } from "drizzle-orm";

import { grantPaid } from "~/server/ai/funding-wait";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { outer, related } from "~/server/db/helpers/related";
import { ledgerParty, runStep, run as runTable } from "~/server/db/schema";
import { lockMailDiscoveryRunAdmission } from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import { workflowRunControlledBy } from "~/server/domains/run/repo/control-scope";
import { confirmOfferedPrice } from "~/server/domains/run/repo/paid-send";
import { wakeNextScheduledSweep } from "~/server/domains/run/repo/run-step";
import { reopenRunStep } from "~/server/domains/run/repo/run-step";
import { runControlRefusal } from "~/server/domains/run/run-control-rules";
import { createAppError } from "~/server/errors/app-error";

import {
  announceMailDiscoveryVacancy,
  launchWorkflowRun,
  recordRunProgress,
} from "./lifecycle";
import { cancelRunPass } from "./run-pass";

/**
 * `run.control` stops or retries the Run's Pass and its child demand.
 * Domain progress and receipts survive an explicit retry.
 * Only the member whose mailbox or search it is may control it.
 */
export async function controlWorkflowRun(
  db: Database,
  actor: ActorContext,
  input: {
    runPublicId: string;
    action: RunControlAction;
    paidOverBudgetUsd?: number;
    expectedPaidOffer?: string;
  },
  purpose: ExecutedRunPurpose,
): Promise<void> {
  const database = getDb(db);
  const [row] = await database
    .select({
      id: runTable.id,
      shortcode: runTable.shortcode,
      status: runTable.status,
      failureCode: runTable.failureCode,
      dispatchError: runTable.dispatchError,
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
    expectedPaidOffer.safeParse(row.dispatchError).success &&
    (input.action === "resume" || input.action === "retry")
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Confirm the quoted price before resuming this work.",
    );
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
  if (input.action === "pause") {
    await withTransactionDatabase(db, async (tx) => {
      await getDb(tx)
        .update(runTable)
        .set({ status: "paused" })
        .where(eq(runTable.id, row.id));
      await cancelRunPass(tx, row.id);
      if (purpose === "sweep") await wakeNextScheduledSweep(tx, row.id);
    });
    return;
  }
  if (purpose === "ai_refresh")
    throw new Error("This Run has no current fields scope to resume");
  if (input.action === "run_now_paid") {
    // Every background frontier Workflow shares funding admission. Discovery
    // grants also cover its child imports; unrelated auth pauses stay blocked.
    if (row.status !== "paused_auth" || row.failureCode !== "execution_limit")
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        `Only a funding-paused Run can run now with paid models (${purpose}, ${row.status}, ${row.failureCode})`,
      );
    await withTransactionDatabase(db, async (tx) => {
      if (purpose === "mail_discovery")
        await lockMailDiscoveryRunAdmission(tx, row.id);
      const [locked] = await getDb(tx)
        .select({ dispatchError: runTable.dispatchError })
        .from(runTable)
        .where(
          and(
            eq(runTable.id, row.id),
            eq(runTable.status, "paused_auth"),
            eq(runTable.failureCode, "execution_limit"),
          ),
        )
        .for("no key update");
      if (!locked)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "This Run is no longer waiting for funding.",
        );
      const exact = await confirmOfferedPrice(
        tx,
        row.id,
        locked.dispatchError,
        input,
        actor,
      );
      if (!exact) await grantPaid(tx, actor, row.id, input.paidOverBudgetUsd);
      await launchWorkflowRun(tx, {
        runId: row.id,
        purpose,
        memberRequested: true,
      });
    });
    return;
  }
  if (input.action === "resume") {
    await launchWorkflowRun(db, {
      runId: row.id,
      purpose,
      memberRequested: true,
    });
    return;
  }
  if (input.action === "retry") {
    const stoppedSteps =
      row.failureCode === "user_cancelled"
        ? await database
            .select({ key: runStep.key })
            .from(runStep)
            .where(
              and(
                eq(runStep.runId, row.id),
                eq(runStep.state, runStepState.enum.failed),
                eq(runStep.pausedReason, MEMBER_CANCELLED_AI_WORK),
              ),
            )
        : [];
    // The relaunch below revives again inside its transaction and wakes there.
    await (
      await import("~/server/kernel/api")
    ).retryRunAsks(db, row.id, { wake: false });
    if (row.failureCode === "user_cancelled") {
      // Re-admitted items still need their interrupted evaluate step to wait for them.
      for (const step of stoppedSteps)
        await reopenRunStep(db, row.id, step.key);
    }
    await launchWorkflowRun(db, {
      runId: row.id,
      purpose,
      memberRequested: true,
    });
    return;
  }
  if (input.action !== "cancel")
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      `A ${purpose} Run supports cancel and retry only`,
    );
  if (
    !["running", "paused", "paused_auth"].includes(row.status) &&
    !(
      purpose === "mail_discovery" &&
      row.status === "failed" &&
      row.failureCode === MAIL_DISCOVERY_CONNECTION_FAILED
    )
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Only active work can be cancelled (${row.status})`,
    );
  await withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: runTable,
      entity: "run",
      ids: [row.id],
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run row, the order a kernel apply takes.
    await kernel.lockWrites(tx, write);
    const [cancelled] = await database
      .update(runTable)
      .set({
        status: "failed",
        endedAt: new Date(),
        failureCode: "user_cancelled",
        dispatchError: MEMBER_CANCELLED_AI_WORK,
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || '{"phase":"failed"}'::jsonb`,
      })
      .where(
        and(
          eq(runTable.id, row.id),
          or(
            inArray(runTable.status, ["running", "paused", "paused_auth"]),
            purpose === "mail_discovery"
              ? and(
                  eq(runTable.status, "failed"),
                  eq(runTable.failureCode, MAIL_DISCOVERY_CONNECTION_FAILED),
                )
              : undefined,
          ),
        ),
      )
      .returning({ id: runTable.id });
    if (!cancelled)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The Run finished before it was cancelled",
      );
    await kernel.emitWrites(tx, write);
    await cancelRunPass(tx, row.id);
    if (purpose === "mail_discovery") {
      const { mailboxDiscoveryPass } =
        await import("~/server/workflows/purchase-discovery-pass");
      await kernel.cancelWork(tx, {
        table: "Pass",
        name: mailboxDiscoveryPass.name,
        key: row.id,
      });
    }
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
    await kernel.cancelRunAsks(tx, row.id);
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
 * as a member request: it runs now when a slot is free, otherwise the
 * current owner yields to it at its next page boundary
 * (`mailDiscoveryShouldYield`). Control of the live Run and mailbox is
 * rechecked under the mailbox admission lock. Funding is unchanged: a paid
 * grant stays `discoverMail paidAllowed` or `run_now_paid`. Run-delegated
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
    const [
      {
        lockMailDiscoveryRunAdmission,
        mailDiscoveryLineFront,
        retainedMailDiscoveryScope,
      },
      { listMemberMailboxes },
    ] = await Promise.all([
      import("~/server/domains/purchase-import/repo/gmail/discovery-admission"),
      import("~/server/domains/purchase-import/repo/gmail/targets"),
    ]);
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
    };
    await getDb(tx)
      .update(runTable)
      .set({
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || ${JSON.stringify(promotion)}::jsonb`,
      })
      .where(eq(runTable.id, target.id));
    // A member launch admits the recovery waiter now when a slot is free and
    // promotes its Pass past the routine window; it keeps the request time.
    await launchWorkflowRun(tx, {
      runId: target.id,
      purpose: "mail_discovery",
      memberRequested: true,
    });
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
  return (await import("~/server/kernel/api")).cancelRunAsks(db, runId);
}
