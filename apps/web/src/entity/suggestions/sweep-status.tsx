import type { ReportBlock } from "@cubby/schemas/entity-report";
import { runShortcode } from "@cubby/schemas/identifiers";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

const POLL_MS = 3000;

type StepRow = Extract<ReportBlock, { kind: "records" }>["rows"][number];

/** The newest Sweep still running, when none was started from this page. */
export function useRunningSweep(enabled: boolean): string | null {
  const queryClient = useQueryClient();
  useEntityMetadata("run");
  const input = compileEntityListInput(
    queryClient,
    "run",
    {
      purpose: "sweep",
      status: "running",
    },
    { pageSize: 1 },
  );
  const list = entityListFor("run");
  const running = useQuery({
    ...list.queryOptions(input),
    enabled,
  });
  return runShortcode.safeParse(running.data?.items[0]?.id).data ?? null;
}

/**
 * One status line for a Sweep, read in the workbench band: its Run link, "step N of M", and the current step's
 * own count line, polled from the Run's Steps report while it moves.
 */
export function SweepStatusLine({ runId }: { runId: string }) {
  const report = useQuery({
    ...entityReport.get.queryOptions({
      slot: "run.steps",
      scope: { kind: "record", id: runId },
    }),
    refetchInterval: (query) => (query.state.data?.live ? POLL_MS : false),
  });
  const steps: StepRow[] =
    report.data?.blocks.flatMap((block) =>
      block.kind === "records"
        ? block.rows.filter((row) => row.state?.kind !== "skipped")
        : [],
    ) ?? [];
  const currentIndex = steps.findIndex(
    (step) =>
      step.state?.kind === "running" || step.state?.kind === "not_reached",
  );
  const current = currentIndex >= 0 ? steps[currentIndex] : undefined;
  const failed = steps.filter((step) => step.state?.kind === "failed").length;
  return (
    <output
      className="flex min-w-0 items-center gap-x-1.5 text-xs"
      aria-live="polite"
      aria-label="Sweep status"
    >
      <span className="font-medium">Sweep</span>
      <EntityRefLink entity="run" id={runId} />
      <SweepStatusDetail
        error={report.error}
        isFetching={report.isFetching}
        onRetry={() => void report.refetch()}
        status={report.data?.status}
        hasData={Boolean(report.data)}
        stepCount={steps.length}
        currentIndex={currentIndex}
        current={current}
        failed={failed}
      />
    </output>
  );
}

function SweepStatusDetail({
  error,
  isFetching,
  onRetry,
  status,
  hasData,
  stepCount,
  currentIndex,
  current,
  failed,
}: {
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  status: string | undefined;
  hasData: boolean;
  stepCount: number;
  currentIndex: number;
  current: StepRow | undefined;
  failed: number;
}) {
  if (error) {
    return (
      <InlineLoadFailure
        error={error}
        title="Sweep steps"
        isRetrying={isFetching}
        onRetry={onRetry}
      />
    );
  }
  if (!hasData) return <LoadingLine label="Loading steps…" />;
  if (status === "running") {
    return (
      <>
        <span>running</span>
        {stepCount ? (
          <span className="text-muted-foreground tabular-nums">
            · step {Math.max(currentIndex, 0) + 1} of {stepCount}
          </span>
        ) : null}
        {current ? (
          <span className="min-w-0 wrap-anywhere text-muted-foreground">
            · {current.title}
            {current.lines?.[0] ? ` ${current.lines[0].text}` : ""}
          </span>
        ) : null}
      </>
    );
  }
  return (
    <span className="text-muted-foreground">
      {status ? status : "finished"}
      {failed ? ` · ${failed} failed` : ""}
    </span>
  );
}
