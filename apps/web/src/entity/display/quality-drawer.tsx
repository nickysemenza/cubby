import type { Entity } from "@cubby/schemas/entity";
import { useQuery } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";

import { QualityBreakdownLedger } from "~/entity/components/entity-provenance/composition-lenses";
import { fieldExplanation } from "~/integrations/tanstack-query/generated/domains/fieldExplanation.gen";
import { toggleInSet } from "~/lib/toggle-in-set";
import {
  formatPoints,
  pointsPerCheck,
  SegmentedScoreBar,
} from "~/ui/machinery/score-contribution";
import { ErrorDisplay } from "~/ui/primitives/error-display";

import { segmentsFromBreakdown } from "./quality-segments";

type QualityDrawerState = {
  openIds: ReadonlySet<string>;
  toggle: (rowId: string) => void;
};

const QualityDrawerContext = createContext<QualityDrawerState | null>(null);

/** Which list rows show their Quality breakdown inline. */
export function useQualityDrawers() {
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggle = useCallback(
    (rowId: string) => setOpenIds((previous) => toggleInSet(previous, rowId)),
    [],
  );
  return useMemo(() => ({ openIds, toggle }), [openIds, toggle]);
}

export function QualityDrawerProvider({
  value,
  children,
}: {
  value: QualityDrawerState;
  children: ReactNode;
}) {
  return <QualityDrawerContext value={value}>{children}</QualityDrawerContext>;
}

/** Null outside a list that hosts Quality drawers. */
export function useQualityDrawer() {
  return useContext(QualityDrawerContext);
}

/**
 * One row's Quality breakdown, opened from its Quality cell: the same score
 * bar and contribution ledger as the record's own page. The explanation is
 * read only once the row opens.
 */
export function QualityRowDrawer({
  entity,
  id,
}: {
  entity: Entity;
  id: string;
}) {
  const query = useQuery(
    fieldExplanation.explain.queryOptions({
      entityKind: entity,
      entityId: id,
      field: "dataQuality",
      surface: "list",
    }),
  );
  const breakdown = query.data?.qualityBreakdown;
  return (
    <div
      data-quality-drawer={id}
      className="grid max-w-4xl gap-2 px-3 py-2.5"
      // The drawer is part of the row; clicks inside it stay here.
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {query.isError ? (
        <ErrorDisplay
          title="quality checks"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : !breakdown ? (
        <output className="text-xs text-muted-foreground">
          {query.isPending ? "Loading quality checks…" : "No quality checks."}
        </output>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs tabular-nums">
            <strong className="font-mono text-base font-normal text-foreground">
              {breakdown.score === null
                ? breakdown.exempt
                  ? "All exempt"
                  : "Not assessed"
                : `${breakdown.score}/100`}
            </strong>
            <span className="text-muted-foreground">
              {breakdown.passed} passed · {breakdown.missing} missing ·{" "}
              {breakdown.exempt} exempt
              {breakdown.passed + breakdown.missing > 0
                ? ` · ${formatPoints(pointsPerCheck(breakdown.passed + breakdown.missing))} pts each`
                : null}
            </span>
          </div>
          <SegmentedScoreBar
            segments={segmentsFromBreakdown(breakdown)}
            label="Score by check"
          />
          <QualityBreakdownLedger entity={entity} id={id} breakdown={breakdown} />
        </>
      )}
    </div>
  );
}
