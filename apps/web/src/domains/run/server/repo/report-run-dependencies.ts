import { auditEntitySchema } from "@cubby/schemas/audit";
import { type RunOut } from "@cubby/schemas/entities/run";
import { entityRefKey } from "@cubby/schemas/entity";
import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { parseEntityRef, runShortcode } from "@cubby/schemas/identifiers";
import {
  hasImportRunReports,
  isExecutedRunPurpose,
  runPurpose,
  runStatus,
  isStepRunPurpose,
} from "@cubby/schemas/run-fields";
import { and, eq, notInArray, sql } from "drizzle-orm";

import { loadRunReportedWork } from "~/domains/run/server/repo/import-review-gaps";
import {
  aiUsageBlocks,
  changesBlocks,
  importReportBlocks,
  isImportReportSlot,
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
import {
  readRunCommands,
  readRunStepRetryRefusal,
} from "~/domains/run/server/repo/run-commands";
import {
  loadRunDetail,
  loadRunLog,
  loadRunTimeline,
} from "~/domains/run/server/repo/run-detail";
import { runPassMemberRequestedSql } from "~/domains/run/server/repo/run-execution";
import { getRunLiveProgress } from "~/domains/run/server/repo/run-progress";
import { readRunSteps } from "~/domains/run/server/repo/run-step";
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
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";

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
  "purpose" | "status" | "input" | "cause" | "trigger"
> & { passMemberRequested: boolean };

const reportHeaderReader = createEntityReader<
  ReportRunHeader,
  Pick<RunOut, "purpose" | "status" | "cause" | "trigger"> &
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
    passMemberRequested: row.passMemberRequested,
  }),
});
const runHeader = reportDependency(async (execution) =>
  reportHeaderReader.getByID(execution.request.db, await execution.read(runId)),
);
const runDetail = reportDependency((execution) =>
  loadRunDetail(execution.request.db, execution.request.id),
);

/** Only applicable import reports need full detail. Findings and a standalone
 * timeline use their own evidence projections. */
const runBase = reportDependency(async (execution) => {
  const code = parseInput(runShortcode, execution.request.id);
  const header = await execution.read(runHeader);
  const needsDetail =
    hasImportRunReports(header.purpose) &&
    execution.request.slots.some(
      (slot) =>
        slot !== "run.open-work" &&
        slot !== "run.import-timeline" &&
        isImportReportSlot(slot),
    );
  const detail = needsDetail ? await execution.read(runDetail) : undefined;
  return {
    code,
    detail,
    status: runStatus.parse((detail ?? header).status),
    purpose: (detail ?? header).purpose,
    input: header.input,
  };
});

const runTimeline = reportDependency(async (execution) => {
  const { detail } = await execution.read(runBase);
  return (
    detail?.operations ??
    loadRunTimeline(execution.request.db, await execution.read(runId))
  );
});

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

const importSlot = (slot: Parameters<typeof importReportBlocks>[0]) =>
  runSlot(async (execution) => {
    const { detail, purpose } = await execution.read(runBase);
    if (!hasImportRunReports(purpose)) return { blocks: [] };
    if (!detail) throw new Error("An import report requires the Run detail.");
    return { blocks: importReportBlocks(slot, detail) };
  });

export const RUN_REPORTS = {
  "run.results": runSlot(async (execution) => {
    const db = execution.request.db;
    const blocks = await runResultsBlocks(
      execution.request.db,
      await execution.read(runId),
      execution.request.id,
      await execution.read(runSteps),
    );
    const refs = blocks.flatMap((block) =>
      block.kind === "records"
        ? block.rows.flatMap((row) =>
            row.entity && row.id
              ? [parseEntityRef(auditEntitySchema.parse(row.entity), row.id)]
              : [],
          )
        : [],
    );
    const [names, identities] = await Promise.all([
      lookupEntityLabels(db, refs),
      identityShortcodes(
        db,
        refs.map((ref) => ref.id),
      ),
    ]);
    for (const block of blocks) {
      if (block.kind !== "records") continue;
      for (const row of block.rows) {
        if (!row.entity || !row.id) continue;
        const ref = parseEntityRef(auditEntitySchema.parse(row.entity), row.id);
        const identity = identities.get(ref.id);
        row.title =
          names.get(entityRefKey(ref.entity, ref.id)) ??
          identity?.shortcode ??
          ref.entity;
        const deleted = row.badges?.some((badge) => badge.label === "Deleted");
        row.entity = identity?.shortcode && !deleted ? ref.entity : null;
        row.id = identity?.shortcode && !deleted ? identity.shortcode : null;
      }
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
  "run.import-stats": importSlot("run.import-stats"),
  "run.import-progress-live": importSlot("run.import-progress-live"),
  "run.import-progress-stopped": importSlot("run.import-progress-stopped"),
  "run.import-purchases": importSlot("run.import-purchases"),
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
  "run.import-targets": importSlot("run.import-targets"),
  "run.import-prepared-orders": importSlot("run.import-prepared-orders"),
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
