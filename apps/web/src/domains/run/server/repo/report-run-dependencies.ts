import { auditEntitySchema } from "@cubby/schemas/audit";
import { entityRefKey } from "@cubby/schemas/entity";
import { purchaseRawOut as rawPurchaseOut } from "@cubby/schemas/entity-contracts/purchase";
import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import type {
  EntityReportOut,
  ReportBlock,
} from "@cubby/schemas/entity-report";
import { parseEntityRef, runShortcode } from "@cubby/schemas/identifiers";
import {
  hasImportRunReports,
  isExecutedRunPurpose,
  runPurpose,
  runStatus,
  isStepRunPurpose,
} from "@cubby/schemas/run-fields";
import { and, eq, notInArray, sql } from "drizzle-orm";

import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import { loadRunReportedWork } from "~/domains/run/server/repo/import-review-gaps";
import {
  aiUsageBlocks,
  changesBlocks,
  importPreparedOrdersBlocks,
  importProgressBlocks,
  importPurchasesBlocks,
  importStatsBlocks,
  importTargetsBlocks,
  isLiveRunStatus,
  liveProgressBlocks,
  runDiagnosticsBlocks,
  type RunWork,
  runFindingBlocks,
  runLogBlocks,
  runStepsBlocks,
  runTimelineBlocks,
  type RunReportSlot,
} from "~/domains/run/server/repo/report-run";
import { runResultsBlocks } from "~/domains/run/server/repo/report-run-results";
import { getRunHeaderByShortcode } from "~/domains/run/server/repo/run";
import {
  readRunCommands,
  readRunStepRetryRefusal,
} from "~/domains/run/server/repo/run-commands";
import {
  describeRunTargets,
  loadRunLog,
  loadRunPreparedOrders,
  loadRunProgressEvidence,
  loadRunPurchases,
  loadRunTimeline,
} from "~/domains/run/server/repo/run-detail";
import { runPassMemberRequestedSql } from "~/domains/run/server/repo/run-execution";
import { getRunLiveProgress } from "~/domains/run/server/repo/run-progress";
import { readRunSteps } from "~/domains/run/server/repo/run-step";
import { runTargets } from "~/domains/run/server/repo/run-targets";
import { listAiUsageForRun } from "~/server/ai/repo/ai-usage";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { run as runTable, runOperation, runStep } from "~/server/db/schema";
import { identityShortcodes } from "~/server/entity-kernel/repo/entity-identity";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { parseInput } from "~/server/errors/parse-input";
import { getAuditLog } from "~/server/generic/audit-log/repo/audit-log-read";
import {
  reportDependency,
  type ReportExecution,
} from "~/server/generic/entity-report/repo/dependency";
import { runId } from "~/server/generic/entity-report/repo/record-dependencies";
import { shortcodeLabels } from "~/server/generic/shortcode/repo/shortcode-labels";
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";

type RunOut = EntityFieldEnvelopeRead<"run", "output">;

const PAGE_SIZE = 25;

/**
 * A Run's steps and durable operations, straight from `RunStep` and `RunOperation`. `open` reads
 * only the ones that have not ended: that list is polled, and a long run's history is not in it.
 */
async function runWork(
  db: Database,
  id: string,
  scope: "all" | "open",
): Promise<RunWork> {
  const q = getDb(db);
  const [steps, operations] = await Promise.all([
    q
      .select({
        key: runStep.key,
        label: runStep.label,
        state: runStep.state,
        pausedReason: runStep.pausedReason,
        errors: runStep.errors,
      })
      .from(runStep)
      .where(
        and(
          sql`${runStep.runId} = ${id}::uuid`,
          scope === "open"
            ? notInArray(runStep.state, ["done", "failed"])
            : undefined,
        ),
      )
      .orderBy(runStep.position),
    q
      .select({
        operationId: runOperation.operationId,
        kind: runOperation.kind,
        state: runOperation.state,
        error: runOperation.error,
      })
      .from(runOperation)
      .where(
        and(
          sql`${runOperation.runId} = ${id}::uuid`,
          scope === "open"
            ? notInArray(runOperation.state, ["completed", "failed"])
            : undefined,
        ),
      )
      .orderBy(runOperation.startedAt),
  ]);
  return {
    steps: steps.map(({ errors, ...step }) => ({
      ...step,
      lastError: errors.at(-1)?.message ?? null,
    })),
    operations,
  };
}

