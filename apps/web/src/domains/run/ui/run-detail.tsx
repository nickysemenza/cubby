import type { SuggestionFamily } from "@cubby/schemas/suggestion";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { ReportBlocks } from "~/entity/entity-detail/report-slot";
import { useEntityMetadata } from "~/entity/metadata";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { runDetail } from "~/integrations/tanstack-query/generated/domains/runDetail.gen";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { runPlanBlocks } from "~/lib/run-plan";
import {
  useSectionCount,
  useSectionEmpty,
} from "~/ui/data-ink/table/detail-section-state";
import { type KeyNumber, KeyNumbers } from "~/ui/domain/key-numbers";
import { RecordList } from "~/ui/domain/record-list";
import { Picker } from "~/ui/forms/picker";
import { StackIcon } from "~/ui/icons/stack.gen";
import { Button } from "~/ui/primitives/button";

import { DecisionLedger } from "./decision-ledger";
import { decisionFacetCounts, presenterFor } from "./decision-presenters";
import { useRunAnchorPrefix } from "./run-anchor";
import { useRun } from "./run-lineage";
import { runHealthPollInterval } from "./run-polling";
import {
  type BreakdownGroup,
  ReasonBreakdown,
  RunStepTimeline,
} from "./run-step-timeline";
import { humanizeKey, runOverview, type RunStepView } from "./run-view-model";

const DECISIONS_SUFFIX = "decisions";

const facetByRun = new Map<string, string | null>();
const facetListeners = new Set<() => void>();
const familyByRun = new Map<string, SuggestionFamily>();

function useRunFamily(runId: string) {
  const family = useSyncExternalStore(
    (listener) => {
      facetListeners.add(listener);
      return () => facetListeners.delete(listener);
    },
    () => familyByRun.get(runId) ?? null,
    () => null,
  );
  const setFamily = useCallback(
    (next: SuggestionFamily) => {
      familyByRun.set(runId, next);
      facetByRun.set(runId, null);
      for (const listener of facetListeners) listener();
    },
    [runId],
  );
  return [family, setFamily] as const;
}

function useRunFacet(runId: string) {
  const facet = useSyncExternalStore(
    (listener) => {
      facetListeners.add(listener);
      return () => facetListeners.delete(listener);
    },
    () => facetByRun.get(runId) ?? null,
    () => null,
  );
  const setFacet = useCallback(
    (next: string | null) => {
      facetByRun.set(runId, next);
      for (const listener of facetListeners) listener();
    },
    [runId],
  );
  return [facet, setFacet] as const;
}

const scrollTo = (id: string) =>
  document.getElementById(id)?.scrollIntoView({
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "instant"
      : "smooth",
    block: "start",
  });

function useRunDetail(record: RunOut) {
  const health = useRun(record.id).data?.health;
  const polling = () => runHealthPollInterval(health);
  const [selectedFamily, setFamily] = useRunFamily(record.id);
  const steps = useQuery({
    ...runDetail.steps.queryOptions({ runId: record.id }),
    refetchInterval: polling,
  });
  const now = Math.max(useDisplayNow() ?? 0, steps.dataUpdatedAt);
  const overview = steps.data
    ? runOverview(steps.data, undefined, now, steps.data.input)
    : null;
  const families = [
    ...new Set(
      overview?.steps.flatMap((step) => (step.results ? [step.results] : [])) ??
        [],
    ),
  ];
  const family: SuggestionFamily | null =
    selectedFamily && families.includes(selectedFamily)
      ? selectedFamily
      : (overview?.steps
          .filter((step) => step.results && step.phase !== "not_started")
          .at(-1)?.results ??
        overview?.steps.find((step) => step.results)?.results ??
        null);
  const decisions = useQuery({
    ...runDetail.decisions.queryOptions({
      runId: record.id,
      family: family ?? "transfer_pair",
    }),
    enabled: family !== null,
    refetchInterval: polling,
  });
  const presenter = family ? presenterFor(family) : null;
  const rows = decisions.data?.rows ?? [];
  const facets = presenter ? decisionFacetCounts(rows, presenter) : [];
  return {
    polling,
    steps,
    overview,
    family,
    families,
    setFamily,
    decisions,
    presenter,
    rows,
    facets,
  };
}

/**
 * A step-ledger Run's Steps section: its decision figures, plan and the
 * RunStep timeline.
 */
