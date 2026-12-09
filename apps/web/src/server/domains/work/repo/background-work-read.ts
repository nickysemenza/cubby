import { createHash } from "node:crypto";

import type { ActorContext } from "@cubby/schemas/context";
import { ImageStatus } from "@cubby/schemas/image";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
} from "@cubby/schemas/image-processing";
import {
  backgroundWork,
  STATEMENT_HISTORY_FAILURE_SCOPE,
  STALE_STATEMENT_ACCEPTANCE,
  STALE_STATEMENT_ACCOUNT,
  STALE_STATEMENT_OBSERVATION,
  type BackgroundWork,
} from "@cubby/schemas/kernel/background-work";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { RUN_ASK_OUTCOME_WAIT, runStatus } from "@cubby/schemas/run-fields";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { z } from "zod";

import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openScopeWorkWhere } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION } from "~/server/domains/image-processing/repo/processor-policy";
import {
  loadRunController,
  workflowRunControlledBy,
} from "~/server/domains/run/repo/control-scope";
import {
  PREPARED_IMPORT_WAIT,
  preparedImportWorkSql,
} from "~/server/domains/run/repo/run-execution";
import {
  HOSTED_TURN_RETIREMENT_PASS,
  PURCHASE_AGENT_TURN_FEATURE,
  retiringHostedTurnsFor,
} from "~/server/domains/run/repo/run-work-retirement";
import { parkedMailDiscoveryPredicate } from "~/server/domains/run/repo/work-attention";
import { workRunVisibleTo } from "~/server/domains/run/repo/work-owners";
import { CLASSIFY_HISTORY } from "~/server/domains/transaction-import/repo/statement-history";
import {
  activeRunCanRunNow,
  scheduledPassCanRunNow,
  scopeCanRunNow,
} from "~/server/domains/work/repo/background-work-admission";
import { kernelWorkRows } from "~/server/domains/work/repo/kernel-diagnostics";
import {
  askRecoveryPolicies,
  askFeatureIn,
  askRunPaused,
  askRunCanProduce,
  askRunOwnerMode,
  terminalAskRecovery,
  terminalAskRecoveryAt,
} from "~/server/kernel/ask-rejection";
import {
  memberAskRetryGaps,
  unknownAskScope,
} from "~/server/kernel/ask-retry-publication";
import {
  freeAt,
  livePartitionClaims,
  runnerAskKinds,
} from "~/server/kernel/claim";
import { evidenceVisibleTo } from "~/server/kernel/define";
import { productionKernel } from "~/server/kernel/kernel";
import type { KernelRegistry } from "~/server/kernel/registry";
import { isoText } from "~/server/kernel/sql-time";
import { askWork, passWork } from "~/server/kernel/work-state";
import { retryDoCall } from "~/server/lib/do-retry";
import { jsonCursor } from "~/server/lib/json-cursor";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type { ScheduledPassEntry } from "~/server/machinery/household/rpc";

const groupCursor = jsonCursor(
  z.object({ group: z.string(), after: z.string() }),
  {
    invalid: "Invalid Background Work cursor.",
  },
);

type BackgroundWorkItem = BackgroundWork["items"][number];
type BackgroundWorkGroup = BackgroundWork["groups"][number];

const md5 = (value: string) => createHash("md5").update(value).digest("hex");

function passItemId(name: string, key: string): string {
  return md5(`pass:${name}:${key}`);
}

function runItemId(purpose: string, runId: string): string {
  return md5(`run:${purpose}:${runId}`);
}

function machineryGroupId(
  kind: string,
  name: string,
  label: string,
  routine: boolean,
  state: string,
  reason: string,
): string {
  return md5(JSON.stringify([kind, name, label, routine, state, reason]));
}

function stateRank(state: BackgroundWorkItem["state"]): number {
  if (state === "active") return 0;
  if (state === "eligible") return 1;
  return 2;
}

function isEvidenceWaitCursor(cursor: ScheduledPassEntry["cursor"]): boolean {
  return (
    cursor !== null &&
    typeof cursor === "object" &&
    !Array.isArray(cursor) &&
    cursor.evidenceWait === true
  );
}

function scheduledPassLabel(name: string): string {
  if (name === CLASSIFY_HISTORY) return "Classify accepted bank history";
  if (name === "probe.release") return "Parked probe release";
  if (name === "funding.resume") return "Funding resume";
  if (name === "oauth.prune") return "OAuth client cleanup";
  if (name === "daily.maintenance") return "Daily maintenance";
  return name.replaceAll(".", " ").replaceAll("_", " ");
}

function activeRunLabel(purpose: string): string {
  return purpose.replaceAll("_", " ");
}

function explainWaitCause(waitCause: string): string {
  switch (waitCause) {
    case kernelWaitCause.enum.gate_contention:
      return "Waiting for a household write to finish";
    case kernelWaitCause.enum.coordinator_slots_full:
      return "Waiting for an import slot";
    case kernelWaitCause.enum.quiet_hours:
      return "Waiting for quiet hours to end";
    case kernelWaitCause.enum.sweep_turn:
      return "Waiting for the preceding Sweep";
    case kernelWaitCause.enum.configuration:
      return "Waiting for configuration to change";
    case kernelWaitCause.enum.rendition:
      return "Waiting for a device JPEG";
    case kernelWaitCause.enum.provider_capacity:
      return "Waiting to retry";
    case kernelWaitCause.enum.rate_limit:
    case kernelWaitCause.enum.rate_limited:
      return "Waiting for a provider rate limit";
    case kernelWaitCause.enum.in_flight:
      return "Waiting for its answers";
    default:
      return `Waiting for ${waitCause.replaceAll("_", " ")}`;
  }
}

const BACKGROUND_WORK_ACTIVE_RUN_LIMIT = 200;

export interface MachineryLiveState {
  passes: ScheduledPassEntry[];
  runs: ActiveRunSummary[];
  passesAvailable: boolean;
  runsAvailable: boolean;
  runsTruncated: boolean;
}

export async function readMachineryLiveStateFromStub(
  stub: {
    listScheduledPasses(): Promise<ScheduledPassEntry[]>;
    listRuns(options?: {
      includeFinished?: boolean;
      limit?: number;
    }): Promise<ActiveRunSummary[]>;
  } | null,
): Promise<MachineryLiveState> {
  if (!stub) {
    return {
      passes: [],
      runs: [],
      passesAvailable: false,
      runsAvailable: false,
      runsTruncated: false,
    };
  }
  const [passesResult, runsResult] = await Promise.allSettled([
    retryDoCall<ScheduledPassEntry[]>(() => stub.listScheduledPasses(), {
      maxAttempts: 2,
    }),
    retryDoCall<ActiveRunSummary[]>(
      () =>
        stub.listRuns({
          includeFinished: false,
          limit: BACKGROUND_WORK_ACTIVE_RUN_LIMIT + 1,
        }),
      {
        maxAttempts: 2,
      },
    ),
  ]);
  const passesAvailable = passesResult.status === "fulfilled";
  const runsAvailable = runsResult.status === "fulfilled";
  const rawRuns = runsAvailable ? runsResult.value : [];
  const runsTruncated = rawRuns.length > BACKGROUND_WORK_ACTIVE_RUN_LIMIT;
  return {
    passes: passesAvailable ? passesResult.value : [],
    runs: runsTruncated
      ? rawRuns.slice(0, BACKGROUND_WORK_ACTIVE_RUN_LIMIT)
      : rawRuns,
    passesAvailable,
    runsAvailable,
    runsTruncated,
  };
}

async function readMachineryLiveState(): Promise<MachineryLiveState> {
  return readMachineryLiveStateFromStub(getHouseholdMachineryStub());
}

type VisibleActiveRunRow = {
  id: string;
  shortcode: string;
  status: string;
  purpose: string;
  failureCode: string | null;
  retiredAt: Date | null;
  routine: boolean;
  admissionReason: string | null;
  slotYield: string | null;
  awaitingOutcome: boolean;
  controlledByViewer: boolean;
};

