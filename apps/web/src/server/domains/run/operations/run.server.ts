import { runShortcode } from "@cubby/schemas/identifiers";
import type {
  MailImportStatus,
  SetMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import {
  runPurpose,
  runStatus,
  isExecutedRunPurpose,
} from "@cubby/schemas/run-fields";
import type { SweepFamilyScope } from "@cubby/schemas/run-fields";
import type { SweepStartInput } from "@cubby/schemas/sweep";
import { memberCanWork } from "@cubby/schemas/work-queue-policy";
import { parseShortcode } from "@cubby/shared";
import { and, eq, isNull } from "drizzle-orm";
import type { z } from "zod";

import { runContract } from "~/contracts/run.contract";
import { listAiUsageForRun } from "~/server/ai/repo/ai-usage";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { oauthRefreshToken, run as runTable } from "~/server/db/schema";
import {
  startControlledMailImport,
  previewControlledMailMatches,
} from "~/server/domains/purchase-import/operations/gmail/controlled-import";
import { startMailDiscovery } from "~/server/domains/purchase-import/operations/gmail/discovery";
import { commitPurchaseImport } from "~/server/domains/purchase-import/operations/import-orders";
import {
  findOwnedMailDiscovery,
  loadMailDiscoveryRead,
} from "~/server/domains/purchase-import/repo/gmail/discovery-run-read";
import { readMailCoverage } from "~/server/domains/purchase-import/repo/gmail/mail-coverage";
import { withMailSearchProgress } from "~/server/domains/purchase-import/repo/gmail/search-progress";
import { listMemberMailboxes } from "~/server/domains/purchase-import/repo/gmail/targets";
import {
  readMailImportSettings,
  resumeControlledMailImport,
  setMailImport,
  setHistoricalMailImport,
} from "~/server/domains/purchase-import/repo/mail-import-settings";
import { readPurchaseAgentConversation } from "~/server/domains/purchase-import/service/agent-proxy";
import { sweepImportedProductCategories } from "~/server/domains/purchase-import/service/import-category-sweep";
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
import { loadMailReclassificationRead } from "~/server/domains/run/repo/run-reclassification-read";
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
import { assertPaidOverride } from "~/server/domains/run/service/paid-override";
import { resolveVendorNames } from "~/server/domains/vendor/repo/vendor";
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
  if (input.action === "run_now_paid")
    await assertPaidOverride(context.db, input.paidOverBudgetUsd);
  else if (input.paidOverBudgetUsd !== undefined)
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      "paidOverBudgetUsd applies only to run_now_paid.",
    );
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

/** The member's connected Google mailboxes with their switches and search progress. */
async function mailImportStatusFor(
  context: Parameters<typeof memberParty>[0],
): Promise<MailImportStatus> {
  const party = await memberParty(context);
  const [members, settings] = await Promise.all([
    listMemberMailboxes(context.db),
    readMailImportSettings(context.db),
  ]);
  const connected = members.filter(
    (member) =>
      member.userId === context.auth.userId &&
      member.ledgerPartyId === party.id,
  );
  return {
    historicalEnabled: settings.historyEnabledAt !== null,
    mailboxes: await withMailSearchProgress(
      context.db,
      party.id,
      connected.map(({ mailboxId, name }, index) => ({
        mailboxId,
        label: `${name} · Gmail${connected.length > 1 ? ` ${index + 1}` : ""}`,
        enabled: settings.enabledMailboxes.includes(mailboxId),
      })),
    ),
  };
}

async function changeMailImport(
  context: Parameters<typeof memberParty>[0],
  change:
    | ({ kind: "switch" } & SetMailImportInput)
    | ({ kind: "resume" } & Pick<SetMailImportInput, "mailboxId">),
): Promise<MailImportStatus> {
  const { mailboxes } = await mailImportStatusFor(context);
  if (!mailboxes.some((mailbox) => mailbox.mailboxId === change.mailboxId))
    throw new Error(
      `Mailbox ${change.mailboxId} is not connected to this member.`,
    );
  await withTransactionDatabase(context.db, async (tx) => {
    if (change.kind === "switch") await setMailImport(tx, change);
    else await resumeControlledMailImport(tx, change.mailboxId);
    if (change.kind === "resume" || change.enabled)
      await (
        await import("~/server/kernel/claim")
      ).releaseParkedProbes(
        tx,
        ["configuration"],
        `paused for mailbox ${change.mailboxId}`,
      );
    await (
      await import("~/server/workflows/background-tasks/publish")
    ).publishBackgroundTasks(
      tx,
      [
        {
          kind: "maintenance.purchase-discovery",
          requestedAt: new Date().toISOString(),
        },
      ],
      { source: "mail-import-setting" },
    );
  });
  return mailImportStatusFor(context);
}

