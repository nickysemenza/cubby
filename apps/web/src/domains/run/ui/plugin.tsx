import { runShortcode } from "@cubby/schemas/identifiers";
import {
  hasImportRunReports,
  isStepRunPurpose,
  OWNED_AI_WORK_PURPOSES,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { useMutation } from "@tanstack/react-query";
import { lazy } from "react";

import { detailSlot, headerAction, named } from "~/domains/plugin-helpers";
import { VerbMenuItem } from "~/entity/actions/action-verb-ui";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type {
  EntityActionHandles,
  EntityActionResolutionContext,
  EntityActionRow,
} from "~/entity/actions/entity-actions";
import { serverActionState } from "~/entity/actions/server-action-state";
import { runDetailFields } from "~/entity/display/detail-field-renderers/run";
import { runListRenderers } from "~/entity/display/list-renderers/run";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { DetailSlot } from "~/entity/entity-detail/detail-slots";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import {
  implemented,
  type PresentationCoverage,
} from "~/entity/presentation-coverage";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { showErrorToast } from "~/ui/primitives/error-details";

type RunOut = DetailRecordOf<"run">;
type RunReportSlotId = keyof typeof import("./slots").runReportSlots;

const isImportRun = (run: { purpose: RunPurpose }) =>
  hasImportRunReports(run.purpose);

const isLiveRun = (run: { status: string }) =>
  ACTIVE_RUN_STATUSES.some((status) => status === run.status);

const runReportSlot = (
  report: RunReportSlotId,
  applies?: (run: RunOut) => boolean,
): PresentationCoverage<DetailSlot<"run">> =>
  detailSlot(
    () =>
      import("./slots").then((m) => ({
        default: m.runReportSlots[report],
      })),
    applies,
  );

type RunControlVerb = "pause" | "resume" | "retry" | "restart";

function useRunControlAction(verb: RunControlVerb): EntityActionHandles {
  const control = useMutation(runOperations.control.mutationOptions());
  const accepts = (row: EntityActionRow) =>
    serverActionState(row, verb)?.enabled === true;
  const act = async (row: EntityActionRow) => {
    if (!accepts(row)) return false;
    await control.mutateAsync({
      runId: runShortcode.parse(row.id),
      action: verb,
    });
    return true;
  };
  return {
    run: async (rows) => {
      let success = rows.length > 0;
      for (const row of rows) success = (await act(row)) && success;
      return { success };
    },
    availability: ({ rows }: EntityActionResolutionContext) => {
      if (rows.length === 0) return { status: "available" };
      const refused = rows.find((row) => !accepts(row));
      if (!refused) return { status: "available" };
      const reason = serverActionState(refused, verb)?.reason;
      return reason ? { status: "disabled", reason } : { status: "hidden" };
    },
    rowMenuItem: (row) =>
      accepts(row) ? (
        <VerbMenuItem
          verb={verb}
          onSelect={(event) => {
            event.stopPropagation();
            void act(row).catch(showErrorToast);
          }}
        />
      ) : null,
    dialog: null,
  };
}

const runControlAction = (verb: RunControlVerb, priority: number) =>
  defineEntityAction({
    id: `run-${verb}`,
    verb,
    entities: ["run"],
    arity: "both",
    surfaces: ["row", "selection", "inspector", "detail"],
    group: "primary",
    priority,
    use: () => useRunControlAction(verb),
  });

export const plugin = defineEntityWebPlugin("run")({
  detailSlots: {
    results: runReportSlot("results"),
    evaluations: detailSlot(
      () => named(import("./run-evaluations"), "RunEvaluations"),
      (run) =>
        OWNED_AI_WORK_PURPOSES.some((purpose) => purpose === run.purpose),
    ),
    steps: detailSlot(
      () => named(import("./run-detail"), "RunStepsDetail"),
      (run) => isStepRunPurpose(run.purpose),
    ),
    decisions: detailSlot(
      () => named(import("./run-detail"), "RunDecisions"),
      (run) => isStepRunPurpose(run.purpose),
    ),
    diagnostics: detailSlot(
      () => named(import("./run-detail"), "RunDiagnostics"),
      (run) => run.purpose !== "purchase_repair",
    ),
    "live-progress": runReportSlot(
      "live-progress",
      (run) => run.purpose !== "purchase_repair",
    ),
    "browser-repair": detailSlot(
      () => named(import("./purchase-import-run-detail"), "RunBrowserRepair"),
      (run) => run.purpose === "purchase_repair",
    ),
    "import-controls": detailSlot(
      () => named(import("./purchase-import-run-detail"), "RunImportControls"),
      isImportRun,
    ),
    "import-stats": runReportSlot("import-stats", isImportRun),
    "import-progress-live": runReportSlot(
      "import-progress-live",
      (run) => isImportRun(run) && isLiveRun(run),
    ),
    "import-agent-live": detailSlot(
      () =>
        named(import("./purchase-import-run-detail"), "RunImportAgentActive"),
      isImportRun,
    ),
    "import-purchases": runReportSlot("import-purchases", isImportRun),
    "open-work": runReportSlot("open-work"),
    "import-targets": detailSlot(
      () => named(import("./run-targets"), "RunTargets"),
      isImportRun,
    ),
    "import-prepared-orders": runReportSlot(
      "import-prepared-orders",
      isImportRun,
    ),
    "import-progress-stopped": runReportSlot(
      "import-progress-stopped",
      (run) => isImportRun(run) && !isLiveRun(run),
    ),
    "import-agent-stopped": detailSlot(
      () =>
        named(import("./purchase-import-run-detail"), "RunImportAgentStopped"),
      isImportRun,
    ),
    "import-timeline": runReportSlot("import-timeline"),
    "import-debug-log": detailSlot(
      () =>
        import("./slots").then((m) => ({
          default: m.RunChanges,
        })),
      () => false,
    ),
    "photo-batch": detailSlot(
      () => named(import("./purchase-import-run-detail"), "RunPhotoBatch"),
      (run) => run.purpose === "photo_inventory",
    ),
    "ai-usage": runReportSlot("ai-usage"),
    changes: detailSlot(() => named(import("./slots"), "RunChanges")),
  },
  detailSummary: lazy(() =>
    named(import("./run-console"), "RunConsoleSummary"),
  ),
  recordToolTab: {
    id: "telemetry",
    title: "Telemetry",
    component: lazy(() =>
      named(import("./run-telemetry-deck"), "RunTelemetryDeck"),
    ),
  },
  headerAction: headerAction<"run">(() =>
    named(import("./detail-actions"), "RunDetailActions"),
  ),
  detailFieldRenderers: {
    "run-ai-cost": implemented(runDetailFields["run-ai-cost"]),
    "run-failure-details": implemented(runDetailFields["run-failure-details"]),
    "run-failure-code": implemented(runDetailFields["run-failure-code"]),
  },
  listRenderers: {
    "run-ai-cost": implemented(runListRenderers["run-ai-cost"]),
  },
  entityActions: [
    runControlAction("pause", 30),
    runControlAction("resume", 31),
    runControlAction("retry", 32),
    runControlAction("restart", 33),
  ],
});
