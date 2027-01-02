import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { useMutation, useQuery } from "@tanstack/react-query";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { PageTargetLink } from "~/entity/entity-detail/page/page-target";
import { ReportBlocks } from "~/entity/entity-detail/report-slot";
import { useEntityMetadata } from "~/entity/metadata";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { runDetail } from "~/integrations/tanstack-query/generated/domains/runDetail.gen";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { runPlanBlocks } from "~/lib/run-plan";
import { RecordList } from "~/ui/domain/record-list";
import { StackIcon } from "~/ui/icons/stack.gen";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";

import { humanizeKey } from "../humanize-key";
import { useRun } from "./run-lineage";
import { runHealthPollInterval } from "./run-polling";
import {
  type BreakdownGroup,
  ReasonBreakdown,
  RunStepTimeline,
} from "./run-step-timeline";
import { runOverview, type RunStepView } from "./run-view-model";

/**
 * A step-ledger Run's Steps section: its plan and the RunStep timeline.
 */
export function RunStepsDetail({ record }: { record: RunOut }) {
  useEntityMetadata("financialTransaction");
  useEntityMetadata("sourceTransactionRecord");
  const health = useRun(record.id).data?.health;
  const polling = () => runHealthPollInterval(health);
  const steps = useQuery({
    ...runDetail.steps.queryOptions({ runId: record.id }),
    refetchInterval: polling,
  });
  const now = Math.max(useDisplayNow() ?? 0, steps.dataUpdatedAt);
  const overview = steps.data
    ? runOverview(steps.data, undefined, now, steps.data.input)
    : null;
  const retryStep = useMutation(
    runOperations.retryStep.mutationOptions({
      onSuccess: () => void steps.refetch(),
    }),
  );
  const runIsActive = ACTIVE_RUN_STATUSES.some(
    (status) => status === record.status,
  );

  if (steps.isPending)
    return <RecordList state={{ status: "pending", rows: 4 }} />;
  if (!overview)
    return (
      <RecordList
        state={{
          status: "error",
          error: steps.error,
          title: "Couldn't load steps",
          onRetry: () => void steps.refetch(),
        }}
      />
    );

  const breakdownOf = (step: RunStepView) => {
    const groups: BreakdownGroup[] = [
      {
        id: "upstream",
        title: "Upstream",
        note: "page counts stored on the step",
        rows: step.reasons.length
          ? [
              {
                id: "processed",
                label: `${humanizeKey(step.unit)} processed`,
                count: step.processed,
                depth: 0,
              },
              ...step.reasons.map((reason) => ({
                id: reason.code,
                label: humanizeKey(reason.code),
                count: reason.count,
                depth: 1 as const,
                code: reason.code,
              })),
            ]
          : [],
      },
    ];
    return (
      <ReasonBreakdown
        unit={step.unit}
        processed={step.processed}
        groups={groups}
      />
    );
  };
  const linksOf = () => (
    <PageTargetLink
      target="tab:telemetry"
      className="inline-flex items-center gap-1 text-link hover:underline"
    >
      <StackIcon aria-hidden className="size-3" />
      Telemetry & passes
    </PageTargetLink>
  );

  return (
    <div className="grid min-w-0 gap-4">
      {steps.isError ? <QueryError query={steps} title="newer steps" /> : null}
      <div className="min-w-0 overflow-x-auto">
        <ReportBlocks
          blocks={runPlanBlocks({
            purpose: record.purpose,
            input: steps.data?.input,
            steps: steps.data?.steps ?? [],
          })}
        />
      </div>
      <RunStepTimeline
        steps={overview.steps}
        breakdownOf={breakdownOf}
        linksOf={linksOf}
        actionsOf={(step) =>
          !runIsActive &&
          steps.data?.canRetrySteps === true &&
          (step.failed > 0 || step.phase === "failed") ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={retryStep.isPending}
              onClick={() =>
                retryStep.mutate({ runId: record.id, stepKey: step.key })
              }
            >
              Retry failed
            </Button>
          ) : null
        }
      />
    </div>
  );
}

type RunOut = DetailRecordOf<"run">;
