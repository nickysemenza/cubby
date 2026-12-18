import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { isStepRunPurpose } from "@cubby/schemas/run-fields";
import type { SuggestionFamily } from "@cubby/schemas/suggestion";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { ReportBlocks } from "~/entity/entity-detail/report-slot";
import { useEntityMetadata } from "~/entity/metadata";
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
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { DecisionLedger } from "./decision-ledger";
import { decisionFacetCounts, presenterFor } from "./decision-presenters";
import { ResearchPickupControls } from "./research-pickup-controls";
import { RunDebugDrawer } from "./run-debug-drawer";
import { RUN_DEBUG_ID, RunHealthHeader } from "./run-health-header";
import { useSecondClock } from "./run-health-model";
import { useRun } from "./run-lineage";
import { RunPhaseWaterfall } from "./run-phase-waterfall";
import { runHealthPollInterval } from "./run-polling";
import {
  type BreakdownGroup,
  ReasonBreakdown,
  RunStepTimeline,
} from "./run-step-timeline";
import { humanizeKey, runOverview, type RunStepView } from "./run-view-model";

// The declared Run slot ids, which the detail page uses as section ids.
const DIAGNOSTICS_ID = "diagnostics";
const DECISIONS_ID = "decisions";

/**
 * The ledger facet a step tally drilled into. The Steps and Decisions slots
 * are separate sections of one page, so the selection lives beside them,
 * keyed by Run.
 */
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

/**
 * The reads every Run detail slot shares; React Query dedupes them, so the
 * Steps, Decisions and Diagnostics sections poll once together.
 */
function useRunDetail(record: RunOut) {
  const health = useRun(record.id).data?.health;
  const polling = () => runHealthPollInterval(health);
  const [selectedFamily, setFamily] = useRunFamily(record.id);
  const steps = useQuery({
    ...runDetail.steps.queryOptions({ runId: record.id }),
    refetchInterval: polling,
  });
  // The steps poll keeps live elapsed times fresh between minute ticks.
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
  // Start with the latest publication; earlier families remain selectable.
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
 * RunStep timeline. The step strip lives in the Work waterfall; Decisions
 * and Diagnostics are their own declared slots.
 */
export function RunStepsDetail({ record }: { record: RunOut }) {
  useEntityMetadata("financialTransaction");
  useEntityMetadata("sourceTransactionRecord");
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
    scrollTo(DECISIONS_ID);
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
            scrollTo(DECISIONS_ID);
          }}
        >
          Review these decisions
        </Button>
      ) : null}
      <a
        href={`#${DIAGNOSTICS_ID}`}
        className="inline-flex items-center gap-1 text-link hover:underline"
      >
        <StackIcon aria-hidden className="size-3" />
        Passes and asks
      </a>
    </>
  );

  return (
    <div className="grid gap-4">
      {figures.length ? (
        <KeyNumbers layout="inline" label="Run figures" items={figures} />
      ) : null}
      <ReportBlocks
        blocks={runPlanBlocks({
          runId: record.id,

          purpose: record.purpose,
          input: steps.data?.input,
          steps: steps.data?.steps ?? [],
        })}
      />
      <RunStepTimeline
        steps={overview.steps}
        breakdownOf={breakdownOf}
        linksOf={linksOf}
      />
    </div>
  );
}

/** The Suggestions the Run published in its current family, with evidence. */
export function RunDecisions({ record }: { record: RunOut }) {
  const { decisions, presenter, rows, family, families, setFamily } =
    useRunDetail(record);
  const [facet, setFacet] = useRunFacet(record.id);
  useSectionCount(presenter ? decisions.data?.total : undefined);
  useSectionEmpty(!presenter);
  if (!presenter) return null;
  return (
    <div className="grid gap-2">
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

/**
 * The Run's Work section, first on every Run purpose: the shared health
 * header, the phase waterfall, and the raw debug drawer. Every
 * read here refreshes on the health verdict's cadence.
 */
export function RunDiagnostics({ record }: { record: RunOut }) {
  const runQuery = useRun(record.id);
  const health = runQuery.data?.health;
  const polling = () => runHealthPollInterval(health);
  // The record carries the active-work estimate; keep it as fresh as health.
  const detail = useQuery({
    ...entityDetailFor("run").queryOptions(record.id),
    refetchInterval: polling,
  });
  const stepRun = isStepRunPurpose(record.purpose);
  const steps = useQuery({
    ...runDetail.steps.queryOptions({ runId: record.id }),
    enabled: stepRun,
    refetchInterval: polling,
  });
  const now = useSecondClock(
    health !== undefined && health.verdict !== "ended",
  );
  if (runQuery.isPending) return <Skeleton className="h-24 w-full" />;
  if (runQuery.isError)
    return (
      <ErrorDisplay
        error={runQuery.error}
        title="this Run's health"
        onRetry={() => void runQuery.refetch()}
      />
    );
  const run = runQuery.data;
  const overview =
    stepRun && steps.data
      ? runOverview(steps.data, undefined, now, steps.data.input)
      : null;
  return (
    <div className="grid min-w-0 gap-3">
      <RunHealthHeader
        run={run}
        workPhase={
          fieldValueOf((detail.data ?? record).fields.workProgress)?.current ??
          null
        }
        now={now}
      />
      <RunPhaseWaterfall
        health={run.health}
        overview={overview}
        waitUntil={run.health.waitingOn?.until ?? null}
        now={now}
      />
      <RunDebugDrawer health={run.health} id={RUN_DEBUG_ID} />
      {record.purpose === "background" && (
        <Disclosure summary="Research pickup settings" trace>
          <ResearchPickupControls />
        </Disclosure>
      )}
    </div>
  );
}

type RunOut = DetailRecordOf<"run">;