export function RunStepsDetail({ record }: { record: RunOut }) {
  useEntityMetadata("financialTransaction");
  useEntityMetadata("sourceTransactionRecord");
  const prefix = useRunAnchorPrefix();
  const decisionsId = `${prefix}${DECISIONS_SUFFIX}`;
  const {
    steps,
    overview,
    family,
    setFamily,
    decisions,
    presenter,
    rows,
    facets,
  } = useRunDetail(record);
  const [facet, setFacet] = useRunFacet(record.id);
  const retryStep = useMutation(
    runOperations.retryStep.mutationOptions({
      onSuccess: () => void steps.refetch(),
    }),
  );
  const runIsActive = ACTIVE_RUN_STATUSES.some(
    (status) => status === record.status,
  );
  useSectionCount(steps.data?.steps.length);

  if (steps.isPending)
    return <RecordList state={{ status: "pending", rows: 4 }} />;
  if (steps.isError || !overview)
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

  const drill = (key: string) => {
    setFacet(key);
    scrollTo(decisionsId);
  };
  const figures: KeyNumber[] = facets.map((def) => ({
    id: def.key,
    label: def.label.toLowerCase(),
    value: formatCount(def.count),
    active: facet === def.key,
    onSelect: () => drill(def.key),
  }));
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
    if (presenter && step.results === family && rows.length)
      groups.push({
        id: "candidates",
        title: "Per result",
        note: `${formatCount(decisions.data?.total ?? rows.length)} Suggestions published`,
        rows: [
          {
            id: "all",
            label: "Published",
            count: rows.length,
            depth: 0,
            candidate: true,
            onShow: () => drill(facets[0]?.key ?? ""),
          },
          ...facets.map((def) => ({
            id: def.key,
            label: def.label,
            count: def.count,
            depth: 1 as const,
            candidate: true,
            onShow: () => drill(def.key),
          })),
        ],
      });
    return (
      <ReasonBreakdown
        unit={step.unit}
        processed={step.processed}
        groups={groups}
      />
    );
  };
  const linksOf = (step: RunStepView) => (
    <>
      {step.results ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            if (step.results) setFamily(step.results);
            scrollTo(decisionsId);
          }}
        >
          Review these decisions
        </Button>
      ) : null}
      <a
        href="#tab:telemetry"
        className="inline-flex items-center gap-1 text-link hover:underline"
      >
        <StackIcon aria-hidden className="size-3" />
        Telemetry & passes
      </a>
    </>
  );

  return (
    <div className="grid min-w-0 gap-4">
      {figures.length ? (
        <KeyNumbers layout="inline" label="Run figures" items={figures} />
      ) : null}
      <div className="min-w-0 overflow-x-auto">
        <ReportBlocks
          blocks={runPlanBlocks({
            runId: record.id,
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
          steps.data.canRetrySteps &&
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

/** The Suggestions the Run published in its current family, with evidence. */
export function RunDecisions({ record }: { record: RunOut }) {
  const prefix = useRunAnchorPrefix();
  const { decisions, presenter, rows, family, families, setFamily } =
    useRunDetail(record);
  const [facet, setFacet] = useRunFacet(record.id);
  useSectionCount(presenter ? decisions.data?.total : undefined);
  useSectionEmpty(!presenter);
  if (!presenter) return null;
  return (
    <div
      id={`${prefix}${DECISIONS_SUFFIX}`}
      className="grid scroll-mt-24 gap-2"
    >
      {families.length > 1 ? (
        <Picker
          label="Decision family"
          value={family}
          options={families.map((value) => ({
            value,
            label: humanizeKey(presenterFor(value).noun),
          }))}
          onValueChange={(value) => {
            const next = families.find((candidate) => candidate === value);
            if (next) setFamily(next);
          }}
        />
      ) : null}
      <p className="text-xs/4.5 text-muted-foreground">
        {humanizeKey(presenter.noun)} this Run published. A recommendation
        changes nothing until it is applied.
      </p>
      {decisions.isPending ? (
        <RecordList state={{ status: "pending", rows: 6 }} />
      ) : decisions.isError ? (
        <RecordList
          state={{
            status: "error",
            error: decisions.error,
            title: "Couldn't load decisions",
            onRetry: () => void decisions.refetch(),
          }}
        />
      ) : (
        <DecisionLedger
          key={family}
          rows={rows}
          total={decisions.data.total}
          presenter={presenter}
          facet={facet}
          onFacet={setFacet}
        />
      )}
    </div>
  );
}

type RunOut = DetailRecordOf<"run">;
