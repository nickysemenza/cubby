import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode } from "@cubby/schemas/identifiers";
import {
  isExecutedRunPurpose,
  type RunControlAction,
} from "@cubby/schemas/run-fields";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";

import { lockMailDiscoveryRunAdmission } from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import type { runContract } from "~/domains/run/run.contract";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import {
  loadRunCommandStates,
  readRunStepRetryRefusal,
} from "~/domains/run/server/repo/run-commands";
import { controlRun } from "~/domains/run/server/repo/run-control";
import type { FailedStepSignature } from "~/domains/run/server/repo/run-step";
import { retryRunStep } from "~/domains/run/server/service/step-run";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run as runTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { controlWorkflowRun } from "~/server/workflows/runs/control";
import { abortRunAgent } from "~/server/workflows/runs/run-purposes";

import { RUN_COMMAND_VERB, runCommandRefusal } from "../run-control-rules";

const refused = (reason: string) =>
  createAppError("RUN_CONTROL_REFUSED", reason);

async function readTarget(db: Database, publicId: string) {
  const [target] = await getDb(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      vendorAccountId: runTable.vendorAccountId,
      status: runTable.status,
      failureCode: runTable.failureCode,
      endedAt: runTable.endedAt,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.shortcode, runShortcode.parse(publicId)),
        notDeleted(runTable),
      ),
    )
    .limit(1);
  if (!target) throw createAppError("RUN_NOT_FOUND", "Run was not found");
  return target;
}
type Target = Awaited<ReturnType<typeof readTarget>>;

/** Send one verb to the handler that owns this kind of Run. */
async function applyRunControl(
  db: Database,
  actor: ActorContext,
  target: Pick<Target, "purpose">,
  input: { runPublicId: string; action: RunControlAction },
  confirmedSteps?: readonly FailedStepSignature[],
) {
  // A Workflow executes these Runs: cancel and retry act on its instance.
  if (
    isExecutedRunPurpose(target.purpose) &&
    input.action !== "wake_now" &&
    input.action !== "retry_failed_slice"
  ) {
    await controlWorkflowRun(db, actor, input, target.purpose);
    return null;
  }
  const control = await controlRun(db, actor, input, confirmedSteps);
  return "successorRunPublicId" in control && control.successorRunPublicId
    ? {
        publicId: control.successorRunPublicId,
        status: control.successorStatus,
        created: control.created,
      }
    : null;
}

/**
 * Take the locks its handler takes, in the handler's order, so the state
 * checked next cannot change before the handler writes.
 */
async function lockRun(tx: Database, target: Target, verb: RunControlAction) {
  const relaunches =
    isExecutedRunPurpose(target.purpose) &&
    (verb === "resume" || verb === "retry");
  if (relaunches && target.purpose === "mail_discovery") {
    const [input] = await getDb(tx)
      .select({ input: runTable.input })
      .from(runTable)
      .where(eq(runTable.id, target.id));
    if (input?.input) await lockMailDiscoveryRunAdmission(tx, target.id);
  }
  if (target.vendorAccountId)
    await advisoryXactLock(
      getDb(tx),
      "run-vendor-account",
      target.vendorAccountId,
    );
  await getDb(tx)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.id, target.id))
    .for(relaunches ? "update" : "no key update");
}

/** Check the command against the locked Run, then run its handler. */
const commandInTransaction = (
  db: Database,
  actor: ActorContext,
  target: Target,
  input: z.output<typeof runContract.ops.command.input>,
) =>
  withTransactionDatabase(db, async (tx) => {
    const verb = RUN_COMMAND_VERB[input.command];
    await lockRun(tx, target, verb);
    // Read again under the lock: a deleted Run is refused here.
    await readTarget(tx, input.runId);
    const state = (await loadRunCommandStates(tx, [target.id], actor)).get(
      target.id,
    );
    if (!state) throw createAppError("RUN_NOT_FOUND", "Run was not found");
    if ((await state.revision(input.command)) !== input.revision)
      throw refused(
        `This Run changed since you opened this command (now ${state.facts.status.replaceAll("_", " ")}). Check it and try again.`,
      );
    const refusal = runCommandRefusal(input.command, state.facts);
    if (refusal) throw refused(refusal);
    return applyRunControl(
      tx,
      actor,
      target,
      { runPublicId: input.runId, action: verb },
      state.failedSteps,
    );
  });

/**
 * `run.retryStep`: one step's failures, under the same control rule and Run
 * lock as `run.command`. Reopening and relaunching commit together.
 */
export async function retryRunStepOperation(
  { db, actorContext: actor }: AuthenticatedRequestContext,
  input: z.output<typeof runContract.ops.retryStep.input>,
) {
  requireMemberControl(actor);
  const target = await readTarget(db, input.runId);
  await withTransactionDatabase(db, async (tx) => {
    await lockRun(tx, target, "retry");
    // Read again under the lock: a deleted Run is refused here.
    await readTarget(tx, input.runId);
    const refusal = await readRunStepRetryRefusal(tx, target.id, actor);
    if (refusal) throw refused(refusal);
    await retryRunStep(tx, target.id, input.stepKey);
  });
}

export async function requireMemberParty(context: AuthenticatedRequestContext) {
  const party = await context.currentParty();
  if (!party)
    throw new Error("This login is not linked to a member ledger party yet.");
  return party;
}

/** `run.command`: the one way to act on a Run's lifecycle. */
export async function runCommandOperation(
  context: AuthenticatedRequestContext,
  input: z.output<typeof runContract.ops.command.input>,
): Promise<z.input<typeof runContract.ops.command.output>> {
  const { db, actorContext: actor } = context;
  const party = await requireMemberParty(context);
  if (input.command !== "cancel") requireMemberControl(actor);
  const target = await readTarget(db, input.runId);
  if (actor.agentId?.startsWith("pi:") && target.id !== actor.runId)
    throw refused("The Pi can cancel only its own Run.");
  const command = () => commandInTransaction(db, actor, target, input);
  const successor =
    input.command === "abort_agent"
      ? await abortRunAgent({
          publicId: input.runId,
          context,
          party,
          // The Run is cancelled and committed before its agent hears of it.
          cancel: command,
        }).then(() => null)
      : await command();
  const after = await readTarget(db, input.runId);
  return {
    run: {
      publicId: input.runId,
      status: after.status,
      failureCode: after.failureCode,
      endedAt: after.endedAt?.toISOString() ?? null,
    },
    successor,
  };
}