export const runHandlers = implementOperationDomain(runContract, {
  memberSessionStart: async (context, input) => {
    const party = await memberParty(context);
    const { hasMailClassificationWork } =
      await import("~/server/domains/purchase-import/repo/gmail/session-classification-read");
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    return (
      await import("~/server/domains/run/repo/member-session")
    ).startMemberSession(
      context.db,
      context.actorContext,
      input.records,
      async (db, id) =>
        (await hasMailClassificationWork(
          db,
          context.actorContext,
          id,
          party.id,
        )) ||
        (
          await readRecordWorkQueue(db, {
            id,
            memberPartyId: party.id,
            memberOnly: true,
          })
        ).items.some(memberCanWork),
    );
  },
  memberSessionHeartbeat: (context, input) =>
    import("~/server/domains/run/repo/member-session").then(
      ({ heartbeatMemberSession }) =>
        heartbeatMemberSession(context.db, context.actorContext, input.run),
    ),
  memberSessionComplete: async (context, input) => {
    const party = await memberParty(context);
    const { hasMailClassificationWork } =
      await import("~/server/domains/purchase-import/repo/gmail/session-classification-read");
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    return (
      await import("~/server/domains/run/repo/member-session")
    ).completeMemberSessionAssignment(
      context.db,
      context.actorContext,
      input.run,
      input.record,
      async (db, id, researchReceipt) => {
        if (
          await hasMailClassificationWork(
            db,
            context.actorContext,
            id,
            party.id,
          )
        )
          return true;
        const work = await readRecordWorkQueue(db, {
          id,
          memberPartyId: party.id,
          memberOnly: true,
        });
        if (
          work.meta.incompleteDiagnosticSources?.length ||
          work.meta.incompleteProjectIds?.length ||
          work.items.some(memberCanWork)
        )
          return true;
        const missing = work.meta.incompleteSources ?? [];
        if (!missing.length) return false;
        if (!researchReceipt) return true;
        const catalog = missing.every(
          ({ source }) => source === "research:product",
        )
          ? "product"
          : missing.every(({ source }) => source === "research:vendor")
            ? "vendor"
            : null;
        if (!catalog) return true;
        const { liveFailingChecks } =
          await import("~/server/generic/data-quality/repo/stored");
        const { researchChecks } =
          await import("@cubby/schemas/work-queue-policy");
        const current = (
          await liveFailingChecks(db, [{ entity: catalog, shortcode: id }])
        ).get(id);
        return (
          !current || [...researchChecks].some((check) => current.has(check))
        );
      },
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
  mailCoverage: async (context) =>
    readMailCoverage(context.db, context.auth.userId, resolveVendorNames),
  mailMatchPreview: async (context, input) =>
    previewControlledMailMatches(context.db, context.actorContext, input),
  controlledMailImport: async (context, input) => {
    requireMemberControl(context.actorContext);
    await memberParty(context);
    return startControlledMailImport(context.db, context.actorContext, input);
  },
  resumeControlledMailImport: async (context, input) =>
    changeMailImport(context, { kind: "resume", ...input }),
  mailImport: async (context) => mailImportStatusFor(context),
  setMailImport: async (context, input) =>
    changeMailImport(context, { kind: "switch", ...input }),
  setMailHistory: async (context, { enabled }) => {
    requireMemberControl(context.actorContext);
    await memberParty(context);
    await withTransactionDatabase(context.db, async (tx) => {
      await setHistoricalMailImport(tx, enabled);
      const { startPass } = await import("~/server/kernel/api");
      const { mailboxDiscoveryPass } =
        await import("~/server/workflows/purchase-discovery-pass");
      await startPass(tx, mailboxDiscoveryPass, { memberRequested: true });
    });
    return mailImportStatusFor(context);
  },
  discoverMail: async (context, input) => {
    requireMemberControl(context.actorContext);
    const party = await memberParty(context);
    if (input.paidAllowed)
      await assertPaidOverride(context.db, input.paidOverBudgetUsd);
    else if (input.paidOverBudgetUsd !== undefined)
      throw createAppError(
        "RUN_CONTROL_UNSUPPORTED",
        "paidOverBudgetUsd applies only with paidAllowed.",
      );
    return startMailDiscovery(context.db, {
      target: {
        ledgerPartyId: party.id,
        userId: context.auth.userId,
        mailboxId: input.mailboxId,
      },
      requestedBy: context.actorContext,
      ...(input.paidAllowed && {
        paidGrant: {
          actor: context.actorContext,
          paidOverBudgetUsd: input.paidOverBudgetUsd,
        },
      }),
    });
  },
  crawlMailHistory: async (context, input) => {
    const party = await memberParty(context);
    return startMailDiscovery(context.db, {
      target: {
        ledgerPartyId: party.id,
        userId: context.auth.userId,
        mailboxId: input.mailboxId,
      },
      requestedBy: context.actorContext,
      broad: true,
    });
  },
  promoteMailDiscovery: async (context, input) => {
    const party = await memberParty(context);
    const { promoteMailDiscovery } =
      await import("~/server/workflows/runs/control");
    const promoted = await promoteMailDiscovery(
      context.db,
      context.actorContext,
      { runPublicId: input.runId, ledgerPartyId: party.id },
    );
    return {
      runId: input.runId,
      status: runStatus.parse(promoted.status),
      failureCode: promoted.failureCode,
    };
  },
  transcript: async (context, input) => {
    const party = await memberParty(context);
    const discovery = await findOwnedMailDiscovery(context.db, input.runId, {
      userId: context.auth.userId,
      ledgerPartyId: party.id,
    });
    if (discovery)
      return runContract.ops.transcript.output.parse({
        status: "absent",
        messages: [],
        settlements: [],
        nextCursor: null,
      });
    const conversation = await readPurchaseAgentConversation({
      publicId: input.runId,
      context,
      party,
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
    const mailDiscovery = await loadMailDiscoveryRead(
      context.db,
      input.runId,
      party ? { userId: context.auth.userId, ledgerPartyId: party.id } : null,
      { cursor: input.emailCursor, limit: input.emailLimit },
    );
    const mailReclassification = await loadMailReclassificationRead(
      context.db,
      input.runId,
      party ? { userId: context.auth.userId, ledgerPartyId: party.id } : null,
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
    return commitPurchaseImport(
      context.db,
      {
        ...input,
        _runExecution: { run: runId, operationId },
      },
      context.actorContext,
      undefined,
      {
        onProductsCreated: (productIds, parentRunId) =>
          sweepImportedProductCategories(context, productIds, parentRunId),
      },
    );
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