type SyntheticWorkRow = {
  item: BackgroundWorkItem;
  groupId: string;
  routine: boolean;
  createdAtMs: number;
  visibleEligibility: boolean;
  nextAt: string | null;
  nextRoutineAt: string | null;
};

type HistoryPassTarget = {
  shortcode: string | null;
  evidenceWait: boolean;
};

function explainScheduledPassReason(input: {
  pass: ScheduledPassEntry;
  state: BackgroundWorkItem["state"];
  isRoutine: boolean;
  routineAdmissionOpen: boolean;
  exhausted: boolean;
  retryExhausted: boolean;
  dueMs: number | null;
  nowMs: number;
  historyEvidenceWait: boolean;
}): string {
  const {
    pass,
    state,
    isRoutine,
    routineAdmissionOpen,
    exhausted,
    retryExhausted,
    dueMs,
    nowMs,
    historyEvidenceWait,
  } = input;
  if (state === "active") return "In progress";
  if (pass.waitCause === kernelWaitCause.enum.gate_contention) {
    return "Waiting for a household write to finish";
  }
  if (pass.waitCause === kernelWaitCause.enum.coordinator_slots_full) {
    return "Waiting for an import slot";
  }
  if (
    pass.waitCause === kernelWaitCause.enum.quiet_hours ||
    pass.yieldedToDaylight
  ) {
    return "Waiting for quiet hours to end";
  }
  if (
    pass.name === HOSTED_TURN_RETIREMENT_PASS &&
    pass.waitCause === kernelWaitCause.enum.in_flight
  ) {
    return "Waiting to check retained hosted responses";
  }
  if (
    pass.name === CLASSIFY_HISTORY &&
    (isEvidenceWaitCursor(pass.cursor) ||
      (pass.waitCause === null && historyEvidenceWait))
  ) {
    return "Waiting for statement evidence or a duplicate decision";
  }
  if (pass.state === "failed" || (exhausted && !retryExhausted)) {
    return "Attempt limit reached";
  }
  if (exhausted && retryExhausted) {
    return "Still failing · waiting for its next automatic retry";
  }
  if (pass.waitCause !== null && (dueMs === null || dueMs > nowMs)) {
    return explainWaitCause(pass.waitCause);
  }
  if (dueMs === null) return "Waiting for a dependency";
  if (
    dueMs > nowMs &&
    (pass.attempts > 0 || pass.transientFailures > 0 || pass.lastError !== null)
  ) {
    return "Retry backoff";
  }
  if (isRoutine && state === "waiting" && !routineAdmissionOpen) {
    return "Waiting for quiet hours to end";
  }
  return state === "eligible" ? "Ready to start" : "Waiting until eligible";
}

function buildScheduledPassRows(
  passes: readonly ScheduledPassEntry[],
  registry: KernelRegistry,
  viewerCanRunNow: boolean,
  routineAdmissionOpen: boolean,
  nowMs: number,
  historyTarget: HistoryPassTarget | null,
): SyntheticWorkRow[] {
  const rows: SyntheticWorkRow[] = [];
  for (const pass of passes) {
    if (pass.state === "idle") continue;
    const registered =
      registry.passes.has(pass.name) || pass.name === "calendar.invalidate";
    if (!registered) continue;

    const retryExhausted = Boolean(
      registry.passes.get(pass.name)?.retryExhausted,
    );
    const isRoutine = passWork.routine(pass);
    const workClass: "routine" | "immediate" = isRoutine
      ? "routine"
      : "immediate";
    const claimActive = passWork.leased(pass, nowMs);
    const exhausted = passWork.exhausted(pass);
    const passesAttemptGate = !exhausted || retryExhausted;
    const dueMs = pass.nextDueAt ? Date.parse(pass.nextDueAt) : null;
    const state: BackgroundWorkItem["state"] = claimActive
      ? "active"
      : (!isRoutine || routineAdmissionOpen) &&
          passesAttemptGate &&
          dueMs !== null &&
          dueMs <= nowMs &&
          pass.waitCause === null
        ? "eligible"
        : "waiting";

    const reason = explainScheduledPassReason({
      pass,
      state,
      isRoutine,
      routineAdmissionOpen,
      exhausted,
      retryExhausted,
      dueMs,
      nowMs,
      historyEvidenceWait: Boolean(historyTarget?.evidenceWait),
    });

    const label = scheduledPassLabel(pass.name);
    const id = passItemId(pass.name, pass.key);
    const visibleEligibility = passesAttemptGate;
    const canRunNow = viewerCanRunNow && scheduledPassCanRunNow(pass, nowMs);
    const record: BackgroundWorkItem["record"] =
      pass.name === CLASSIFY_HISTORY && historyTarget?.shortcode
        ? { entity: "sourceTransactionRecord", id: historyTarget.shortcode }
        : null;

    rows.push({
      item: {
        id,
        kind: "pass",
        label,
        producer: pass.name,
        workClass,
        actor: null,
        state,
        reason,
        canRunNow,
        eligibleAt: visibleEligibility ? pass.nextDueAt : null,
        record,
        run: null,
      },
      groupId: machineryGroupId(
        "pass",
        pass.name,
        label,
        isRoutine,
        state,
        reason,
      ),
      routine: isRoutine,
      createdAtMs: Date.parse(pass.updatedAt) || nowMs,
      visibleEligibility,
      nextAt:
        state === "active"
          ? pass.claimDeadline
          : state === "waiting" &&
              !isRoutine &&
              passesAttemptGate &&
              dueMs !== null &&
              dueMs > nowMs
            ? pass.nextDueAt
            : null,
      nextRoutineAt:
        state === "waiting" && isRoutine && passesAttemptGate
          ? pass.nextDueAt
          : null,
    });
  }
  return rows;
}

function buildActiveRunRows(
  summaries: readonly ActiveRunSummary[],
  visibleById: ReadonlyMap<string, VisibleActiveRunRow>,
  viewerCanRunNow: boolean,
  routineAdmissionOpen: boolean,
  nowMs: number,
): SyntheticWorkRow[] {
  const rows: SyntheticWorkRow[] = [];
  for (const summary of summaries) {
    if (summary.finishedAt !== null) continue;
    const owner = visibleById.get(summary.runId);
    if (!owner) continue;

    const isRoutine =
      owner.routine && !summary.waitingCause
        ? owner.routine
        : owner.routine &&
          (summary.yieldedToDaylight ||
            summary.waitingCause === kernelWaitCause.enum.quiet_hours);
    const workClass: "routine" | "immediate" = isRoutine
      ? "routine"
      : "immediate";
    const retryMs = summary.retryAt ? Date.parse(summary.retryAt) : null;
    const state: BackgroundWorkItem["state"] =
      summary.status === "running" && summary.waitingCause === null
        ? "active"
        : summary.status === "waiting" &&
            summary.waitingCause === null &&
            (!isRoutine || routineAdmissionOpen) &&
            retryMs !== null &&
            retryMs <= nowMs
          ? "eligible"
          : "waiting";

    let reason: string;
    if (state === "active") {
      reason = "In progress";
    } else if (owner.admissionReason === "database_retry") {
      reason = "Waiting to retry a database connection";
    } else if (
      retryMs === null &&
      owner.admissionReason ===
        mailboxDiscoveryProgress.shape.admissionRecovery.unwrap().shape.reason
          .enum.broad_busy
    ) {
      reason = "Waiting for the broad mailbox crawl to release its slot";
    } else if (retryMs !== null && retryMs > nowMs && owner.slotYield) {
      reason =
        owner.slotYield === "quiet_hours"
          ? "Waiting for quiet hours to end"
          : owner.slotYield === "classification"
            ? "Waiting for mail classification answers"
            : owner.slotYield === "retry"
              ? "Waiting for the next mail discovery retry"
              : `Waiting for mail slot ${owner.slotYield.replaceAll("_", " ")}`;
    } else if (
      summary.yieldedToDaylight ||
      summary.waitingCause === kernelWaitCause.enum.quiet_hours
    ) {
      reason = "Waiting for quiet hours to end";
    } else if (summary.waitingCause !== null) {
      reason = explainWaitCause(summary.waitingCause);
    } else if (owner.awaitingOutcome) {
      reason =
        "Waiting for the provider result or a member decision on the Run";
    } else if (retryMs === null) {
      reason = "Waiting for a dependency";
    } else if (isRoutine && !routineAdmissionOpen) {
      reason = "Waiting for quiet hours to end";
    } else if (state === "eligible") {
      reason = "Ready to start";
    } else {
      reason = "Waiting until eligible";
    }

    const label = activeRunLabel(summary.purpose);
    const id = runItemId(summary.purpose, summary.runId);
    const canRunNow = viewerCanRunNow && activeRunCanRunNow(owner, summary);

    rows.push({
      item: {
        id,
        kind: "run",
        label,
        producer: summary.purpose,
        workClass,
        actor: null,
        state,
        reason,
        canRunNow,
        eligibleAt: summary.retryAt,
        record: null,
        run: { entity: "run", id: owner.shortcode },
      },
      groupId: machineryGroupId(
        "run",
        summary.purpose,
        label,
        isRoutine,
        state,
        reason,
      ),
      routine: isRoutine,
      createdAtMs: Date.parse(summary.updatedAt) || nowMs,
      visibleEligibility: true,
      nextAt:
        state === "waiting" && !isRoutine && retryMs !== null && retryMs > nowMs
          ? summary.retryAt
          : null,
      nextRoutineAt: state === "waiting" && isRoutine ? summary.retryAt : null,
    });
  }
  return rows;
}

