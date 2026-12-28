import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { isOperatorSlot } from "@cubby/schemas/entity-report";
import type {
  EntityReportInput,
  EntityReportManyInput,
  EntityReportManyOut,
  EntityReportOut,
} from "@cubby/schemas/entity-report";

import type { Database } from "~/server/db";
import { ENTITY_REPORT_BINDINGS } from "~/server/entity-kernel/plugins";
import {
  ReportExecution,
  reportDependency,
  type ReportDependency,
  type ReportServices,
} from "~/server/generic/entity-report/repo/dependency";
import { withDigest } from "~/server/generic/entity-report/repo/digest";
import { foldRepeatedRows } from "~/server/generic/entity-report/repo/fold-repeats";
import {
  buildOperatorBaseline,
  composeOperatorReport,
} from "~/server/generic/entity-report/repo/operator-baseline";
import { type ReportViewer } from "~/server/generic/entity-report/repo/records";

import { buildCollectionReport } from "./collection";
/** The blocks both clients draw for one detail slot of one record. */
export async function buildEntityReport(
  db: Database,
  input: EntityReportInput,
  viewer: ReportViewer,
  actor: ActorContext,
  services?: ReportServices,
): Promise<EntityReportOut> {
  if (input.scope.kind !== "record") {
    return withDigest(foldRepeatedRows(await buildCollectionReport(db, input)));
  }
  if (input.slot === "task.briefing")
    throw new Error("task.briefing does not support a record scope.");
  const execution = new ReportExecution({
    db,
    id: input.scope.id,
    slots: [input.slot],
    cursor: input.cursor,
    setting: input.setting,
    viewer,
    actor,
    services,
  });
  return withDigest(
    foldRepeatedRows(await execution.read(await reportFor(input.slot))),
  );
}

/** Slots preserve requested order and duplicates while sharing declared dependencies. */
export async function buildEntityReports(
  db: Database,
  input: EntityReportManyInput,
  viewer: ReportViewer,
  actor: ActorContext,
  services?: ReportServices,
): Promise<EntityReportManyOut> {
  const entity = input.slots[0]?.split(".")[0];
  if (input.slots.some((slot) => slot.split(".")[0] !== entity))
    throw new Error("A batched report must name slots of one entity.");
  const execution = new ReportExecution({
    db,
    id: input.id,
    slots: input.slots,
    setting: input.setting,
    viewer,
    actor,
    services,
  });
  // The execution memoizes shared dependencies by promise, so slots read
  // together overlap their queries and still return in request order.
  const reports = await Promise.all(
    input.slots.map(async (slot) => {
      if (slot === "task.briefing")
        throw new Error("task.briefing does not support a record scope.");
      return {
        slot,
        report: withDigest(
          foldRepeatedRows(await execution.read(await reportFor(slot))),
        ),
      };
    }),
  );
  return { reports };
}

async function declaredBuilder(
  slot: string,
): Promise<ReportDependency<EntityReportOut> | null> {
  const entity = slot.split(".")[0];
  const load = Object.entries(ENTITY_REPORT_BINDINGS).find(
    ([key]) => key === entity,
  )?.[1];
  const builder =
    load && Object.entries(await load()).find(([key]) => key === slot)?.[1];
  return builder && "load" in builder ? builder : null;
}

/**
 * Every entity's `<entity>.operator` slot: the domain's deep inspector, when its report
 * bindings declare one, leads the generic baseline (docs/guide/operator-inspector.md).
 */
const operatorReports = new Map<string, ReportDependency<EntityReportOut>>();
async function operatorReportFor(
  slot: string,
): Promise<ReportDependency<EntityReportOut>> {
  const cached = operatorReports.get(slot);
  if (cached) return cached;
  const entity = entitySchema.parse(slot.split(".")[0]);
  const deep = await declaredBuilder(slot);
  const dependency = reportDependency(async (execution) => {
    const viewer = await execution.request.viewer();
    const [baseline, report] = await Promise.all([
      buildOperatorBaseline(
        execution.request.db,
        entity,
        execution.request.id,
        Date.now(),
        viewer?.id ?? null,
      ),
      deep ? execution.read(deep) : Promise.resolve(null),
    ]);
    return composeOperatorReport(baseline, report);
  });
  operatorReports.set(slot, dependency);
  return dependency;
}

export async function reportFor(
  slot: Exclude<EntityReportInput["slot"], "task.briefing">,
): Promise<ReportDependency<EntityReportOut>> {
  if (isOperatorSlot(slot)) return operatorReportFor(slot);
  const builder = await declaredBuilder(slot);
  if (!builder) throw new Error(`No report builder for ${slot}`);
  return builder;
}
