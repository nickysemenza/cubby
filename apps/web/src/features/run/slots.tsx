import type { ReportSlot } from "@cubby/schemas/entity-report";
import { Link } from "@tanstack/react-router";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { Stack } from "~/ui/layout/stack";

import { RunActivity } from "./run-activity";

/**
 * A Run detail slot that is nothing but its server-composed report (`run.<id>` in
 * `reportSlots`): progress, targets, findings, transcript, AI usage. Changes keep the audit list's field diffs. The record's status
 * rides along so the page refreshes the Run when the report read a newer one.
 */
const runReport =
  (slot: Extract<ReportSlot, `run.${string}`>): DetailSlotComponent<"run"> =>
  ({ record }: { record: RunOut }) => (
    <EntityReportSlot slot={slot} id={record.id} status={record.status} />
  );

export const runReportSlots = {
  results: runReport("run.results"),
  "live-progress": runReport("run.live-progress"),
  "import-stats": runReport("run.import-stats"),
  "import-progress-live": runReport("run.import-progress-live"),
  "import-progress-stopped": runReport("run.import-progress-stopped"),
  "import-purchases": runReport("run.import-purchases"),
  "import-findings": runReport("run.import-findings"),
  "import-prepared-orders": runReport("run.import-prepared-orders"),
  "import-timeline": runReport("run.import-timeline"),
  "ai-usage": runReport("run.ai-usage"),
} as const;

/** A sweep Run's stored outcomes (the shared report) and the way into reviewing them. */
export function RunSuggestions({ record }: { record: RunOut }) {
  return (
    <Stack gap="sm">
      <EntityReportSlot
        slot="run.suggestions"
        id={record.id}
        status={record.status}
      />
      <Link
        to="/work/suggestions"
        search={{ runId: record.id }}
        className="text-sm font-medium text-primary underline-offset-2 hover:underline"
      >
        Review this sweep's Suggestions
      </Link>
    </Stack>
  );
}

export function RunChanges({ record }: { record: RunOut }) {
  return <RunActivity runId={record.id} />;
}

type RunOut = DetailRecordOf<"run">;
