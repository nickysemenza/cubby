import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import type {
  EntityReportInput,
  EntityReportManyInput,
  EntityReportManyOut,
  EntityReportOut,
} from "@cubby/schemas/entity-report";
import {
  isCollectionReport,
  isOperatorSlot,
} from "@cubby/schemas/entity-report-slots";

import { describeErrorCauses } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import { ENTITY_REPORT_BINDINGS } from "~/server/entity-kernel/plugins";
import { AppError, isAuthorizationError } from "~/server/errors/app-error";
import { reportServerError } from "~/server/errors/report-error";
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
import { isDirectMember } from "~/server/lib/member-actor";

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
  if (isCollectionReport(input.slot))
    throw new Error(`${input.slot} does not support a record scope.`);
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
  const slots = input.slots.map((slot) => {
    if (isCollectionReport(slot))
      throw new Error(`${slot} does not support a record scope.`);
    return slot;
  });
  // The execution memoizes shared dependencies by promise, so slots read
  // together overlap their queries and still return in request order.
  const settled = await Promise.allSettled(
    slots.map(async (slot) => ({
      slot,
      report: withDigest(
        foldRepeatedRows(await execution.read(await reportFor(slot))),
      ),
    })),
  );
  const reports = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const failed = settled.flatMap((result, index) =>
    result.status === "rejected"
      ? [{ slot: slots[index]!, error: result.reason as unknown }]
      : [],
  );
  if (failed.length === 0) return { reports };
  // A refusal is about the caller, so no other slot's result or failure stands in for it.
  const refused = failed.find(({ error }) => isAuthorizationError(error));
  if (refused) throw refused.error;
  // Nothing was built: the record is missing, which is one answer for the whole read.
  if (reports.length === 0) throw failed[0]!.error;
  return {
    reports,
    failures: failed.map(({ slot, error }) => ({
      slot,
      message:
        (error instanceof AppError
          ? error.message
          : describeErrorCauses(error).causes.at(-1)?.message) ??
        "The report could not be built",
      sentryEventId: reportServerError(error, {
        operation: `entityReport.getMany ${slot}`,
      }),
    })),
  };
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
        viewer !== null && isDirectMember(execution.request.actor),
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
