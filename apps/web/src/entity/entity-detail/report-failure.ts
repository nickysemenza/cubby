import type {
  EntityReportManyOut,
  ReportSlot,
} from "@cubby/schemas/entity-report";

import { sentryEventUrl } from "~/lib/error-diagnostics";
import { OperationError } from "~/lib/operation-error";

/** Why one report of a batch is missing, or null when it was built. */
export function reportFailureOf(
  data: EntityReportManyOut | undefined,
  slot: ReportSlot,
): OperationError | null {
  const failure = data?.failures?.find((candidate) => candidate.slot === slot);
  if (!failure) return null;
  const { message, sentryEventId } = failure;
  return new OperationError({
    code: "INTERNAL_SERVER_ERROR",
    message,
    diagnostics: {
      origin: "server",
      operation: "entityReport.getMany",
      stage: "run",
      causes: [],
      ...(sentryEventId
        ? { sentryEventId, sentryUrl: sentryEventUrl(sentryEventId) }
        : {}),
    },
  });
}

/** For a reader that draws one picture from the whole batch: any missing report fails it. */
export function wholeReportBatch(
  data: EntityReportManyOut,
): EntityReportManyOut {
  const slot = data.failures?.[0]?.slot;
  const failure = slot === undefined ? null : reportFailureOf(data, slot);
  if (failure) throw failure;
  return data;
}
