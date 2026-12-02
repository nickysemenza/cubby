import { entityRefKey } from "@cubby/schemas/entity";
import { parseEntityRef, runShortcode } from "@cubby/schemas/identifiers";
import type {
  MailImportStatus,
  SetMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import {
  runPurpose,
  runStatus,
  isExecutedRunPurpose,
  runInputsErased,
  mailResearchRunInput,
} from "@cubby/schemas/run-fields";
import type { SweepFamilyScope } from "@cubby/schemas/run-fields";
import type { SweepStartInput } from "@cubby/schemas/sweep";
import { parseShortcode } from "@cubby/shared";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { runContract } from "~/contracts/run.contract";
import { listAiUsageForRun } from "~/server/ai/repo/ai-usage";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  oauthRefreshToken,
  runStep,
  run as runTable,
} from "~/server/db/schema";
import { remainingWorkReadMs } from "~/server/db/work-read-budget";
import {
  startControlledMailImport,
  previewControlledMailMatches,
} from "~/server/domains/purchase-import/operations/gmail/controlled-import";
import { startMailDiscovery } from "~/server/domains/purchase-import/operations/gmail/discovery";
import { commitPurchaseImport } from "~/server/domains/purchase-import/operations/import-orders";
import { loadMailDiscoveryRead } from "~/server/domains/purchase-import/repo/gmail/discovery-run-read";
import { readMailCoverage } from "~/server/domains/purchase-import/repo/gmail/mail-coverage";
import { withMailSearchProgress } from "~/server/domains/purchase-import/repo/gmail/search-progress";
import { listMemberMailboxes } from "~/server/domains/purchase-import/repo/gmail/targets";
import {
  readMailImportSettings,
  resumeControlledMailImport,
  setMailImport,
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
  readSnapshotOperations,
  snapshotOperationCount,
  readRunProgressTargets,
  loadRunDetail,
  loadRunLog,
} from "~/server/domains/run/repo/run-detail";
import { loadRunFindings } from "~/server/domains/run/repo/run-finding";
import { loadMailReclassificationRead } from "~/server/domains/run/repo/run-reclassification-read";
import { readRunRollups } from "~/server/domains/run/repo/run-rollup";
import {
  readMailRunGapCategories,
  pagedRunHistory,
  reportRunTargetDeviceWork,
  resolveProductImportTarget,
  resolvePurchaseImportTarget,
} from "~/server/domains/run/repo/run-target";
import { visibleWorkRun } from "~/server/domains/run/repo/work-owners";
import {
  workProgressColumns,
  progressFromOwner,
} from "~/server/domains/run/repo/work-progress";
import { assertPaidOverride } from "~/server/domains/run/service/paid-override";
import { resolveVendorNames } from "~/server/domains/vendor/repo/vendor";
import { appErrorFromUnknown, createAppError } from "~/server/errors/app-error";
import {
  lookupEntityLabels,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { workReadTransaction } from "~/server/generic/work-queue/repo/work-read-transaction";
import { currentParty } from "~/server/http/request-context";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { jsonCursor } from "~/server/lib/json-cursor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

const historyCursor = jsonCursor(
  z.object({
    viewer: z.string(),
    subject: z.string().nullable(),
    at: z.string(),
    id: z.uuid(),
  }),
  { prefix: "runhistory1.", invalid: "Invalid Run history cursor" },
);
const snapshotCursor = jsonCursor(
  z.object({
    run: runShortcode,
    section: runContract.ops.workSnapshot.input.shape.section,
    viewer: z.string(),
    receipt: z.string().optional(),
    retrySize: z.number().int().positive().max(25).optional(),
    after: z.tuple([z.string(), z.string()]).optional(),
    position: z.number().int().nonnegative().max(2_147_483_620),
    end: z.number().int().nonnegative().optional(),
  }),
  { prefix: "run1.", invalid: "Invalid Run section cursor" },
);

type SnapshotSection = z.output<
  typeof runContract.ops.workSnapshot.input
>["section"];
type SnapshotCursor = ReturnType<typeof snapshotCursor.decode>;

async function snapshotHeader(
  db: Database,
  runId: z.infer<typeof runShortcode>,
  viewer: string,
  section: SnapshotSection,
  start: number,
  size: number,
) {
  const database = getDb(db);
  const id = sql`"Run".id`;
  const history = runTable.progressHistory;
  const [row] = await database
    .select({
      ...workProgressColumns(),
      retirementReason: runTable.retirementReason,
      coordinatorModel: runTable.coordinatorModel,
      actorUserId: runTable.actorUserId,
      reclassificationCount: sql<number>`coalesce(jsonb_array_length(${runTable.input}->'emails'),0)`,
      ledgerPartyId: runTable.ledgerPartyId,
      failureCode: runTable.failureCode,
      dispatchError: runTable.dispatchError,
      relevance: sql<boolean>`${runTable.input}->>'kind' = 'mail_reclassify' AND ${runTable.input}->>'mode' = ${mailReclassifyRunInput.shape.mode.enum.relevance}::text`,
      agentModelMs: sql<number>`(SELECT coalesce(sum("durationMs"), 0)::float8 FROM "AiUsage" WHERE "runId"=${id} AND feature='purchase_import_agent')`,
      progressCount: sql<number>`coalesce(jsonb_array_length(${history}), 0)`,
      operationCount: snapshotOperationCount(id),
      findingCount: sql<number>`(SELECT count(*)::int FROM "RunFinding" WHERE "runId"=${id} AND kind <> 'product_unresolved')`,
      failedSteps: sql<number>`(SELECT count(*)::int FROM "RunStep" WHERE "runId"=${id} AND failed>0)`,
      historyPage:
        section === "progress"
          ? sql<unknown>`coalesce((SELECT jsonb_agg(${history}->n ORDER BY n)
          FROM generate_series(${start}::int, least(jsonb_array_length(${history})-1,${start + size - 1}::int)) n), '[]'::jsonb)`
          : sql<unknown>`'[]'::jsonb`,
      queries:
        section === "queries"
          ? sql<unknown>`coalesce((SELECT jsonb_agg(${runTable.input}->'scopedQueries'->n ORDER BY n)
          FROM generate_series(${start}::int, least(jsonb_array_length(${runTable.input}->'scopedQueries')-1,${start + size - 1}::int)) n), '[]'::jsonb)`
          : sql<unknown>`'[]'::jsonb`,
    })
    .from(runTable)
    .where(visibleWorkRun(runId, viewer));
  return row;
}

async function snapshotRows(
  db: Database,
  row: NonNullable<Awaited<ReturnType<typeof snapshotHeader>>>,
  section: SnapshotSection,
  size: number,
  after: [string, string] | undefined,
  deferred: boolean,
) {
  const findings =
    !deferred && (section === "summary" || section === "findings")
      ? await loadRunFindings(db, row.id, {
          after: section === "findings" ? after : undefined,
          size: section === "findings" ? size : 3,
        })
      : [];
  const operations = deferred
    ? []
    : section === "operations"
      ? await readSnapshotOperations(db, row.id, {
          size,
          after,
        })
      : section === "summary"
        ? await readSnapshotOperations(db, row.id, { size: 3 }, true)
        : [];
  const stepFailures =
    !deferred && section === "stepFailures"
      ? await getDb(db)
          .select({
            key: runStep.key,
            label: runStep.label,
            failed: runStep.failed,
            errors: runStep.errors,
            seek: sql<
              [string, string]
            >`jsonb_build_array(${runStep.position}::text,${runStep.key})`,
          })
          .from(runStep)
          .where(
            and(
              eq(runStep.runId, row.id),
              gt(runStep.failed, 0),
              after
                ? sql`(${runStep.position},${runStep.key}) > (${after[0]}::int,${after[1]}::text)`
                : undefined,
            ),
          )
          .orderBy(asc(runStep.position), asc(runStep.key))
          .limit(size)
      : [];
  const targets =
    !deferred && section === "targets"
      ? await readRunProgressTargets(db, row, {
          size,
          after,
        })
      : [];
  return { findings, operations, stepFailures, targets };
}

function nextSnapshotPage(
  run: z.infer<typeof runShortcode>,
  viewer: string,
  section: SnapshotSection,
  start: number,
  size: number,
  end: number,
  cursor: SnapshotCursor | null,
  deferred: boolean,
  receipt: string | null | undefined,
  rows: Partial<
    Record<SnapshotSection, readonly { seek?: [string, string] }[]>
  >,
) {
  return deferred
    ? snapshotCursor.encode({
        run,
        viewer,
        section,
        position: start,
        end: cursor?.end,
        after: cursor?.after,
        receipt: cursor?.receipt,
        retrySize: Math.max(1, Math.floor(size / 2)),
      })
    : (section === "emails" ? !!receipt : start + size < end)
      ? snapshotCursor.encode({
          receipt: receipt ?? undefined,
          after: rows[section]?.at(-1)?.seek,
          run,
          section,
          viewer,
          position: start + size,
          end,
        })
      : null;
}

/** Import runs belong to a household member's ledger party. */
async function memberParty(context: AuthenticatedRequestContext) {
  const party = await context.currentParty();
  if (!party)
    throw new Error("This login is not linked to a member ledger party yet.");
  return party;
}

/** Resolve public entity scopes before estimating or creating any Sweep work. */
async function sweepScopes(
  context: AuthenticatedRequestContext,
  input: SweepStartInput,
): Promise<SweepFamilyScope[]> {
  if (
    new Set(input.families.map(({ family }) => family)).size !==
    input.families.length
  )
    throw new Error("Select each Sweep family once");
  return Promise.all(
    input.families.map(async (entry): Promise<SweepFamilyScope> => {
      switch (entry.family) {
        case "reconciliation": {
          const { machinery, resolveForRead } =
            await import("~/server/kernel/api");
          const scopes = new Map<string, { kind: string; key: string }>();
          // Each machinery read owns a snapshot. Queue records here so a slow
          // snapshot cannot consume the checkout deadline of its siblings.
          for (const { entity, id } of entry.records) {
            const record =
              parseShortcode(id)?.type === entity
                ? await resolveForRead(context.db, id)
                : null;
            if (record?.entity !== entity)
              throw new Error(`Record ${id} was not found`);
            const read = await machinery(context.db, context.actorContext, {
              entity,
              id: record.id,
            });
            const eligible = read.scopes.filter((scope) => scope.canSweep);
            if (!eligible.length)
              throw new Error(`No reconciliation scope is available for ${id}`);
            for (const { kind, key } of eligible)
              scopes.set(JSON.stringify([kind, key]), { kind, key });
          }
          return {
            family: "reconciliation",
            scope: { scopes: [...scopes.values()] },
          };
        }
        case "field":
          return {
            family: entry.family,
            scope: entry.targets?.length ? { targets: entry.targets } : {},
          };
      }
    }),
  );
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
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    return (
      await import("~/server/domains/run/repo/member-session")
    ).startMemberSession(
      context.db,
      context.actorContext,
      input.records,
      async (tx, id) =>
        (
          await readRecordWorkQueue(tx, {
            id,
            memberPartyId: party.id,
            memberOnly: true,
          })
        ).items.some((row) => row.executor === "agent"),
    );
  },
  memberSessionHeartbeat: (context, input) =>
    import("~/server/domains/run/repo/member-session").then(
      ({ heartbeatMemberSession }) =>
        heartbeatMemberSession(context.db, context.actorContext, input.run),
    ),
  memberSessionComplete: async (context, input) => {
    const party = await memberParty(context);
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    return (
      await import("~/server/domains/run/repo/member-session")
    ).completeMemberSessionAssignment(
      context.db,
      context.actorContext,
      input.run,
      input.record,
      async (tx, id) => {
        const work = await readRecordWorkQueue(tx, {
          id,
          memberPartyId: party.id,
          memberOnly: true,
        });
        return Boolean(
          work.meta.incompleteSources?.length ||
          work.meta.incompleteDiagnosticSources?.length ||
          work.meta.incompleteProjectIds?.length ||
          work.items.some((row) => row.executor === "agent"),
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
    await memberParty(context);
    return startControlledMailImport(context.db, context.actorContext, input);
  },
  resumeControlledMailImport: async (context, input) =>
    changeMailImport(context, { kind: "resume", ...input }),
  mailImport: async (context) => mailImportStatusFor(context),
  setMailImport: async (context, input) =>
    changeMailImport(context, { kind: "switch", ...input }),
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
  transcript: (context, input) =>
    readPurchaseAgentConversation({
      publicId: input.runId,
      context,
      limit: input.limit,
      cursor: input.cursor,
    }),
  workSnapshot: async (context, input) => {
    const { section } = input;
    const cursor = input.sectionCursor
      ? snapshotCursor.decode(input.sectionCursor)
      : null;
    if (
      cursor &&
      (cursor.run !== input.runId ||
        cursor.section !== section ||
        cursor.viewer !== context.auth.userId)
    )
      throw new Error(
        "The snapshot cursor belongs to another Run, member or section",
      );
    const start = cursor?.position ?? 0;
    const size = Math.min(
      input.sectionSize,
      cursor?.retrySize ?? input.sectionSize,
    );
    return workReadTransaction(context.db, async (db) => {
      const party = await currentParty(db, context.auth.userId);
      const owner = party
        ? { userId: context.auth.userId, ledgerPartyId: party.id }
        : null;
      const row = await snapshotHeader(
        db,
        input.runId,
        context.auth.userId,
        section,
        start,
        size,
      );
      if (!row)
        throw new Error("Run was not found or does not belong to this member");
      if (
        row.purpose === "mail_import" &&
        !row.hasInput &&
        !runInputsErased(row.retirementReason)
      )
        mailResearchRunInput.parse(null);
      if (
        (row.purpose === "mail_discovery" || row.relevance) &&
        (!owner ||
          owner.ledgerPartyId !== row.ledgerPartyId ||
          owner.userId !== row.actorUserId)
      )
        throw new Error("Run does not belong to this member");
      const workProgress = await progressFromOwner(db, row);
      const deferred =
        (remainingWorkReadMs() ?? Infinity) < 1500 &&
        section !== "progress" &&
        section !== "queries";
      if (deferred && cursor?.retrySize === 1)
        throw new Error(
          "Run section unavailable within the read budget. Retry this cursor.",
        );
      const [rollup] = deferred ? [] : await readRunRollups(db, [row.id]);
      const mailDiscovery =
        !deferred && row.purpose === "mail_discovery"
          ? await loadMailDiscoveryRead(db, row, owner, {
              cursor: section === "emails" ? cursor?.receipt : undefined,
              limit: !deferred && section === "emails" ? size : 0,
            })
          : null;
      const mailReclassification =
        !deferred && row.relevance && section === "reclassification"
          ? await loadMailReclassificationRead(db, input.runId, owner, {
              start,
              size,
            })
          : null;
      const { findings, operations, stepFailures, targets } =
        await snapshotRows(db, row, section, size, cursor?.after, deferred);
      const targetCounts = z
        .object({ total: z.number(), settled: z.number() })
        .parse(row.purpose === "photo_inventory" ? row.photos : row.targets);
      const labels = await lookupEntityLabels(
        db,
        targets.map((t) => parseEntityRef(t.entityKind, t.entityId)),
      );
      const categories =
        row.purpose === "mail_import" && targets.length
          ? await readMailRunGapCategories(
              getDb(db),
              row.id,
              targets.map((t) => t.entityId),
            )
          : null;
      const targetsTotal = targetCounts.total;
      const sectionCounts = {
        progress: row.progressCount,
        operations: row.operationCount,
        findings: row.findingCount,
        stepFailures: row.failedSteps,
      };
      const counts = {
        ...sectionCounts,
        targets: targetsTotal,
        emails: mailDiscovery?.emails.total ?? 0,
        queries: mailDiscovery?.scope.scopedQueries?.total ?? 0,
        reclassification: row.relevance ? row.reclassificationCount : 0,
        summary: 0,
      };
      const end = Math.min(cursor?.end ?? counts[section], counts[section]);
      return {
        runId: input.runId,
        purpose: runPurpose.parse(row.purpose),
        status: runStatus.parse(row.status),
        startedAt: row.startedAt.toISOString(),
        endedAt: row.endedAt?.toISOString() ?? null,
        retirementReason:
          runContract.ops.workSnapshot.output.shape.retirementReason.parse(
            row.retirementReason,
          ),
        coordinatorModel: row.coordinatorModel,
        agentModelMs: row.agentModelMs,
        ordersSeen: row.ordersSeen,
        imported: row.imported,
        updated: row.updated,
        skipped: row.skipped,
        sectionCounts,
        ...(deferred && { partialReason: "time_budget" as const }),
        nextSectionCursor: nextSnapshotPage(
          input.runId,
          context.auth.userId,
          section,
          start,
          size,
          end,
          cursor,
          deferred,
          mailDiscovery?.emails.nextCursor,
          { findings, operations, stepFailures, targets },
        ),
        findings,
        operations,
        stepFailures: stepFailures.map((step) => ({
          ...step,
          errors: step.errors ?? [],
        })),
        workProgress,
        waitingOn: rollup?.waitingOn ?? null,
        targetsTotal,
        targetsCompleted: targetCounts.settled,
        targets: targets.map((t) => ({
          targetType: t.entityKind,
          targetShortcode: t.entityCode,
          targetName:
            labels.get(entityRefKey(t.entityKind, t.entityId)) ?? null,
          state: t.state,
          outcome: t.outcome,
          warning: t.warning,
          category: categories?.get(t.entityId) ?? null,
          completedAt: t.completedAt?.toISOString() ?? null,
        })),
        progress: runContract.ops.workSnapshot.output.shape.progress.parse(
          row.historyPage,
        ),
        scopedQueries:
          row.purpose === "mail_discovery"
            ? runContract.ops.workSnapshot.output.shape.scopedQueries.parse(
                row.queries,
              )
            : [],
        mailDiscovery,
        mailReclassification,
      };
    });
  },
  history: (context, input) =>
    workReadTransaction(context.db, async (db) => {
      const viewer = context.auth.userId;
      const party = await currentParty(db, viewer);
      if (!party)
        throw new Error(
          "This login is not linked to a member ledger party yet.",
        );
      const subject = input.purchaseId ?? input.productId ?? null;
      const cursor = input.cursor
        ? historyCursor.decode(input.cursor)
        : undefined;
      if (cursor && (cursor.viewer !== viewer || cursor.subject !== subject))
        throw new Error("Run history cursor belongs to another selection");
      const purchase = input.purchaseId
        ? await resolvePurchaseImportTarget(db, input.purchaseId)
        : undefined;
      if (purchase === null) throw new Error("Purchase was not found");
      const product = input.productId
        ? await resolveProductImportTarget(db, input.productId)
        : undefined;
      if (product === null) throw new Error("Product was not found");
      const selected = await pagedRunHistory(
        db,
        party.id,
        purchase
          ? { entity: "purchase", id: purchase }
          : product
            ? { entity: "product", id: product }
            : undefined,
        { size: input.limit + 1, after: cursor },
      );
      const page = selected.slice(0, input.limit),
        last = page.at(-1);
      return {
        runs: page.map(({ seekAt: _seek, id: _id, ...run }) => ({
          ...run,
          purpose: runPurpose.parse(run.purpose),
          startedAt: run.startedAt.toISOString(),
          endedAt: run.endedAt?.toISOString() ?? null,
        })),
        nextCursor:
          last && selected.length > page.length
            ? historyCursor.encode({
                viewer,
                subject,
                at: last.seekAt,
                id: last.id,
              })
            : null,
      };
    }),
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
      requireMemberControl(context.actorContext);
      families = await sweepScopes(context, input);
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
        trigger: "manual",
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
      families: await estimateSweep(
        context.db,
        await sweepScopes(context, input),
      ),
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
