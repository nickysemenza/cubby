import type { EntityReportOut } from "@cubby/schemas/entity-report";

import {
  RUN_REPORT_SLOTS,
  type RunReportSlot,
} from "~/domains/run/server/repo/report-run";
import { RUN_REPORTS } from "~/domains/run/server/repo/report-run-dependencies";
import { reportDependency } from "~/server/generic/entity-report/repo/dependency";

/** Run service imports remain outside every other report's closure. */
const runBuilder = (slot: RunReportSlot) =>
  reportDependency(async (execution): Promise<EntityReportOut> => {
    return execution.read(RUN_REPORTS[slot]);
  });

export const reportBindings = Object.fromEntries(
  RUN_REPORT_SLOTS.map((slot) => [slot, runBuilder(slot)]),
) as Record<RunReportSlot, ReturnType<typeof runBuilder>>;