function buildSyntheticGroups(
  rows: readonly SyntheticWorkRow[],
): BackgroundWorkGroup[] {
  const byGroup = new Map<
    string,
    {
      sample: SyntheticWorkRow;
      rows: SyntheticWorkRow[];
    }
  >();
  for (const row of rows) {
    const existing = byGroup.get(row.groupId);
    if (existing) {
      existing.rows.push(row);
    } else {
      byGroup.set(row.groupId, { sample: row, rows: [row] });
    }
  }
  const groups: BackgroundWorkGroup[] = [];
  for (const [id, entry] of byGroup.entries()) {
    const first = entry.sample.item;
    const sortedTargets = [...entry.rows]
      .filter((r) => r.item.record !== null || r.item.run !== null)
      .sort(
        (a, b) =>
          Number(b.item.canRunNow) - Number(a.item.canRunNow) ||
          (a.item.eligibleAt ?? "").localeCompare(b.item.eligibleAt ?? "") ||
          a.item.id.localeCompare(b.item.id),
      );
    const seenTargets = new Set<string>();
    const samples: BackgroundWorkGroup["samples"] = [];
    for (const target of sortedTargets) {
      const targetKey = `${target.item.record?.entity ?? ""}:${target.item.record?.id ?? ""}:${target.item.run?.id ?? ""}`;
      if (seenTargets.has(targetKey)) continue;
      seenTargets.add(targetKey);
      samples.push({
        record: target.item.record,
        run: target.item.run,
        itemId: target.item.id,
        canRunNow: target.item.canRunNow,
      });
      if (samples.length >= 3) break;
    }
    const nextEligibleCandidates = entry.rows
      .filter((r) => r.visibleEligibility && r.item.state !== "active")
      .map((r) => r.item.eligibleAt)
      .filter((at): at is string => at !== null)
      .sort();
    groups.push({
      id,
      kind: first.kind,
      label: first.label,
      workClass: first.workClass,
      actor: first.actor,
      state: first.state,
      reason: first.reason,
      count: entry.rows.length,
      unknownTargetCount: entry.rows.filter(
        (r) => r.item.record === null && r.item.run === null,
      ).length,
      canRunNowCount: entry.rows.filter((r) => r.item.canRunNow).length,
      nextEligibleAt: nextEligibleCandidates[0] ?? null,
      samples,
    });
  }
  return groups;
}

