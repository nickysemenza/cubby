import { lazy } from "react";

import { headerAction, named } from "~/domains/plugin-helpers";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import { runDetailFields } from "~/entity/display/detail-field-renderers/run";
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
      useVisible: useRunEvidenceVisible,
      headerAction: lazy(() =>
        named(import("./run-evidence"), "RunEvidenceSummary"),
      ),
    }),
    trace: implemented({
      component: lazy(() => named(import("./run-trace"), "RunTraceSection")),
      // Stored-record status/purpose rules live in `when` on the manifest;
      // only the client-visit opening check stays here.
      applies: (_run, opening) => opening !== "live",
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
  entityActions: [
    runCommandAction("pause", 30),
    runCommandAction("resume", 31),
    runCommandAction("retry", 32),
    runCommandAction("restart", 33),
  ],
});