type ReportRunHeader = Pick<
  typeof runTable.$inferSelect,
  | "purpose"
  | "status"
  | "input"
  | "cause"
  | "trigger"
  | "ordersSeen"
  | "imported"
  | "updated"
  | "skipped"
> & { passMemberRequested: boolean };

const reportHeaderReader = createEntityReader<
  ReportRunHeader,
  Pick<
    RunOut,
    | "purpose"
    | "status"
    | "cause"
    | "trigger"
    | "ordersSeen"
    | "imported"
    | "updated"
    | "skipped"
  > &
    Pick<ReportRunHeader, "input" | "passMemberRequested">,
  "run"
>({
  entity: "run",
  fetchById: async (db, id) => {
    const [row] = await getDb(db)
      .select({
        purpose: runTable.purpose,
        status: runTable.status,
        input: runTable.input,
        cause: runTable.cause,
        trigger: runTable.trigger,
        ordersSeen: runTable.ordersSeen,
        imported: runTable.imported,
        updated: runTable.updated,
        skipped: runTable.skipped,
        passMemberRequested: runPassMemberRequestedSql(
          sql`${outer(runTable.id)}::text`,
        ),
      })
      .from(runTable)
      .where(and(eq(runTable.id, id), notDeleted(runTable)))
      .limit(1);
    return row;
  },
  fromDB: (_db, row) => ({
    input: row.input,
    purpose: runPurpose.parse(row.purpose),
    status: runStatus.parse(row.status),
    cause: row.cause,
    trigger: row.trigger,
    ordersSeen: row.ordersSeen,
    imported: row.imported,
    updated: row.updated,
    skipped: row.skipped,
    passMemberRequested: row.passMemberRequested,
  }),
});
const runHeader = reportDependency(async (execution) =>
  reportHeaderReader.getByID(execution.request.db, await execution.read(runId)),
);

/** The Run row alone. Every slot reads it, so what one slot shows stays in that
 * slot's own dependency: a broken one can then only fail its own report. */
const runBase = reportDependency(async (execution) => ({
  ...(await execution.read(runHeader)),
  code: parseInput(runShortcode, execution.request.id),
}));

const runTimeline = reportDependency(async (execution) =>
  loadRunTimeline(execution.request.db, await execution.read(runId)),
);

/** The roster with each target's state and outcome, which the counts need. */
const runTargetRoster = reportDependency(async (execution) => {
  const [id, { purpose }] = await Promise.all([
    execution.read(runId),
    execution.read(runBase),
  ]);
  return runTargets(getDb(execution.request.db), { id, purpose });
});
const runProgressEvidence = reportDependency(async (execution) =>
  loadRunProgressEvidence(execution.request.db, await execution.read(runId)),
);

const runProgress = reportDependency(async (execution) => {
  const { code } = await execution.read(runBase);
  return getRunLiveProgress(execution.request.db, code);
});
const runCommands = reportDependency(async (execution) => {
  const id = await execution.read(runId);
  const { db, actor } = execution.request;
  return (
    (await readRunCommands(db, [id], actor)).get(id)?.availableCommands ?? []
  );
});
const runSteps = reportDependency(async (execution) =>
  readRunSteps(execution.request.db, await execution.read(runId)),
);
const runLog = reportDependency(async (execution) => {
  const { code } = await execution.read(runBase);
  return loadRunLog(execution.request.db, code);
});
const runUsage = reportDependency(async (execution) => {
  const { db, cursor } = execution.request;
  return listAiUsageForRun(db, await execution.read(runId), {
    cursor,
    limit: PAGE_SIZE,
  });
});
const runChanges = reportDependency(async (execution) => {
  const { db, cursor } = execution.request;
  return getAuditLog(db, {
    runId: await execution.read(runId),
    cursor,
    limit: PAGE_SIZE,
  });
});
function runSlot(
  blocks: (
    execution: ReportExecution,
  ) => Promise<Pick<EntityReportOut, "blocks" | "nextCursor">>,
) {
  return reportDependency(async (execution): Promise<EntityReportOut> => {
    const { status } = await execution.read(runBase);
    return {
      ...(await blocks(execution)),
      status,
      live: status === "running",
    };
  });
}