/** Metadata only. Frozen provider inputs, cursors and raw failures stay in their owning reads. */
export async function readBackgroundWork(
  db: Database,
  viewer: ActorContext,
  input: {
    limit?: number;
    cursor?: string;
    summary?: boolean;
    itemId?: string;
    groupKey?: string;
  },
  now: Date = new Date(),
): Promise<BackgroundWork> {
  const cursor = input.cursor
    ? z
        .string()
        .transform((encoded, ctx) => {
          try {
            const decoded = groupCursor.decode(encoded);
            if (input.groupKey && decoded.group === input.groupKey)
              return decoded;
          } catch {
            // SILENT: invalid encoding and the wrong group share the same validation error.
          }
          ctx.addIssue({
            code: "custom",
            message: "Use a cursor from this Background Work group.",
            path: ["cursor"],
          });
          return z.NEVER;
        })
        .parse(input.cursor)
    : null;
  const limit = input.limit ?? 50;
  const pageOrder = input.groupKey
    ? sql`"itemId"`
    : sql`CASE state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
      "availableAt", "createdAt", kind, name, key`;
  const [kernel, controller, machinery] = await Promise.all([
    productionKernel(),
    viewer.runId ? undefined : loadRunController(db, viewer),
    readMachineryLiveState(),
  ]);
  const viewerCanRunNow = Boolean(controller);
  const observedAt = now.toISOString();
  const observed = sql`${observedAt}::timestamp`;
  const nowMs = now.getTime();
  const asks = [...kernel.registry.asks.values()].map(
    ({ feature, label, claimLimit }) => ({
      feature,
      label,
      partition: claimLimit?.partition,
      slots: claimLimit?.slots,
    }),
  );
  const recovery = askRecoveryPolicies(kernel.registry.asks.values());
  const runnerFeatures = runnerAskKinds(kernel.registry).map(
    (kind) => kind.feature,
  );
  const routineAdmissionOpen = !quietHoursEnd(now);
  const protectedFacts = [...kernel.registry.evidence.values()]
    .filter((evidence) => evidence.ownership)
    .map((evidence) => {
      const columns = getTableColumns(evidence.table);
      const visible = evidenceVisibleTo(evidence.ownership, viewer.userId);
      return sql`SELECT ref.kind, ref.id FROM candidate_evidence ref
        LEFT JOIN ${evidence.table} ON ${columns.id}=CASE WHEN pg_input_is_valid(ref.id, ${"uuid"}::text) THEN ref.id::uuid END
        WHERE ref.kind=${evidence.kind} AND (${columns.id} IS NULL OR NOT ${visible})`;
    });
  const hiddenFacts = sql.join(
    [
      ...protectedFacts,
      sql`SELECT ref.kind, ref.id FROM candidate_evidence ref WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify([...kernel.registry.evidence.keys()])}::jsonb) registered(kind)
      WHERE registered.kind=ref.kind
    )`,
    ],
    sql` UNION ALL `,
  );
  const capabilityScopes = [...kernel.registry.machinery.values()].flatMap(
    (capability) =>
      [
        ...(capability.owning ? [capability.owning] : []),
        ...(capability.scopes ?? []),
      ].map((kind) => ({
        kind,
        entity: capability.entity,
      })),
  );
  const evidenceEntities = new Map(
    [...kernel.registry.evidence.values()].flatMap((evidence) =>
      evidence.entity
        ? [[getTableName(evidence.table), evidence.entity] as const]
        : [],
    ),
  );
  const consumerScopes = [
    { kind: "bankEvent", entity: "sourceTransactionRecord" },
    ...capabilityScopes,
    ...[...kernel.registry.reconcilers.values()].flatMap((reconciler) =>
      reconciler.writes.flatMap((target) => {
        const entity = target.entity ?? evidenceEntities.get(target.name);
        return entity ? [{ kind: reconciler.scope, entity }] : [];
      }),
    ),
  ];
  // A targeted control lookup resolves the same visibility rules for just its candidate.
  const itemId = input.itemId;
  const recovering = sql`"waitCause" IN ('late_answer_check', 'late_answer_cache', 'hosted_answer_publication')`;
  const waitingOnRun = sql`"waitCause" = 'run_paused'`;
  const autoRetry = sql`"waitCause" IN ('pass_retry', ${"attempt_limit_retrying"})`;
  const passesAttemptGate = sql`(attempts<maximum OR kind = ${"scope"} OR ${autoRetry})`;
  const visibleEligibility = sql`(${recovering} OR ${waitingOnRun}
    OR ((runnable OR "waitCause"='hosted_run_pass') AND NOT uncertain AND ${passesAttemptGate}))`;
  const groupId = sql`md5(jsonb_build_array(kind, name, label, routine, state, reason)::text)`;
  const activeRunIds = machinery.runs
    .filter((entry) => entry.finishedAt === null)
    .map((entry) => entry.runId);
  const hasLiveHistoryPass = machinery.passes.some(
    (entry) => entry.state !== "idle" && entry.name === CLASSIFY_HISTORY,
  );

  const [read, visibleActiveRunsResult, historyTargetResult] =
    await Promise.all([
      repositoryQueries(db).execute<{
        items: unknown;
        groups: unknown;
        count: number;
        imagesWaitingForDevice: number | null;
        nextAt: string | null;
        nextRoutineAt: string | null;
      }>(sql`
      WITH consumers AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(consumerScopes)}::jsonb) c(kind text, entity text)),
      kernel_work AS NOT MATERIALIZED (${kernelWorkRows(runnerFeatures, recovery, kernel.registry.reconcilers.keys(), itemId)}),
      ask_rows AS NOT MATERIALIZED (
        SELECT a.*, a.name AS feature, a.key AS "inputHash", a."lastError" IS NOT NULL AS retrying
        FROM kernel_work a WHERE a.type = ${"ask"}
      ), open_asks AS MATERIALIZED (
        SELECT a.*, NULL::text AS "retryReason" FROM ask_rows a WHERE a.state <> ${"unknown"} AND NOT a.settled
        UNION ALL
        SELECT a.*, s."firstGap" FROM "ScopeState" s
        JOIN LATERAL (
          SELECT * FROM ask_rows a WHERE a.id = CASE WHEN pg_input_is_valid(s."scopeKey", ${"uuid"}) THEN s."scopeKey"::uuid END
            AND a.state = ${"unknown"}
          OFFSET 0
        ) a ON true
        WHERE s."scopeKind" = ${unknownAskScope}
          AND ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
      ), retry_reasons AS MATERIALIZED (
        SELECT hash, g.gap->>'input' AS reason
        FROM (${memberAskRetryGaps(controller?.ledgerPartyId ?? null)}) g
        CROSS JOIN LATERAL jsonb_array_elements_text(g.gap->'inputHashes') ref(hash)
      ), candidate_ask_links AS MATERIALIZED (
        SELECT s."askId", s."scopeKind", s."scopeKey", s."runId", s."createdAt"
        FROM open_asks a JOIN LATERAL (
          SELECT * FROM "AskScope" s WHERE s."askId"=a.id AND s."cancelledAt" IS NULL OFFSET 0
        ) s ON true
      ), history_rows AS (
        SELECT DISTINCT ON (s."scopeKey") s."scopeKey" AS id,
          coalesce((stored.gap->>'since')::timestamp, s."reconciledAt", s."inputsChangedAt", now()) AS at,
          CASE WHEN stored.gap->>'input' = ${STALE_STATEMENT_OBSERVATION}
            THEN 'Waiting for fresh acceptance of the current observation'
            ELSE stored.gap->>'input' END AS reason
        FROM "ScopeState" s
        JOIN LATERAL (
          SELECT 1 FROM "SourceTransactionRecord" o
          WHERE o.id = CASE WHEN pg_input_is_valid(s."scopeKey", ${"uuid"}) THEN s."scopeKey"::uuid END
            AND o.id = o."eventId" AND o."retiredAt" IS NULL AND o."withdrawnAt" IS NULL AND o."supersededByEventId" IS NULL
            AND o.disposition = ${"open"} OFFSET 0
        ) live ON true CROSS JOIN LATERAL jsonb_array_elements(s.gaps) stored(gap)
        WHERE ${openScopeWorkWhere(sql`s.gaps`, sql`s."mergedIntoKey"`)}
          AND s."scopeKind" IN (${STATEMENT_HISTORY_FAILURE_SCOPE}, ${"bankEvent"})
          AND (s."scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE}
            OR (s."scopeKind" = 'bankEvent' AND (
              stored.gap->>'cohort' = ${STALE_STATEMENT_ACCEPTANCE}
              OR stored.gap->>'input' IN (${STALE_STATEMENT_ACCOUNT}, ${STALE_STATEMENT_OBSERVATION})
            )))
          ${itemId ? sql`AND md5('scope:bankEvent:' || s."scopeKey")=${itemId}` : sql``}
        ORDER BY s."scopeKey", (s."scopeKind" = ${STATEMENT_HISTORY_FAILURE_SCOPE}) DESC
      ), candidate_scopes AS MATERIALIZED (
        SELECT name AS "scopeKind", key AS "scopeKey" FROM kernel_work WHERE type = ${"scope"}
        UNION SELECT "scopeKind", "scopeKey" FROM candidate_ask_links
        UNION SELECT 'bankEvent',id::text FROM history_rows
      ), candidate_evidence AS MATERIALIZED (
        SELECT DISTINCT input->${"fact"}::text->>${"kind"}::text AS kind, input->${"fact"}::text->>${"id"}::text AS id
        FROM candidate_scopes c JOIN LATERAL (
          SELECT s.inputs FROM "ScopeState" s
          WHERE s."scopeKind"=c."scopeKind" AND s."scopeKey"=c."scopeKey" OFFSET 0
        ) s ON true
        CROSS JOIN LATERAL jsonb_array_elements(s.inputs) input WHERE input->>${"kind"}::text=${"evidence"}::text
      ), candidate_records AS MATERIALIZED (
        SELECT c."scopeKind", c."scopeKey", k.entity, k."entityId" AS id FROM candidate_scopes c
        JOIN LATERAL (
          SELECT k.entity, k."entityId" FROM "RecordKey" k
          WHERE k."scopeKind"=c."scopeKind" AND k."scopeKey"=c."scopeKey"
            AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL OFFSET 0
        ) k ON true
        UNION
        SELECT c."scopeKind", c."scopeKey", consumer.entity,
          CASE WHEN pg_input_is_valid(c."scopeKey", ${"uuid"}::text) THEN c."scopeKey"::uuid END
        FROM candidate_scopes c JOIN consumers consumer ON consumer.kind=c."scopeKind"
        UNION
        SELECT c."scopeKind", c."scopeKey", split_part(c."scopeKey", ':', 1),
          CASE WHEN pg_input_is_valid(split_part(c."scopeKey", ':', 2), ${"uuid"}::text) THEN split_part(c."scopeKey", ':', 2)::uuid END
        FROM candidate_scopes c WHERE c."scopeKind" IN (${"fields"}::text, ${"quality"}::text)
        UNION
        SELECT c."scopeKind", c."scopeKey", ${"run"}::text,
          CASE WHEN pg_input_is_valid(c."scopeKey", ${"uuid"}::text) THEN c."scopeKey"::uuid END
        FROM candidate_scopes c WHERE c."scopeKind"=${"run"}::text
      ), ready_preparations AS MATERIALIZED (
        SELECT w."runId" AS id, w."startedAt" FROM (${preparedImportWorkSql()}) w
        JOIN "Run" r ON r.id = w."runId"
        WHERE w.ready AND ${workRunVisibleTo(sql`r`, viewer.userId)}
      ), candidate_runs AS MATERIALIZED (
        SELECT id FROM ready_preparations
        UNION SELECT "runId" FROM candidate_ask_links WHERE "runId" IS NOT NULL
        UNION SELECT target.id FROM candidate_records target WHERE target.entity=${"run"}::text AND target.id IS NOT NULL
      ), visible_runs AS MATERIALIZED (
        SELECT r.id, r.shortcode, r.status, r.purpose, r."failureCode", r."retiredAt", r."deletedAt", r."commitSeq",
          (r.status=${runStatus.enum.paused} AND r."failureCode"=${RUN_ASK_OUTCOME_WAIT}) AS "awaitingOutcome"
        FROM candidate_runs candidate JOIN LATERAL (
          SELECT r.* FROM "Run" r WHERE r.id=candidate.id
            AND ${notDeleted("r")} AND ${workRunVisibleTo(sql`r`, viewer.userId)}
          OFFSET 0
        ) r ON true
      ), hidden_facts AS (${hiddenFacts}),
      hidden_scopes AS (
        SELECT DISTINCT c."scopeKind", c."scopeKey" FROM candidate_scopes c JOIN LATERAL (
          SELECT s.inputs FROM "ScopeState" s WHERE s."scopeKind"=c."scopeKind" AND s."scopeKey"=c."scopeKey" OFFSET 0
        ) s ON true
        CROSS JOIN LATERAL jsonb_array_elements(s.inputs) input
        JOIN hidden_facts h ON h.kind=input->${"fact"}::text->>${"kind"}::text AND h.id=input->${"fact"}::text->>${"id"}::text
        WHERE input->>${"kind"}::text=${"evidence"}::text
        UNION
        SELECT target."scopeKind", target."scopeKey" FROM candidate_records target
        JOIN LATERAL (
          SELECT 1 FROM "Email" email
          LEFT JOIN "LedgerParty" party ON party.id=email."ledgerPartyId" AND ${notDeleted("party")}
          WHERE target.entity=${"email"}::text AND target.id=email.id
            AND ${notDeleted("email")} AND party."userId" IS DISTINCT FROM ${viewer.userId}
          OFFSET 0
        ) forbidden ON true
        UNION
        SELECT target."scopeKind", target."scopeKey" FROM candidate_records target
        WHERE target.entity=${"run"}::text AND NOT EXISTS (SELECT 1 FROM visible_runs r WHERE r.id=target.id)
      ), first_visible_ask_link AS (
        SELECT DISTINCT ON (s."askId") s."askId", s."runId", s."scopeKind", s."scopeKey"
        FROM candidate_ask_links s JOIN open_asks a ON a.id=s."askId"
        LEFT JOIN visible_runs requester ON requester.id=s."runId"
        WHERE NOT EXISTS (
          SELECT 1 FROM hidden_scopes h WHERE h."scopeKind"=s."scopeKind" AND h."scopeKey"=s."scopeKey"
        ) AND (s."runId" IS NULL OR requester.id IS NOT NULL)
        ORDER BY s."askId",
          CASE WHEN NOT (${askFeatureIn(sql`a`, recovery.runOwned)}) THEN 0
            WHEN ${askRunCanProduce("requester", askRunOwnerMode(sql`a`, recovery))} THEN 0
            WHEN requester.status IN (${runStatus.enum.paused}, ${runStatus.enum.paused_auth}, ${runStatus.enum.paused_offline}) THEN 1 ELSE 2 END,
          s."createdAt", s."scopeKind", s."scopeKey"
      ), retiring_hosted_turns AS MATERIALIZED (
        ${retiringHostedTurnsFor(sql`
          SELECT a.id FROM open_asks a JOIN first_visible_ask_link link ON link."askId"=a.id
          WHERE a.feature = ${PURCHASE_AGENT_TURN_FEATURE}`)}
      ), visible_asks AS MATERIALIZED (
        SELECT a.*, link."runId" AS "waitingRunId", link."scopeKind", link."scopeKey",
          (${askFeatureIn(sql`a`, recovery.runOwned)} AND ${askRunPaused(sql`a`, askRunOwnerMode(sql`a`, recovery))}) AS "runPaused",
          ${terminalAskRecovery(sql`a`, recovery)} AS "lateAnswerCheck",
          retiring.id IS NOT NULL AS "retiringHostedTurn"
        FROM open_asks a JOIN first_visible_ask_link link ON link."askId"=a.id
        LEFT JOIN retiring_hosted_turns retiring ON retiring.id=a.id
      ), first_record AS (
        SELECT DISTINCT ON (target."scopeKind", target."scopeKey") target."scopeKind", target."scopeKey", e.kind, e.shortcode, e.id
        FROM candidate_records target
        JOIN LATERAL (
          SELECT e.kind, e.shortcode, e.id FROM "Entity" e
          WHERE e.id=target.id AND e.kind=target.entity AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL OFFSET 0
        ) e ON true
        ORDER BY target."scopeKind", target."scopeKey", e.kind, e.shortcode
      ),
      asks AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(asks)}::jsonb) AS a(feature text, label text, partition text, slots int)),
      ask_slot_labels AS MATERIALIZED (
        SELECT asks.feature, CASE WHEN slots.running >= asks.slots
          THEN format('Queued behind %s running (limit %s)', slots.running, asks.slots)
          ELSE 'Waiting for the next Cubby slot check' END AS detail
        FROM asks CROSS JOIN LATERAL (
          SELECT ${livePartitionClaims(sql`asks.partition`, observed)} AS running OFFSET 0
        ) slots WHERE EXISTS (
          SELECT 1 FROM visible_asks a WHERE a.feature=asks.feature AND a."claimPartition"=asks.partition
            AND a."waitCause" = ${kernelWaitCause.enum.provider_capacity} AND NOT a.retrying
        )
      ),
      work AS (
        SELECT CASE WHEN d.attempts >= d."maxAttempts" AND NOT d.runnable
          THEN ${"finding"}::text ELSE ${"scope"}::text END AS kind,
          d.name, d.key,
          CASE WHEN d.attempts >= d."maxAttempts" AND NOT d.runnable THEN 'Work health · ' || d.name
            ELSE 'Record reconciliation' END AS label, nullif(${freeAt(sql`d`)}, 'infinity'::timestamp) AS "availableAt", d."claimDeadline", d."claimToken", CASE WHEN d.attempts >= d."maxAttempts" AND NOT d.runnable THEN coalesce(
            (SELECT s."errorClass" FROM "ScopeState" s WHERE s."scopeKind"=d.name AND s."scopeKey"=d.key), ${"unclassified"}::text
          ) ELSE d."waitCause" END, d.attempts,
          d."maxAttempts" AS maximum, false AS uncertain, NULL::uuid AS "runId",
          d.name AS "scopeKind", d.key AS "scopeKey", d."createdAt", d.routine, d.runnable AS runnable, false AS settling,
          d."lastError" IS NOT NULL AS retrying, (${viewerCanRunNow} AND ${scopeCanRunNow(sql`d`, sql`now()`)}) AS "actionable"
        FROM kernel_work d
        WHERE d.type = ${"scope"} AND (${JSON.stringify([...kernel.registry.reconcilers.keys()])}::jsonb ? d.name OR d.attempts >= d."maxAttempts")
          AND NOT EXISTS (SELECT 1 FROM history_rows h WHERE d.name='bankEvent' AND d.key=h.id::text)
        UNION ALL
        SELECT ${"scope"}::text,'bankEvent',h.id,'Accepted bank history',NULL,
          NULL,NULL,h.reason,0,1,
          false,NULL,'bankEvent',h.id,h.at,true,false,false,false,false FROM history_rows h
        UNION ALL
        SELECT ${"run"}::text, 'preparedImport', r.id::text, 'Prepared imports', NULL,
          NULL,NULL,${PREPARED_IMPORT_WAIT},0,1,false,r.id,NULL,NULL,r."startedAt",false,false,false,false,false
        FROM ready_preparations r
        UNION ALL
        SELECT ${"ask"}::text, a.feature, a.id::text, asks.label,
          CASE WHEN a."retiringHostedTurn" THEN NULL
            WHEN a."lateAnswerCheck" THEN ${terminalAskRecoveryAt(sql`a`, observed)}
            WHEN a.state=${askState.enum.sent} AND (NOT a."runPaused" OR a."claimDeadline" > ${observed}) THEN a."claimDeadline"
            WHEN NOT a."runPaused" THEN nullif(${freeAt(sql`a`)}, 'infinity'::timestamp) END,
          a."claimDeadline", a."claimToken",
          CASE WHEN a."retiringHostedTurn" THEN 'hosted_turn_retirement'
            WHEN a."lateAnswerCheck" AND a."waitCause" = ${"in_flight"} THEN 'late_answer_cache'
            WHEN a."lateAnswerCheck" THEN 'late_answer_check'
            WHEN a.hosted AND a.state = ${askState.enum.sent} AND a."waitCause" = ${"in_flight"} THEN 'hosted_answer_publication'
            WHEN a."runPaused" AND producer.id IS NULL THEN 'run_paused_member'
            WHEN a."runPaused" THEN 'run_paused'
            WHEN ${askFeatureIn(sql`a`, recovery.retainedMail)}
              AND a."availableAt"='infinity'::timestamp AND a."waitCause" IS NULL THEN 'retained_original'
            WHEN a.feature = ${PURCHASE_AGENT_TURN_FEATURE} AND producer.id IS NULL THEN 'hosted_run_replay'
            WHEN asks.partition=a."claimPartition" AND NOT a.retrying AND a."waitCause" = ${kernelWaitCause.enum.provider_capacity} THEN 'claim_slots'
            ELSE coalesce(retry.reason, a."retryReason", a."waitCause",
              CASE WHEN producer.id IS NOT NULL AND a.state=${askState.enum.queued} THEN 'hosted_run_pass' END) END, a.attempts,
          a."maxAttempts", a.state=${askState.enum.unknown}, a."waitingRunId", a."scopeKind", a."scopeKey", a."createdAt",
          a."lateAnswerCheck" OR (a.runnable AND a.routine),
          a.runnable, a.state=${askState.enum.sent}, a.retrying, false
        FROM visible_asks a JOIN asks ON asks.feature=a.feature
        LEFT JOIN visible_runs producer ON (a.hosted OR a."runPaused")
          AND producer.id=a."waitingRunId"
          AND producer."commitSeq" IS NOT NULL
          AND producer."retiredAt" IS NULL
          AND producer.status IN (${runStatus.enum.running}, ${runStatus.enum.paused}, ${runStatus.enum.paused_auth})
        LEFT JOIN retry_reasons retry ON retry.hash=a."inputHash"
      ), visible AS MATERIALIZED (
        SELECT w.*, r."awaitingOutcome", r.shortcode AS "runCode", entity.kind AS "recordKind", entity.shortcode AS "recordCode"
        FROM work w
        LEFT JOIN visible_runs r ON r.id=w."runId"
        LEFT JOIN first_record entity ON entity."scopeKind"=w."scopeKind" AND entity."scopeKey"=w."scopeKey"
        WHERE (w."runId" IS NULL OR r.id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM hidden_scopes h WHERE h."scopeKind"=w."scopeKind" AND h."scopeKey"=w."scopeKey")
        AND NOT EXISTS (
          SELECT 1 FROM "Email" mail JOIN "LedgerParty" owner ON owner.id=mail."ledgerPartyId"
          WHERE ${notDeleted("mail")} AND ${notDeleted("owner")} AND mail.id=entity.id AND entity.kind=${"email"}::text AND owner."userId" IS DISTINCT FROM ${viewer.userId}
          OFFSET 0
        )
      ), classified AS (
        SELECT *, CASE WHEN kind <> ${"finding"}::text AND NOT uncertain AND "claimToken" IS NOT NULL AND "claimDeadline">${observed}
            AND "waitCause" IS DISTINCT FROM 'hosted_answer_publication' THEN ${"active"}::text
          WHEN runnable AND (NOT routine OR ${routineAdmissionOpen}) AND ${passesAttemptGate} AND NOT uncertain AND "availableAt"<=${observed} THEN ${"eligible"}::text
          ELSE ${"waiting"}::text END AS state FROM visible
      ), explained AS MATERIALIZED (
        SELECT *,
          md5(kind || ':' || name || ':' || key) AS "itemId",
          CASE WHEN state=${"active"}::text THEN 'In progress'
            WHEN "waitCause" = ${kernelWaitCause.enum.gate_contention} THEN 'Waiting for a household write to finish'
            WHEN "waitCause" = ${kernelWaitCause.enum.coordinator_slots_full} THEN 'Waiting for an import slot'
            WHEN "waitCause" = ${kernelWaitCause.enum.quiet_hours} AND "availableAt" > now() THEN 'Waiting for quiet hours to end'
            WHEN "waitCause" = 'late_answer_check' THEN 'Checking for a late answer'
            WHEN "waitCause" = 'late_answer_cache' THEN 'Waiting for the late-answer cache'
            WHEN "waitCause" = 'hosted_answer_publication' THEN 'Waiting to publish the retained model response'
            WHEN "waitCause" = 'retained_original' THEN 'Waiting for the original Email to be retained'
            WHEN "waitCause" = 'run_paused_member' OR (${waitingOnRun} AND "availableAt" IS NULL)
              THEN 'Open the Run to resolve its pause'
            WHEN "waitCause" = 'run_paused' THEN 'Waiting for its Run to resume'
            WHEN "waitCause" = 'hosted_turn_retirement' THEN 'Waiting for Run retirement to check the retained response'
            WHEN "waitCause" = 'hosted_run_replay' THEN 'Waiting for the Run to file the model turn again'
            WHEN "waitCause" = 'hosted_run_pass' THEN 'Waiting for its Run to resume the model turn'
            WHEN uncertain THEN coalesce("waitCause", 'Retry state is being published')
            WHEN settling THEN 'Waiting for an answer or claim recovery'
            WHEN kind = ${"finding"}::text THEN 'Attempt limit reached · ' || "waitCause"
            WHEN label = 'Accepted bank history' THEN "waitCause"
            WHEN NOT coalesce(${passesAttemptGate}, false) THEN 'Attempt limit reached'
            WHEN kind=${"run"}::text THEN "waitCause"
            WHEN "waitCause" IS NOT NULL AND ("availableAt" IS NULL OR "availableAt">${observed}) THEN
              CASE "waitCause" WHEN 'statement_evidence' THEN 'Waiting for statement evidence or a duplicate decision'
                WHEN 'mail_broad_slot' THEN 'Waiting for the broad mailbox crawl to release its slot'
                WHEN 'mail_database_retry' THEN 'Waiting to retry a database connection'
                WHEN 'mail_slot_quiet_hours' THEN 'Waiting for quiet hours to end'
                WHEN 'mail_slot_classification' THEN 'Waiting for mail classification answers'
                WHEN 'mail_slot_retry' THEN 'Waiting for the next mail discovery retry'
                WHEN ${kernelWaitCause.enum.sweep_turn} THEN 'Waiting for the preceding Sweep'
                WHEN ${kernelWaitCause.enum.configuration} THEN 'Waiting for configuration to change'
                WHEN ${kernelWaitCause.enum.rendition} THEN 'Waiting for a device JPEG'
                WHEN ${kernelWaitCause.enum.provider_capacity} THEN 'Waiting to retry'
                WHEN ${kernelWaitCause.enum.rate_limit} THEN 'Waiting for a provider rate limit'
                WHEN 'claim_slots' THEN 'Waiting for a Cubby slot'
                WHEN 'pass_retry' THEN 'Waiting for its next automatic retry'
                WHEN ${"attempt_limit_retrying"} THEN 'Still failing · waiting for its next automatic retry'
                WHEN ${"in_flight"}::text THEN 'Waiting for its answers'
                ELSE 'Waiting for ' || replace("waitCause", '_', ' ') END
            WHEN NOT runnable THEN 'No automatic producer is scheduled'
            WHEN "availableAt" IS NULL THEN 'Waiting for a dependency'
            WHEN "availableAt">${observed} AND (attempts>0 OR retrying) THEN 'Retry backoff'
            WHEN routine AND state=${"waiting"}::text AND (
              NOT ${routineAdmissionOpen}
            ) THEN 'Waiting for quiet hours to end'
            WHEN state=${"eligible"}::text THEN 'Ready to start' ELSE 'Waiting until eligible' END AS reason,
          coalesce("actionable" AND
            (kind=${"scope"}::text AND "recordCode" IS NOT NULL AND "recordKind"<>${"run"}::text), false) AS "canRunNow"
        FROM classified
      ), selected AS NOT MATERIALIZED (
        SELECT explained.*, coalesce(slot.detail, explained.reason) AS "displayReason"
        FROM explained
        LEFT JOIN ask_slot_labels slot ON kind = ${"ask"} AND name=slot.feature AND explained.reason='Waiting for a Cubby slot'
        WHERE true
          ${input.groupKey ? sql`AND ${groupId}=${input.groupKey}` : sql``}
          ${input.itemId ? sql`AND "itemId"=${input.itemId}` : sql``}
      ), for_group AS MATERIALIZED (
        SELECT kind, name, label, routine, state, "displayReason" AS reason, "recordKind", "recordCode", "runCode", "availableAt",
          "itemId", "canRunNow", ${visibleEligibility} AS "visibleEligibility",
          ${groupId} AS "groupId"
        FROM selected ${input.itemId ? sql`WHERE false` : sql``}
      ), group_rollups AS (
        SELECT "groupId", kind, name, label, routine, state, reason, count(*)::int AS count,
          count(*) FILTER (WHERE "recordCode" IS NULL AND "runCode" IS NULL)::int AS unknown,
          count(*) FILTER (WHERE "canRunNow")::int AS actionable,
          min("availableAt") FILTER (WHERE "visibleEligibility" AND state<>${"active"}::text) AS "nextEligibleAt"
        FROM for_group GROUP BY "groupId", kind, name, label, routine, state, reason
      ), distinct_group_targets AS (
        SELECT DISTINCT ON ("groupId", "recordKind", "recordCode", "runCode")
          "groupId", "recordKind", "recordCode", "runCode", "availableAt", "itemId", "canRunNow"
        FROM for_group WHERE "recordCode" IS NOT NULL OR "runCode" IS NOT NULL
        ORDER BY "groupId", "recordKind", "recordCode", "runCode", "canRunNow" DESC, "availableAt", "itemId"
      ), ranked_group_targets AS (
        SELECT *, row_number() OVER (PARTITION BY "groupId"
          ORDER BY "canRunNow" DESC, "availableAt", "recordKind", "recordCode", "runCode") AS rank FROM distinct_group_targets
      ), group_samples AS (
        SELECT "groupId", jsonb_agg(jsonb_build_object(
          ${"record"}::text, CASE WHEN "recordCode" IS NOT NULL THEN jsonb_build_object(${"entity"}::text, "recordKind", ${"id"}::text, "recordCode") END,
          ${"run"}::text, CASE WHEN "runCode" IS NOT NULL THEN jsonb_build_object(${"entity"}::text, ${"run"}::text, ${"id"}::text, "runCode") END,
          ${"itemId"}::text, "itemId", ${"canRunNow"}::text, "canRunNow"
        ) ORDER BY rank) AS samples
        FROM ranked_group_targets WHERE rank<=3 GROUP BY "groupId"
      ), page AS (
        SELECT * FROM selected WHERE ${input.summary ? sql`false` : sql`true`}
        ${cursor ? sql`AND "itemId" > ${cursor.after}` : sql``}
        ORDER BY ${pageOrder} LIMIT ${input.groupKey ? limit + 1 : limit}
      )
      SELECT (SELECT count(*)::int FROM selected) AS count,
        ${
          input.groupKey || input.itemId
            ? sql`NULL`
            : sql`(
          SELECT count(DISTINCT j."imageId")::int
          FROM "ImageProcessingJob" j
          JOIN "Image" i ON i.id = j."imageId" AND ${notDeleted("i")}
            AND i.status = ${ImageStatus.enum.UPLOADED} AND i.sha256 = j."sourceContentHash"
          WHERE ${notDeleted("j")} AND j.state = ${imageProcessingJobState.enum.pending}
            AND j.lane = ${"device"} AND j."leaseUntil" IS NULL AND j."runAt" <= ${observed}
            AND (j."supersededAt" IS NULL OR (
              j.kind = ${imageProcessingJobKind.enum.describe_image}
              AND j."processorRevision" = ${IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION}
            ))
            AND NOT EXISTS (SELECT 1 FROM "Ask" a
              WHERE a.id = j."askId" AND ${askWork.open.sql(sql`a`)})
        )`
        } AS "imagesWaitingForDevice",
        (SELECT ${isoText(sql`min(at)`)} FROM (
          SELECT CASE WHEN settling THEN greatest("availableAt", ${observed}) ELSE "availableAt" END AS at
          FROM classified WHERE state=${"waiting"}::text AND NOT routine AND NOT uncertain
            AND (settling OR (runnable AND ${passesAttemptGate})) AND (settling OR "availableAt">${observed})
          UNION ALL SELECT "claimDeadline" FROM classified WHERE state=${"active"}::text
        ) relevant) AS "nextAt",
        (SELECT ${isoText(sql`min("availableAt")`)} FROM classified
          WHERE state=${"waiting"}::text AND routine AND (${recovering} OR (runnable AND ${passesAttemptGate} AND NOT uncertain))) AS "nextRoutineAt",
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          ${"id"}::text, g."groupId", ${"kind"}::text, g.kind, ${"label"}::text, g.label, ${"workClass"}::text, CASE WHEN g.routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
          ${"actor"}::text, CASE WHEN (g.kind=${"run"}::text AND g.name <> ${"preparedImport"}) OR g.name IN (${"image.process"}, ${"image.process.lift"}) THEN ${"agent"}::text END, ${"state"}::text, g.state, ${"reason"}::text, g.reason, ${"count"}::text, g.count, ${"unknownTargetCount"}::text, g.unknown,
          ${"canRunNowCount"}::text, g.actionable, ${"nextEligibleAt"}::text, ${isoText(sql`g."nextEligibleAt"`)}, ${"samples"}::text, coalesce(s.samples, '[]'::jsonb)
        ) ORDER BY CASE g.state WHEN ${"active"}::text THEN 0 WHEN ${"eligible"}::text THEN 1 ELSE 2 END,
          g."nextEligibleAt", g.label, g.reason, g."groupId")
        FROM group_rollups g LEFT JOIN group_samples s USING ("groupId")), '[]'::jsonb) AS groups,
        coalesce((SELECT jsonb_agg(jsonb_build_object(
          ${"id"}::text, "itemId", ${"kind"}::text, kind, ${"label"}::text, label, ${"producer"}::text, name,
          ${"workClass"}::text, CASE WHEN routine THEN ${"routine"}::text ELSE ${"immediate"}::text END,
          ${"actor"}::text, CASE WHEN (kind=${"run"}::text AND name <> ${"preparedImport"}) OR name IN (${"image.process"}, ${"image.process.lift"}) THEN ${"agent"}::text END, ${"state"}::text, state, ${"reason"}::text, "displayReason", ${"canRunNow"}::text, "canRunNow",
          ${"eligibleAt"}::text, CASE WHEN ${visibleEligibility} THEN ${isoText(sql`"availableAt"`)} END,
          ${"record"}::text, CASE WHEN "recordCode" IS NULL THEN NULL ELSE jsonb_build_object(${"entity"}::text, "recordKind", ${"id"}::text, "recordCode") END,
          ${"run"}::text, CASE WHEN "runCode" IS NULL THEN NULL ELSE jsonb_build_object(${"entity"}::text, ${"run"}::text, ${"id"}::text, "runCode") END
        ) ORDER BY ${pageOrder}) FROM page), '[]'::jsonb) AS items
    `),
      activeRunIds.length > 0
        ? repositoryQueries(db).execute<VisibleActiveRunRow>(sql`
          SELECT r.id::text AS id, r.shortcode, r.status, r.purpose, r."failureCode", r."retiredAt", r.routine,
            CASE WHEN r."failureCode"=${MAIL_DISCOVERY_ADMISSION_WAIT}
              AND r.progress #>> '{databaseRetry,until}' > ${isoText(observed)}
              THEN 'database_retry' ELSE r.progress #>> '{admissionRecovery,reason}' END AS "admissionReason",
            r.progress->>'slotYield' AS "slotYield",
            (r.status=${runStatus.enum.paused} AND r."failureCode"=${RUN_ASK_OUTCOME_WAIT}) AS "awaitingOutcome",
            ${workflowRunControlledBy(sql`r."actorUserId"`, sql`party."userId"`, viewer.userId)} AS "controlledByViewer"
          FROM "Run" r
          LEFT JOIN "LedgerParty" party ON party.id = r."ledgerPartyId" AND ${notDeleted("party")}
          WHERE r.id = ANY(${textArrayParam(activeRunIds)}::uuid[])
            AND ${notDeleted("r")}
            AND r."retiredAt" IS NULL
            AND NOT (r.status = ANY(${textArrayParam(ENDED_RUN_STATUSES)}))
            AND ${workRunVisibleTo(sql`r`, viewer.userId)}
            AND NOT coalesce(${parkedMailDiscoveryPredicate({ purpose: sql`r.purpose`, status: sql`r.status`, failureCode: sql`r."failureCode"` })}, false)
        `)
        : Promise.resolve<{ rows: VisibleActiveRunRow[] }>({ rows: [] }),
      hasLiveHistoryPass
        ? repositoryQueries(db).execute<HistoryPassTarget>(sql`
          SELECT e.shortcode,
            coalesce(s.cursor->>'evidenceWait' = 'true', false) AS "evidenceWait"
          FROM "StatementHistorySelection" s
          LEFT JOIN "Entity" e
            ON e.id = CASE WHEN pg_input_is_valid(s.cursor->>'active', ${"uuid"}::text) THEN (s.cursor->>'active')::uuid END
            AND e.kind = ${"sourceTransactionRecord"}::text
            AND ${notDeleted("e")}
            AND e."mergedIntoId" IS NULL
          WHERE s."doneAt" IS NULL
          ORDER BY (e.shortcode IS NOT NULL) DESC, s."createdAt" ASC, s.selection ASC
          LIMIT 1
        `)
        : Promise.resolve<{ rows: HistoryPassTarget[] }>({ rows: [] }),
    ]);

  const visibleActiveRuns = new Map(
    visibleActiveRunsResult.rows.map((row) => [row.id, row]),
  );
  const historyTarget = historyTargetResult.rows[0] ?? null;
  const allSyntheticRows = [
    ...buildScheduledPassRows(
      machinery.passes,
      kernel.registry,
      viewerCanRunNow,
      routineAdmissionOpen,
      nowMs,
      historyTarget,
    ),
    ...buildActiveRunRows(
      machinery.runs,
      visibleActiveRuns,
      viewerCanRunNow,
      routineAdmissionOpen,
      nowMs,
    ),
  ];

  const selectedSyntheticRows = allSyntheticRows.filter((row) => {
    if (input.groupKey && row.groupId !== input.groupKey) return false;
    if (input.itemId && row.item.id !== input.itemId) return false;
    return true;
  });

  const syntheticGroups = input.itemId
    ? []
    : buildSyntheticGroups(selectedSyntheticRows);

  const syntheticPageItems = input.summary
    ? []
    : selectedSyntheticRows
        .filter((row) => !cursor || row.item.id > cursor.after)
        .sort((a, b) => {
          if (input.groupKey) return a.item.id.localeCompare(b.item.id);
          return (
            stateRank(a.item.state) - stateRank(b.item.state) ||
            (a.item.eligibleAt ?? "").localeCompare(b.item.eligibleAt ?? "") ||
            a.createdAtMs - b.createdAtMs ||
            a.item.kind.localeCompare(b.item.kind) ||
            (a.item.producer ?? "").localeCompare(b.item.producer ?? "") ||
            a.item.id.localeCompare(b.item.id)
          );
        })
        .slice(0, input.groupKey ? limit + 1 : limit)
        .map((row) => row.item);

  const eligibleAt = (at: Date, workClass: string) =>
    workClass === "routine" ? (quietHoursEnd(at) ?? at) : at;

  const sqlRow = read.rows[0];
  const parsedSql = backgroundWork.parse({
    observedAt,
    items: sqlRow?.items ?? [],
    nextCursor: null,
    groupKey: input.groupKey,
    groups: sqlRow?.groups ?? [],
    count: sqlRow?.count ?? 0,
    imagesWaitingForDevice: sqlRow?.imagesWaitingForDevice ?? undefined,
    nextRelevantAt: null,
  });

  const mergedGroups = [...parsedSql.groups, ...syntheticGroups].sort(
    (a, b) =>
      stateRank(a.state) - stateRank(b.state) ||
      (a.nextEligibleAt ?? "").localeCompare(b.nextEligibleAt ?? "") ||
      a.label.localeCompare(b.label) ||
      a.reason.localeCompare(b.reason) ||
      a.id.localeCompare(b.id),
  );

  const mergedItems = input.summary
    ? []
    : [...parsedSql.items, ...syntheticPageItems].sort((a, b) => {
        if (input.groupKey) return a.id.localeCompare(b.id);
        return (
          stateRank(a.state) - stateRank(b.state) ||
          (a.eligibleAt ?? "").localeCompare(b.eligibleAt ?? "") ||
          a.kind.localeCompare(b.kind) ||
          (a.producer ?? "").localeCompare(b.producer ?? "") ||
          a.id.localeCompare(b.id)
        );
      });

  const nextImmediateCandidates = [
    sqlRow?.nextAt ?? null,
    ...allSyntheticRows.map((row) => row.nextAt),
  ].filter((value): value is string => Boolean(value));
  const nextRoutineCandidates = [
    sqlRow?.nextRoutineAt ?? null,
    ...allSyntheticRows.map((row) => row.nextRoutineAt),
  ]
    .filter((value): value is string => Boolean(value))
    .map((ts) =>
      eligibleAt(
        new Date(Math.max(Date.parse(ts), nowMs)),
        "routine",
      ).toISOString(),
    );

  const nextRelevantAt =
    [...nextImmediateCandidates, ...nextRoutineCandidates].sort()[0] ?? null;

  const resolveEligibility = (
    at: string | null,
    workClass: "routine" | "immediate",
  ) =>
    at
      ? eligibleAt(
          new Date(
            workClass === "routine"
              ? Math.max(Date.parse(at), nowMs)
              : Date.parse(at),
          ),
          workClass,
        ).toISOString()
      : null;

  const last = mergedItems[limit - 1];
  const partialReason =
    !machinery.passesAvailable || !machinery.runsAvailable
      ? ("machinery_partial" as const)
      : machinery.runsTruncated
        ? ("runs_truncated" as const)
        : undefined;
  return backgroundWork.parse({
    observedAt,
    items: mergedItems.slice(0, limit).map((item) => ({
      ...item,
      eligibleAt: resolveEligibility(item.eligibleAt, item.workClass),
    })),
    nextCursor:
      input.groupKey && last && mergedItems.length > limit
        ? groupCursor.encode({ group: input.groupKey, after: last.id })
        : null,
    groupKey: input.groupKey,
    groups: mergedGroups.map((group) => ({
      ...group,
      nextEligibleAt: resolveEligibility(
        group.nextEligibleAt &&
          new Date(
            Math.max(Date.parse(group.nextEligibleAt), nowMs),
          ).toISOString(),
        group.workClass,
      ),
    })),
    count: (parsedSql.count ?? 0) + selectedSyntheticRows.length,
    imagesWaitingForDevice: parsedSql.imagesWaitingForDevice,
    ...(partialReason ? { partialReason } : {}),
    sources: {
      passesAvailable: machinery.passesAvailable,
      runsAvailable: machinery.runsAvailable,
      runsTruncated: machinery.runsTruncated,
    },
    nextRelevantAt,
  });
}
