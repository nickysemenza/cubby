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

import { launchNextControlledMailImport } from "~/domains/purchase-import/server/operations/gmail/controlled-import";
import {
  lockMailDiscoveryRunAdmission,
  mailDiscoveryLineFront,
  retainedMailDiscoveryScope,
} from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { listMemberMailboxes } from "~/domains/purchase-import/server/repo/gmail/targets";
import { workflowRunControlledBy } from "~/domains/run/server/repo/control-scope";
import { wakeNextScheduledSweep } from "~/domains/run/server/repo/run-step";
import { reopenRunStep } from "~/domains/run/server/repo/run-step";
import { queueRunSummary } from "~/domains/run/server/repo/run-summary-job";
import { PASS_MEMBER_KEY } from "~/domains/run/server/repo/run-timing";
import { runControlRefusal } from "~/domains/run/server/run-control-rules";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { outer, related } from "~/server/db/helpers/related";
import { ledgerParty, runStep, run as runTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { parseInput } from "~/server/errors/parse-input";
import { externalAccountStub } from "~/server/generic/external-account/client";
import { hostedRunStepPurposeSchema } from "~/server/worker/background-jobs";

import { launchWorkflowRun, recordRunProgress } from "./lifecycle";

/**
 * Clean up parked Shop account fetches after a Postgres pause or cancellation
 * commits. Postgres `Run.status` fences subsequent `BACKGROUND_QUEUE` jobs directly.
 */
export async function stopHostedRunWork(
  tx: Database,
  owner: {
    id: RunId;
    purpose: RunPurpose;
    ledgerPartyId: string | null;
  },
): Promise<void> {
  if (owner.purpose !== "shop_sync" || !owner.ledgerPartyId) return;
  const ledgerPartyId = owner.ledgerPartyId;
  await runAfterCommit(tx, async () => {
    await externalAccountStub("shop", ledgerPartyId)
      ?.cancelPendingFetch(owner.id)
      .catch(() => {
        // SILENT: DO cleanup is best-effort; a wake sees the stopped Postgres Run.
      });
  });
}

/**
 * Run control stops or retries the Run and its child demand.
 * Domain progress and receipts survive an explicit retry.
 * Any direct household member may control it (`workflowRunControlledBy`); it
 * keeps executing as the member it started for.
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
      input: runTable.input,
      failureCode: runTable.failureCode,
      actorUserId: runTable.actorUserId,
      ledgerPartyId: runTable.ledgerPartyId,
      controlled: workflowRunControlledBy(
        runTable.actorUserId,
        ledgerParty.userId,
        actor,
      ),
      attempt: sql<number>`coalesce((${runTable.progress}->>'attempt')::int, 0)`,
    })
    .from(runTable)
    .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
    .where(eq(runTable.shortcode, parseInput(runShortcode, input.runPublicId)))
    .limit(1);
  if (!row) throw createAppError("RUN_NOT_FOUND", "Run was not found");
  if (!row.controlled)
    throw new Error("Only the member this Run belongs to can control it");
  const refusal = runControlRefusal(input.action, {
    purpose,
    status: row.status,
    failureCode: row.failureCode,
    hasSuccessor: false,
    inputErased: purpose === "mail_discovery" && row.input === null,
    hosted: hostedRunStepPurposeSchema.safeParse(purpose).success,
  });
  if (refusal) throw createAppError("RUN_CONTROL_REFUSED", refusal);
  if (input.action === "pause") {
    await withTransactionDatabase(db, async (tx) => {
      const [paused] = await getDb(tx)
        .update(runTable)
        .set({ status: "paused" })
        .where(and(eq(runTable.id, row.id), eq(runTable.status, "running")))
        .returning({ id: runTable.id });
      if (!paused)
        throw createAppError("RUN_CONTROL_REFUSED", "Run is no longer running");
      await stopHostedRunWork(tx, {
        id: row.id,
        purpose,
        ledgerPartyId: row.ledgerPartyId,
      });
      if (purpose === "sweep") await wakeNextScheduledSweep(tx, row.id);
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
  const wasRunning = await withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    const [locked] = await database
      .select({ status: runTable.status })
      .from(runTable)
      .where(eq(runTable.id, row.id))
      .for("no key update");
    const [cancelled] = await database
      .update(runTable)
      .set({
        status: "cancelled",
        endedAt: new Date(),
        failureCode: "user_cancelled",
        dispatchError: MEMBER_CANCELLED_AI_WORK,
        progress:
          purpose === "mail_reclassify"
            ? runTable.progress
            : sql`coalesce(${runTable.progress}, '{}'::jsonb) || '{"phase":"cancelled"}'::jsonb`,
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
    await queueRunSummary(tx, row.id);
    await stopHostedRunWork(tx, {
      id: row.id,
      purpose,
      ledgerPartyId: row.ledgerPartyId,
    });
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
    return locked?.status === "running";
  });
  await recordRunProgress(db, row.id, "cancelled", MEMBER_CANCELLED_AI_WORK, {
    attempt: row.attempt,
    sequence: Number.MAX_SAFE_INTEGER,
  });
  if (wasRunning && purpose === "mail_discovery" && row.ledgerPartyId) {
    const discoveryInput = mailboxDiscoveryInput.safeParse(row.input).data;
    if (discoveryInput) {
      await launchNextControlledMailImport(db, {
        ledgerPartyId: row.ledgerPartyId,
        mailboxId: discoveryInput.mailboxId,
      });
    }
  }
}

/**
 * A direct household member moves one queued Mail discovery Run to the front
 * of its mailbox's admission line as recovery work, then launches it as a
 * member request: it runs now when the mailbox is free, otherwise it is
 * admitted first when the current Run finishes. The Run keeps reading the
 * mailbox as its owner, so the owner's party and Gmail connection are the ones
 * rechecked under the mailbox admission lock, never the caller's.
 * Run-delegated callers are refused, and no Run manifest lists this operation.
 */
export async function promoteMailDiscovery(
  db: Database,
  actor: ActorContext,
  input: {
    runPublicId: string;
  },
): Promise<{ status: string; failureCode: string | null }> {
  if (actor.runId)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must promote Mail discovery.",
    );
  const [target] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.shortcode, parseInput(runShortcode, input.runPublicId)))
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
        actorUserId: runTable.actorUserId,
        input: runTable.input,
        progress: runTable.progress,
        status: runTable.status,
        failureCode: runTable.failureCode,
        deletedAt: runTable.deletedAt,
        retiredAt: runTable.retiredAt,
        controlled: workflowRunControlledBy(
          runTable.actorUserId,
          ledgerParty.userId,
          actor,
        ),
        hasSuccessor: related(runTable, (next) =>
          eq(next.predecessorRunId, outer(runTable.id)),
        ).exists(),
      })
      .from(runTable)
      .leftJoin(ledgerParty, eq(ledgerParty.id, runTable.ledgerPartyId))
      .where(eq(runTable.id, target.id))
      .for("no key update", { of: runTable });
    if (!row) throw createAppError("RUN_NOT_FOUND", "Run was not found");
    if (!row.controlled)
      throw refuse("Only the member this Run belongs to can control it");
    const ownerConnected = (await listMemberMailboxes(tx)).some(
      (connected) =>
        connected.userId === row.actorUserId &&
        connected.ledgerPartyId === row.ledgerPartyId &&
        connected.mailboxId === mailbox.mailboxId,
    );
    if (mailbox.ledgerPartyId !== row.ledgerPartyId || !ownerConnected)
      throw refuse(
        "This discovery's mailbox is no longer connected to the member it belongs to",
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
    // enqueues an immediate `run_step` job; it keeps the request time.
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
