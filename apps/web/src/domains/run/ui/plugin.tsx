import { hasImportRunReports } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { lazy } from "react";

import { headerAction, named } from "~/domains/plugin-helpers";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import { runDetailFields } from "~/entity/display/detail-field-renderers/run";
import { runListRenderers } from "~/entity/display/list-renderers/run";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

import { type RunRowCommand, useRunVerbAction } from "./run-commands";
import { useRunEvidenceVisible } from "./run-evidence";

const runCommandAction = (verb: RunRowCommand, priority: number) =>
  defineEntityAction({
    id: `run-${verb}`,
    verb,
    entities: ["run"],
    arity: "both",
    surfaces: ["row", "selection", "inspector", "detail"],
    group: "primary",
    priority,
    use: () => useRunVerbAction(verb),
  });

export const plugin = defineEntityWebPlugin("run")({
  detailSlots: {
    work: implemented({
      component: lazy(() => named(import("./run-workflow"), "RunWorkflow")),
      untitled: true,
    }),
    children: implemented({
      component: lazy(() =>
        named(import("./run-children"), "RunChildrenSection"),
      ),
    }),
    evidence: implemented({
      component: lazy(() =>
        named(import("./run-evidence"), "RunEvidenceSection"),
      ),
      applies: (run) => run.purpose === "purchase_repair",
      useVisible: useRunEvidenceVisible,
      headerAction: lazy(() =>
        named(import("./run-evidence"), "RunEvidenceSummary"),
      ),
    }),
    trace: implemented({
      component: lazy(() => named(import("./run-trace"), "RunTraceSection")),
      applies: (run, opening) =>
        opening !== "live" &&
        !ACTIVE_RUN_STATUSES.some((status) => status === run.status) &&
        (hasImportRunReports(run.purpose) ||
          run.purpose === "purchase_repair" ||
          run.purpose === "photo_inventory" ||
          run.purpose === "agent_work"),
      headerAction: lazy(() => named(import("./run-trace"), "RunTraceSummary")),
    }),
    changes: implemented({
      component: lazy(() => named(import("./run-activity"), "RunChanges")),
    }),
    telemetry: implemented({
      component: lazy(() =>
        named(import("./run-telemetry-deck"), "RunTelemetryDeck"),
      ),
      untitled: true,
    }),
  },
  headerAction: headerAction<"run">(() =>
    named(import("./detail-actions"), "RunDetailActions"),
  ),
  detailFieldRenderers: {
    "run-ai-cost": implemented(runDetailFields["run-ai-cost"]),
    "run-purchase": implemented(runDetailFields["run-purchase"]),
    "run-started-by": implemented(runDetailFields["run-started-by"]),
    "run-wall-time": implemented(runDetailFields["run-wall-time"]),
    "run-failure-details": implemented(runDetailFields["run-failure-details"]),
    "run-failure-code": implemented(runDetailFields["run-failure-code"]),
  },
  listRenderers: {
    "run-ai-cost": implemented(runListRenderers["run-ai-cost"]),
  },
  entityActions: [
    runCommandAction("pause", 30),
    runCommandAction("resume", 31),
    runCommandAction("retry", 32),
    runCommandAction("restart", 33),
  ],
});
