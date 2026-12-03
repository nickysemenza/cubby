import { runShortcode } from "@cubby/schemas/identifiers";
import {
  runPurpose,
  runStatus,
  isExecutedRunPurpose,
} from "@cubby/schemas/run-fields";
import type { SweepFamilyScope } from "@cubby/schemas/run-fields";
import type { SweepStartInput } from "@cubby/schemas/sweep";
import { parseShortcode } from "@cubby/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { z } from "zod";

import { runContract } from "~/contracts/run.contract";
import { listAiUsageForRun } from "~/server/ai/repo/ai-usage";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { oauthRefreshToken, run as runTable } from "~/server/db/schema";
import {
  findActivePurchaseAgentGrant,
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
} from "~/server/domains/run/repo/agent-auth";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import {
  controlRun,
  pauseAuthorizedRuns,
} from "~/server/domains/run/repo/run-control";
import {
  loadRunDetail,
  loadRunLog,
} from "~/server/domains/run/repo/run-detail";
import { readRunRollups } from "~/server/domains/run/repo/run-rollup";
import { readRunSteps } from "~/server/domains/run/repo/run-step";
import {
  listRuns,
  listProductRuns,
  reportRunTargetDeviceWork,
  resolveProductImportTarget,
  resolvePurchaseImportTarget,
} from "~/server/domains/run/repo/run-target";
import { getRunWorkProgress } from "~/server/domains/run/repo/work-progress";
import { appErrorFromUnknown, createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

/** Import runs belong to a household member's ledger party. */
async function memberParty(context: AuthenticatedRequestContext) {
  const party = await context.currentParty();
  if (!party)
    throw new Error("This login is not linked to a member ledger party yet.");
  return party;
}

/** Store the public selection. The Run resolves it in bounded pages. */
function sweepScopes(input: SweepStartInput): SweepFamilyScope[] {
  if (
    new Set(input.families.map(({ family }) => family)).size !==
    input.families.length
  )
    throw new Error("Select each Sweep family once");
  return input.families.map((entry) => {
    if (entry.family === "field")
      return {
        family: entry.family,
        scope: entry.targets?.length ? { targets: entry.targets } : {},
      };
    const records = new Map(
      entry.records.map((record) => {
        if (parseShortcode(record.id)?.type !== record.entity)
          throw new Error(
            `Record ${record.id} does not belong to ${record.entity}`,
          );
        return [record.id, record];
      }),
    );
    return { family: entry.family, scope: { records: [...records.values()] } };
  });
}

async function controlRunOperation(
  context: AuthenticatedRequestContext,
  { runId, ...input }: z.infer<typeof runContract.ops.control.input>,
): Promise<z.input<typeof runContract.ops.control.output>> {
  await memberParty(context);
  if (input.action !== "cancel") requireMemberControl(context.actorContext);
  const [target] = await getDb(context.db)
    .select({ id: runTable.id, purpose: runTable.purpose })
    .from(runTable)
    .where(eq(runTable.shortcode, runShortcode.parse(runId)))
    .limit(1);
  if (
    context.actorContext.agentId?.startsWith("pi:") &&
    target?.id !== context.actorContext.runId
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "The Pi can cancel only its own Run.",
    );
  if (target?.purpose === "mail_search")
    throw new Error(
      "Historical vendor-search Runs cannot execute again; start current research instead.",
    );
  // A Workflow executes these Runs: cancel and retry act on its instance.
  if (target && isExecutedRunPurpose(target.purpose)) {
    const { controlWorkflowRun } =
      await import("~/server/workflows/runs/control");
    await controlWorkflowRun(
      context.db,
      context.actorContext,
      { runPublicId: runId, ...input },
      target.purpose,
    );
    return { run: await loadRunDetail(context.db, runId), successor: null };
  }
  const control = await controlRun(context.db, context.actorContext, {
    runPublicId: runId,
    ...input,
  });
  return {
    run: await loadRunDetail(context.db, runId),
    successor:
      "successorRunPublicId" in control && control.successorRunPublicId
        ? {
            publicId: control.successorRunPublicId,
            status: control.successorStatus,
            created: control.created,
          }
        : null,
  };
}

export const runHandlers = implementOperationDomain(runContract, {
  memberSessionStart: async (context, input) => {
    const party = await memberParty(context);
    const { memberRecordHasWork } =
      await import("~/server/domains/work/service/member-record-work");
    return (
      await import("~/server/domains/run/repo/member-session")
    ).startMemberSession(
      context.db,
      context.actorContext,
      input.records,
      (db, id) =>
        memberRecordHasWork(db, {
          actor: context.actorContext,
          id,
          memberPartyId: party.id,
        }),
    );
  },
  memberSessionHeartbeat: (context, input) =>
    import("~/server/domains/run/repo/member-session").then(
      ({ heartbeatMemberSession }) =>
        heartbeatMemberSession(context.db, context.actorContext, input.run),
    ),
  memberSessionComplete: async (context, input) => {
    const party = await memberParty(context);
    const { memberRecordStillOwed } =
      await import("~/server/domains/work/service/member-record-work");
    return (
      await import("~/server/domains/run/repo/member-session")
    ).completeMemberSessionAssignment(
      context.db,
      context.actorContext,
      input.run,
      input.record,
      (db, id, researchReceipt) =>
        memberRecordStillOwed(
          db,
          { actor: context.actorContext, id, memberPartyId: party.id },
          researchReceipt,
        ),
    );
  },
  memberSessionRead: (context, input) =>
    import("~/server/domains/run/repo/member-session").then(
      ({ readMemberSession }) =>
        readMemberSession(context.db, context.actorContext, input.run),
    ),
  memberSessionAssignments: (context, input) =>
    import("~/server/domains/run/repo/member-session").then(
      ({ readMemberSessionAssignments }) =>
        readMemberSessionAssignments(
          context.db,
          context.actorContext,
          input.records,
        ),
    ),
  transcript: async (context, input) => {
    const party = await memberParty(context);
    const conversation = await (
      await import("~/server/workflows/runs/run-purposes")
    ).readRunConversation(context, input.runId, party);
    if (!conversation)
      return runContract.ops.transcript.output.parse({
        status: "absent",
        messages: [],
        settlements: [],
        nextCursor: null,
      });
    const end = input.cursor + input.limit;
    return {
      status: conversation.status,
      messages: conversation.messages.slice(input.cursor, end),
      settlements: conversation.settlements.slice(input.cursor, end),
      nextCursor:
        end <
        Math.max(conversation.messages.length, conversation.settlements.length)
          ? end
          : null,
    };
  },
  workSnapshot: async (context, input) => {
    const party = await context.currentParty();
    const { mailDiscovery, mailReclassification } = await (
      await import("~/server/workflows/runs/run-purposes")
    ).readRunPurposeSnapshot(
      context.db,
      input.runId,
      party ? { userId: context.auth.userId, ledgerPartyId: party.id } : null,
      { cursor: input.emailCursor, limit: input.emailLimit },
    );
    const run = await loadRunDetail(context.db, input.runId);
    const runId = await resolveOrThrow(context.db, "run", input.runId);
    const workProgress = await getRunWorkProgress(context.db, input.runId);
    const steps = await readRunSteps(context.db, runId);
    const [rollup] = await readRunRollups(context.db, [runId]);
    if (!workProgress) throw new Error("Run progress was not found");
    return {
      runId: input.runId,
      purpose: runPurpose.parse(run.purpose),
      status: runStatus.parse(run.status),
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      retirementReason: run.retirementReason,
      coordinatorModel: run.coordinatorModel,
      agentModelMs: run.agentModelMs,
      ordersSeen: run.ordersSeen,
      imported: run.imported,
      updated: run.updated,
      skipped: run.skipped,
      reportedWork: run.reportedWork,
      targetsTotal: run.targets.length,
      targetsCompleted: run.targets.filter(
        (target) => target.state === "completed" || target.state === "skipped",
      ).length,
      workProgress,
      waitingOn: rollup?.waitingOn ?? null,
      targets: run.targets.map((target) => ({
        targetType: target.targetType,
        targetShortcode: target.targetShortcode,
        targetName: target.targetName,
        state: target.state,
        outcome: target.outcome,
        warning: target.warning,
        category: target.category ?? null,
        completedAt: target.completedAt,
      })),
      progress: run.progress,
      operations: run.operations,
      stepFailures: steps
        .filter((step) => step.failed > 0)
        .map((step) => ({
          key: step.key,
          label: step.label,
          failed: step.failed,
          errors: step.errors ?? [],
        })),
      mailDiscovery,
      mailReclassification,
    };
  },
  history: async (context, input) => {
    const party = await memberParty(context);
    const purchaseId = input.purchaseId
      ? await resolvePurchaseImportTarget(context.db, input.purchaseId)
      : undefined;
    if (purchaseId === null) throw new Error("Purchase was not found");
    const productId = input.productId
      ? await resolveProductImportTarget(context.db, input.productId)
      : undefined;
    if (productId === null) throw new Error("Product was not found");
    const runs = productId
      ? await listProductRuns(context.db, party.id, productId)
      : await listRuns(context.db, party.id, purchaseId);
    return {
      runs: runs.map((run) => ({
        ...run,
        purpose: runPurpose.parse(run.purpose),
        startedAt: run.startedAt.toISOString(),
        endedAt: run.endedAt?.toISOString() ?? null,
      })),
    };
  },
  work: async (context, input) => {
    await memberParty(context);
    return loadRunDetail(context.db, input.runId);
  },
  commitPrepared: async (context, { runId, operationId, ...input }) => {
    await memberParty(context);
    return (
      await import("~/server/workflows/runs/run-purposes")
    ).commitPreparedRunImport(context, {
      ...input,
      _runExecution: { run: runId, operationId },
    });
  },
  control: controlRunOperation,
  sweep: async (context, input) => {
    let families: SweepFamilyScope[];
    try {
      await memberParty(context);
      if (!context.actorContext.runId)
        requireMemberControl(context.actorContext);
      families = sweepScopes(input);
    } catch (error) {
      if (appErrorFromUnknown(error)?.reason === "DATABASE_CONNECTION_TIMEOUT")
        throw createAppError(
          "DATABASE_CONNECTION_TIMEOUT",
          "No Sweep was created. Retry this request with the same operation ID.",
          error,
        );
      throw error;
    }
    const { startSweep } = await import("../service/sweep");
    return withTransactionDatabase(context.db, async (database) => {
      const runId = await startSweep(database, context.actorContext, {
        trigger: context.actorContext.runId ? "scheduled" : "manual",
        parentRunId: context.actorContext.runId ?? undefined,
        families,
      });
      const [row] = await getDb(database)
        .select({ shortcode: runTable.shortcode })
        .from(runTable)
        .where(eq(runTable.id, runId));
      return { runId: runShortcode.parse(row?.shortcode) };
    });
  },
  sweepEstimate: async (context, input) => {
    await memberParty(context);
    const { estimateSweep } = await import("../service/sweep");
    return {
      families: await estimateSweep(context.db, sweepScopes(input)),
    };
  },
  retryStep: async (context, { runId, stepKey }) => {
    requireMemberControl(context.actorContext);
    await memberParty(context);
    const [target] = await getDb(context.db)
      .select({ id: runTable.id })
      .from(runTable)
      .where(eq(runTable.shortcode, runShortcode.parse(runId)))
      .limit(1);
    if (!target) throw new Error(`Run ${runId} was not found`);
    const { retryRunStep } = await import("../service/step-run");
    await retryRunStep(context.db, target.id, stepKey);
    return { run: await loadRunDetail(context.db, runId) };
  },
  lifecycle: (context, { controlAction, ...input }) =>
    controlRunOperation(context, { ...input, action: controlAction }),
  logs: async (context, input) => {
    await memberParty(context);
    return loadRunLog(context.db, input.runId);
  },
  agentConnection: async (context) => {
    const grant = await findActivePurchaseAgentGrant(
      context.db,
      context.auth.userId,
    );
    return {
      authorized: grant !== null,
      expiresAt: grant?.expiresAt?.toISOString() ?? null,
    };
  },
  disconnectAgent: async (context) => {
    await getDb(context.db)
      .update(oauthRefreshToken)
      .set({ revoked: new Date() })
      .where(
        and(
          eq(oauthRefreshToken.clientId, PURCHASE_AGENT_OAUTH_CLIENT_ID),
          eq(oauthRefreshToken.userId, context.auth.userId),
          isNull(oauthRefreshToken.revoked),
        ),
      );
    await pauseAuthorizedRuns(context.db, context.auth.userId);
    return { authorized: false, expiresAt: null };
  },
  aiUsage: async (context, input) =>
    listAiUsageForRun(
      context.db,
      await resolveOrThrow(context.db, "run", input.runId),
      { cursor: input.cursor, limit: input.limit },
    ),
  reportDeviceWork: async (context, input) => {
    await memberParty(context);
    return reportRunTargetDeviceWork(context.db, {
      run: input.run,
      image: input.image,
      state: input.state,
      error: input.error,
    });
  },
});