type RunBase = Awaited<ReturnType<(typeof runBase)["load"]>>;

/** Import evidence is read only for the workflows that keep it. */
const importSlot = (
  blocks: (execution: ReportExecution, run: RunBase) => Promise<ReportBlock[]>,
) =>
  runSlot(async (execution) => {
    const run = await execution.read(runBase);
    return {
      blocks: hasImportRunReports(run.purpose)
        ? await blocks(execution, run)
        : [],
    };
  });

const importProgressSlot = (live: boolean) =>
  importSlot(async (execution, run) =>
    isLiveRunStatus(run.status) === live
      ? importProgressBlocks(await execution.read(runProgressEvidence))
      : [],
  );

export const RUN_REPORTS = {
  "run.results": runSlot(async (execution) => {
    const db = execution.request.db;
    const blocks = await runResultsBlocks(
      execution.request.db,
      await execution.read(runId),
      await execution.read(runSteps),
    );
    const rowRefs = blocks.flatMap((block) =>
      block.kind === "records"
        ? block.rows.flatMap((row) =>
            row.entity && row.id
              ? [
                  {
                    row,
                    ref: parseEntityRef(
                      auditEntitySchema.parse(row.entity),
                      row.id,
                    ),
                  },
                ]
              : [],
          )
        : [],
    );
    const refs = rowRefs.map(({ ref }) => ref);
    const [names, identities] = await Promise.all([
      lookupEntityLabels(db, refs),
      identityShortcodes(
        db,
        refs.map((ref) => ref.id),
      ),
    ]);
    for (const { row, ref } of rowRefs) {
      const identity = identities.get(ref.id);
      row.title =
        names.get(entityRefKey(ref.entity, ref.id)) ??
        identity?.shortcode ??
        ref.entity;
      const deleted = row.badges?.some((badge) => badge.label === "Deleted");
      row.entity = identity?.shortcode && !deleted ? ref.entity : null;
      row.id = identity?.shortcode && !deleted ? identity.shortcode : null;
    }
    return { blocks };
  }),
  "run.steps": runSlot(async (execution) => {
    const { code, status, purpose, input } = await execution.read(runBase);
    if (!isStepRunPurpose(purpose)) return { blocks: [] };
    return {
      blocks: runStepsBlocks({
        input,
        code,
        purpose,
        status,
        canRetry:
          (await readRunStepRetryRefusal(
            execution.request.db,
            await execution.read(runId),
            execution.request.actor,
          )) === null,
        steps: await execution.read(runSteps),
      }),
    };
  }),
  "run.live-progress": runSlot(async (execution) => {
    const { code } = await execution.read(runBase);
    const progress = await execution.read(runProgress);
    return {
      blocks: progress
        ? liveProgressBlocks(code, progress, await execution.read(runCommands))
        : [{ kind: "note", text: "Run progress is unavailable." }],
    };
  }),
  "run.import-stats": importSlot(async (execution, run) =>
    importStatsBlocks({
      ...run,
      targets: await execution.read(runTargetRoster),
    }),
  ),
  "run.import-progress-live": importProgressSlot(true),
  "run.import-progress-stopped": importProgressSlot(false),
  "run.import-purchases": importSlot(async (execution) => {
    const affected = await loadRunPurchases(
      execution.request.db,
      await execution.read(runId),
    );
    if (affected.length === 0)
      return importPurchasesBlocks({ affectedPurchases: [] });
    const shortcodes = affected.map((item) => item.shortcode);
    const { data: purchases } = await purchaseScaffold.read(
      execution.request.db,
      {
        filters: { ids: shortcodes },
        pagination: { pageIndex: 0, pageSize: shortcodes.length },
        sorts: [{ orderBy: "date", direction: "desc" }],
      },
    );
    const purchaseSummarySchema = rawPurchaseOut.pick({
      id: true,
      displayName: true,
      vendorName: true,
      date: true,
      purchaserId: true,
      expenseTotal: true,
      financialReconciliation: true,
      financialReconciliationLabel: true,
    });
    const byShortcode = new Map<
      string,
      ReturnType<typeof purchaseSummarySchema.parse>
    >(
      purchases.map((row) => {
        const parsed = purchaseSummarySchema.parse(row);
        return [parsed.id, parsed] as const;
      }),
    );
    const purchasers = await shortcodeLabels(
      execution.request.db,
      [...byShortcode.values()].flatMap(({ purchaserId }) => purchaserId ?? []),
    );
    return importPurchasesBlocks({
      affectedPurchases: affected.map((item) => {
        const detail = byShortcode.get(item.shortcode);
        return {
          ...item,
          displayName: detail?.displayName ?? item.displayName,
          vendorName: detail?.vendorName ?? null,
          date: detail?.date ?? null,
          purchaserName: detail?.purchaserId
            ? (purchasers.get(detail.purchaserId) ?? null)
            : null,
          expenseTotal: detail?.expenseTotal ?? null,
          financialReconciliationStatus:
            detail?.financialReconciliation?.status ?? null,
          financialReconciliationLabel:
            detail?.financialReconciliationLabel ?? null,
        };
      }),
    });
  }),
  "run.open-work": runSlot(async (execution) => {
    const id = await execution.read(runId);
    const db = execution.request.db;
    const [evidence, current] = await Promise.all([
      loadRunReportedWork(db, id),
      runWork(db, id, "open"),
    ]);
    return {
      blocks: [
        ...(current.steps.length || current.operations.length
          ? runDiagnosticsBlocks(current)
          : []),
        ...runFindingBlocks(evidence),
      ],
    };
  }),
  "run.import-targets": importSlot(async (execution, run) => {
    const { db } = execution.request;
    const roster = await execution.read(runTargetRoster);
    // Only a vendor's whole order history is named by the Run's vendor.
    const vendorRef = roster.some(
      (target) => target.sourceKind === "vendor_purchases",
    )
      ? ((await getRunHeaderByShortcode(db, run.code))?.vendorId ?? null)
      : null;
    return importTargetsBlocks({
      purpose: run.purpose,
      targets: await describeRunTargets(
        db,
        {
          id: await execution.read(runId),
          purpose: run.purpose,
          vendorRef,
        },
        roster,
      ),
    });
  }),
  "run.import-prepared-orders": importSlot(async (execution, run) =>
    importPreparedOrdersBlocks({
      ...run,
      publicId: run.code,
      preparedOrders: await loadRunPreparedOrders(
        execution.request.db,
        await execution.read(runId),
      ),
    }),
  ),
  "run.import-timeline": runSlot(async (execution) => ({
    blocks: runTimelineBlocks({
      operations: await execution.read(runTimeline),
    }),
  })),
  "run.import-debug-log": runSlot(async (execution) => ({
    blocks: runLogBlocks(await execution.read(runLog)),
  })),
  "run.ai-usage": runSlot(async (execution) => {
    const usage = await execution.read(runUsage);
    return {
      blocks: aiUsageBlocks(usage),
      nextCursor: usage.nextCursor ?? undefined,
    };
  }),
  "run.diagnostics": runSlot(async (execution) => {
    const { purpose } = await execution.read(runBase);
    if (!isExecutedRunPurpose(purpose)) return { blocks: [] };
    return {
      blocks: runDiagnosticsBlocks(
        await runWork(execution.request.db, await execution.read(runId), "all"),
      ),
    };
  }),
  "run.changes": runSlot(async (execution) => {
    const list = await execution.read(runChanges);
    return {
      blocks: changesBlocks(list),
      nextCursor: list.nextCursor ?? undefined,
    };
  }),
} satisfies Record<RunReportSlot, ReturnType<typeof runSlot>>;
