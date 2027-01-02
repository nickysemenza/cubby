import {
  PLOT_FORMULA_STARTER_BY_ID,
  formatFormulaExpression,
  type PlotBucket,
  type PlotFormulaDependency,
  type PlotFormulaReasonCode,
  type PlotFormulaRequest,
  type PlotFormulaSeriesOut,
  type PlotFormulaStarter,
  type PlotMetricDescriptor,
  type PlotQueryOutput,
  type PlotSeriesOut,
} from "@cubby/schemas/plot";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { formatCount, formatPercent } from "~/lib/number-format";
import { SparkStrip } from "~/ui/data-ink/spark-echarts";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronUpIcon } from "~/ui/icons/chevron-up.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  FormulaStartersPanel,
  filterAuthorizedPlotStarters,
} from "./formula-starters-panel";
import { formatPlotDelta, formatPlotValue, plotUnitLabel } from "./plot-format";

interface FormulaWorkspaceProps {
  readonly metrics: readonly PlotMetricDescriptor[];
  readonly formulas: PlotFormulaRequest[];
  readonly starterId?: string;
  readonly data?: PlotQueryOutput;
  readonly onStarter: (starter: PlotFormulaStarter) => void;
  readonly onInspect: (
    series: PlotSeriesOut,
    bucketIndex: number | null,
  ) => void;
  readonly className?: string;
}

const DEPENDENCY_ROLE_LABELS: Record<PlotFormulaDependency["role"], string> = {
  numerator: "Numerator",
  denominator: "Denominator",
  operand: "Input",
};

const REASON_LABELS: Record<PlotFormulaReasonCode, string> = {
  denied_dependency: "Access denied",
  missing_dependency: "Missing series",
  ambiguous_dependency: "Ambiguous slice",
  incompatible_units: "Unit mismatch",
  incompatible_grain: "Interval mismatch",
  incompatible_population: "Population mismatch",
  incompatible_grouping: "Grouping mismatch",
  division_by_zero: "Zero denominator",
  missing_input: "Missing input",
  insufficient_window_coverage: "Insufficient window coverage",
  lag_out_of_range: "Lag out of range",
  non_finite_result: "Non-finite result",
  invalid_expression: "Invalid expression",
};

function formulaReasonLabel(
  code: PlotFormulaReasonCode | null | undefined,
): string {
  if (!code) return "Unavailable";
  return REASON_LABELS[code];
}

/**
 * Resolve a formula dependency back to its concrete `PlotSeriesOut` in
 * `data.series` so record inspection drills into the exact numerator,
 * denominator, or operand series.
 */
export function resolveFormulaDependencySeries(
  dependency: PlotFormulaDependency,
  seriesList: readonly PlotSeriesOut[],
): PlotSeriesOut | null {
  if (dependency.status !== "ok") return null;

  if (dependency.seriesId) {
    const exact = seriesList.find((s) => s.id === dependency.seriesId);
    if (exact) return exact;
  }

  const byReq = seriesList.filter((s) => s.requestId === dependency.requestId);
  if (byReq.length === 0) return null;

  if (dependency.groupPath && dependency.groupPath.length > 0) {
    const matched = byReq.filter((s) => {
      if (s.path && s.path.length > 0) {
        if (s.path.length !== dependency.groupPath!.length) return false;
        return dependency.groupPath!.every((reqPart) =>
          s.path!.some(
            (part) =>
              part.dimension === reqPart.dimension && part.key === reqPart.key,
          ),
        );
      }
      return (
        dependency.groupPath!.length === 1 &&
        s.breakdownKey === dependency.groupPath![0]!.key
      );
    });
    return matched.length === 1 ? matched[0]! : null;
  }

  if (dependency.breakdownKey != null) {
    const matched = byReq.filter(
      (s) => s.breakdownKey === dependency.breakdownKey,
    );
    return matched.length === 1 ? matched[0]! : null;
  }

  const rollup = byReq.find((s) => s.role === "rollup" && !s.path?.length);
  if (rollup) return rollup;

  return byReq.length === 1 ? byReq[0]! : null;
}

interface ResolvedDependency {
  readonly dep: PlotFormulaDependency;
  readonly target: PlotSeriesOut | null;
}

function FormulaResultReasons({ result }: { result: PlotFormulaSeriesOut }) {
  const { status, reasonCode, reason, warnings } = result.formula;
  return (
    <>
      {status === "unavailable" && (
        <Alert
          variant={
            reasonCode === "denied_dependency" ? "destructive" : "warning"
          }
        >
          <WarningIcon />
          <AlertTitle>{formulaReasonLabel(reasonCode)}</AlertTitle>
          <AlertDescription>
            {reason ??
              "This formula could not be computed for the current query."}
          </AlertDescription>
        </Alert>
      )}

      {status === "partial" && reason && (
        <div className="flex items-start gap-2 rounded-well border border-border bg-well px-2.5 py-1.5 text-xs text-foreground-secondary">
          <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <strong className="font-medium text-foreground">
              {formulaReasonLabel(reasonCode)}:
            </strong>{" "}
            {reason}
          </span>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="flex items-start gap-2 rounded-well border border-border bg-well px-2.5 py-1.5 text-xs text-foreground-secondary">
          <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>{warnings.join(" ")}</span>
        </div>
      )}
    </>
  );
}

function FormulaDependencyBar({
  dependencies,
  selectedBucket,
  effectiveBucketIndex,
  onClearBucket,
  onInspect,
}: {
  readonly dependencies: readonly ResolvedDependency[];
  readonly selectedBucket: PlotBucket | null;
  readonly effectiveBucketIndex: number | null;
  readonly onClearBucket: () => void;
  readonly onInspect: (
    series: PlotSeriesOut,
    bucketIndex: number | null,
  ) => void;
}) {
  if (dependencies.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Row gap="xs" wrap align="center">
        <span className="text-xs font-medium text-foreground-secondary">
          {selectedBucket
            ? `Inspect ${selectedBucket.label}:`
            : "Inspect dependencies:"}
        </span>
        {dependencies.map(({ dep, target }) => {
          const statusVariant =
            dep.status === "ok"
              ? "outline"
              : dep.status === "denied"
                ? "destructive"
                : "warning";
          const depValue =
            target && effectiveBucketIndex !== null
              ? target.values[effectiveBucketIndex]
              : target?.total;
          const depLabel = dep.label ?? target?.label ?? dep.requestId;
          return (
            <Button
              key={`${dep.requestId}:${dep.role}:${dep.breakdownKey ?? ""}`}
              type="button"
              variant="outline"
              size="xs"
              disabled={dep.status !== "ok" || !target}
              onClick={() => {
                if (target) onInspect(target, effectiveBucketIndex);
              }}
              aria-label={`Inspect ${DEPENDENCY_ROLE_LABELS[dep.role]}: ${depLabel}`}
              title={dep.reason ?? `Inspect ${depLabel}`}
            >
              <Badge variant={statusVariant} size="xs">
                {DEPENDENCY_ROLE_LABELS[dep.role]}
              </Badge>
              <span>{depLabel}</span>
              {target && depValue !== undefined && (
                <span className="font-mono text-foreground-secondary tabular-nums">
                  {formatPlotValue(depValue, target.unit, true)}
                </span>
              )}
              {dep.status !== "ok" && (
                <span className="text-destructive">({dep.status})</span>
              )}
            </Button>
          );
        })}
      </Row>
      {selectedBucket && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onClearBucket}
        >
          Whole window
        </Button>
      )}
    </div>
  );
}

function FormulaBucketTable({
  label,
  result,
  buckets,
  dependencies,
  effectiveBucketIndex,
  onToggleBucket,
  onInspect,
}: {
  readonly label: string;
  readonly result: PlotFormulaSeriesOut;
  readonly buckets: readonly PlotBucket[];
  readonly dependencies: readonly ResolvedDependency[];
  readonly effectiveBucketIndex: number | null;
  readonly onToggleBucket: (idx: number) => void;
  readonly onInspect: (
    series: PlotSeriesOut,
    bucketIndex: number | null,
  ) => void;
}) {
  const rows = buckets.map((bucket, idx) => ({ bucket, idx }));
  const columns: StaticTableColumn<{ bucket: PlotBucket; idx: number }>[] = [
    {
      id: "period",
      header: "Period",
      cell: ({ bucket, idx }) => {
        const isSelected = effectiveBucketIndex === idx;
        return (
          <button
            type="button"
            onClick={() => onToggleBucket(idx)}
            className="inline-flex items-center gap-1.5 text-left font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            aria-pressed={isSelected}
          >
            <span>{bucket.label}</span>
            {bucket.isPartial && (
              <Badge variant="outline" size="xs">
                Partial
              </Badge>
            )}
          </button>
        );
      },
    },
    {
      id: "value",
      header: "Value",
      numeric: true,
      cell: ({ idx }) => {
        const value = result.values[idx] ?? null;
        return value === null ? "—" : formatPlotValue(value, result.unit);
      },
    },
    {
      id: "status",
      header: "Status",
      cellClassName: "text-foreground-secondary",
      cell: ({ idx }) => {
        const value = result.values[idx] ?? null;
        const bucketReason = result.formula.bucketReasons[idx] ?? null;
        const quality = result.meta?.quality?.[idx];
        return bucketReason
          ? formulaReasonLabel(bucketReason)
          : quality && quality !== "observed"
            ? quality
            : value === null
              ? "No observation"
              : "Observed";
      },
    },
    {
      id: "inspect",
      header: "Inspect records",
      align: "right",
      hidden: dependencies.length === 0,
      cell: ({ bucket, idx }) => (
        <div className="inline-flex flex-wrap justify-end gap-1">
          {dependencies.map(({ dep, target }) => {
            const roleLabel = DEPENDENCY_ROLE_LABELS[dep.role];
            const depLabel = dep.label ?? target?.label ?? dep.requestId;
            return (
              <Button
                key={`${bucket.key}:${dep.requestId}:${dep.role}:${dep.breakdownKey ?? ""}`}
                type="button"
                variant="outline"
                size="xs"
                disabled={dep.status !== "ok" || !target}
                onClick={() => {
                  if (target) onInspect(target, idx);
                }}
                aria-label={`Inspect ${roleLabel} ${depLabel} for ${bucket.label}`}
              >
                {roleLabel}
              </Button>
            );
          })}
        </div>
      ),
    },
  ];
  return (
    <div className="rounded-well border border-border">
      <StaticTable
        aria-label={`${label} period values`}
        maxHeightClassName="max-h-56"
        rows={rows}
        columns={columns}
        rowKey={({ bucket }) => bucket.key}
        rowClassName={(_, idx) =>
          effectiveBucketIndex === idx ? "bg-muted/50" : undefined
        }
      />
    </div>
  );
}

interface FormulaResultItemProps {
  readonly request?: PlotFormulaRequest;
  readonly result?: PlotFormulaSeriesOut;
  readonly buckets: readonly PlotBucket[];
  readonly regularSeries: readonly PlotSeriesOut[];
  readonly defaultTableOpen: boolean;
  readonly onInspect: (
    series: PlotSeriesOut,
    bucketIndex: number | null,
  ) => void;
}

function FormulaResultHeader({
  label,
  displayFormula,
  result,
  hasBuckets,
  tableOpen,
  onToggleTable,
}: {
  readonly label: string;
  readonly displayFormula: string;
  readonly result?: PlotFormulaSeriesOut;
  readonly hasBuckets: boolean;
  readonly tableOpen: boolean;
  readonly onToggleTable: () => void;
}) {
  const status = result?.formula.status;
  const compareDelta =
    result && status !== "unavailable"
      ? formatPlotDelta(result.total, result.compareTotal, result.unit)
      : null;

  return (
    <Row justify="between" gap="sm" wrap>
      <div className="min-w-0 flex-1">
        <Row gap="xs" wrap align="center">
          <span className="text-sm font-medium text-foreground">{label}</span>
          {result && (
            <Badge variant="secondary" size="xs">
              {plotUnitLabel(result.unit)}
            </Badge>
          )}
          {result?.formula.ratioMode && (
            <Badge variant="outline" size="xs">
              {result.formula.ratioMode === "ratio_of_sums"
                ? "Ratio of sums"
                : "Average of ratios"}
            </Badge>
          )}
          {status === "partial" && (
            <Badge variant="warning" size="xs">
              Partial
            </Badge>
          )}
          {status === "unavailable" && (
            <Badge
              variant={
                result?.formula.reasonCode === "denied_dependency"
                  ? "destructive"
                  : "warning"
              }
              size="xs"
            >
              {formulaReasonLabel(result?.formula.reasonCode)}
            </Badge>
          )}
          {!result && (
            <Badge variant="outline" size="xs">
              Awaiting query
            </Badge>
          )}
        </Row>
        {displayFormula && (
          <div className="mt-0.5 truncate font-mono text-xs text-foreground-secondary">
            {displayFormula}
          </div>
        )}
      </div>

      <Row gap="sm" wrap align="center" className="max-w-full min-w-0">
        {result && (
          <div className="text-right">
            <div className="font-mono text-sm font-medium text-foreground tabular-nums">
              {status === "unavailable"
                ? "Unavailable"
                : formatPlotValue(result.total, result.unit)}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs text-foreground-secondary">
              <span className="font-mono tabular-nums">
                {formatPercent(result.formula.coverage, {
                  maximumFractionDigits: 0,
                })}{" "}
                coverage
              </span>
              {compareDelta && (
                <span className="font-mono tabular-nums">
                  · {compareDelta.text}
                  {compareDelta.pctText ? ` (${compareDelta.pctText})` : ""}
                </span>
              )}
            </div>
          </div>
        )}

        <Row gap="xs" wrap>
          {result && hasBuckets && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-expanded={tableOpen}
              onClick={onToggleTable}
            >
              {tableOpen ? (
                <ChevronUpIcon className="size-3" />
              ) : (
                <ChevronDownIcon className="size-3" />
              )}
              {tableOpen ? "Hide table" : "Table"}
            </Button>
          )}
        </Row>
      </Row>
    </Row>
  );
}

function FormulaResultItem({
  request,
  result,
  buckets,
  regularSeries,
  defaultTableOpen,
  onInspect,
}: FormulaResultItemProps) {
  const [tableOpen, setTableOpen] = useState(defaultTableOpen);
  const [selectedBucketIndex, setSelectedBucketIndex] = useState<number | null>(
    null,
  );

  const formulaId = request?.id ?? result?.formula.id ?? "formula";
  const label = result?.label ?? request?.label ?? formulaId;
  const displayFormula =
    result?.formula.displayFormula ??
    (request ? formatFormulaExpression(request.expression) : "");

  const effectiveBucketIndex =
    selectedBucketIndex !== null && selectedBucketIndex < buckets.length
      ? selectedBucketIndex
      : null;
  const selectedBucket =
    effectiveBucketIndex !== null
      ? (buckets[effectiveBucketIndex] ?? null)
      : null;

  const hasObservedValues = Boolean(
    result &&
    result.formula.status !== "unavailable" &&
    result.values.some((v) => v !== null && Number.isFinite(v)),
  );

  const partialBucketIndex = useMemo(() => {
    const idx = buckets.findIndex((b) => b.isPartial);
    return idx >= 0 ? idx : null;
  }, [buckets]);

  const bucketPeriods = useMemo(() => buckets.map((b) => b.key), [buckets]);

  const resolvedDependencies = useMemo<ResolvedDependency[]>(() => {
    const deps = result?.formula.dependencies ?? [];
    return deps.map((dep) => ({
      dep,
      target: resolveFormulaDependencySeries(dep, regularSeries),
    }));
  }, [result, regularSeries]);

  return (
    <article aria-label={`Formula result: ${label}`} className="px-3 py-3">
      <Stack gap="sm">
        <FormulaResultHeader
          label={label}
          displayFormula={displayFormula}
          result={result}
          hasBuckets={buckets.length > 0}
          tableOpen={tableOpen}
          onToggleTable={() => setTableOpen((open) => !open)}
        />

        {result && <FormulaResultReasons result={result} />}

        {/* Compact trend chart */}
        {result && hasObservedValues && buckets.length > 0 && (
          <div className="rounded-well border border-border bg-well px-3 py-2">
            <SparkStrip
              kind="line"
              caption="Trend"
              values={result.values}
              periods={bucketPeriods}
              label={`${label} trend`}
              height={52}
              partialIndex={partialBucketIndex}
              formatValue={(v) => formatPlotValue(v, result.unit)}
              describe={(index) => {
                const bucket = buckets[index];
                const v = result.values[index];
                const shown =
                  v == null
                    ? "no observation"
                    : formatPlotValue(v, result.unit);
                return `${bucket?.label ?? bucketPeriods[index] ?? ""}: ${shown}${bucket?.isPartial ? " · partial" : ""}`;
              }}
              formatAxisLabel={(_period, index) =>
                buckets[index]?.label ?? bucketPeriods[index] ?? ""
              }
            />
          </div>
        )}

        <FormulaDependencyBar
          dependencies={resolvedDependencies}
          selectedBucket={selectedBucket}
          effectiveBucketIndex={effectiveBucketIndex}
          onClearBucket={() => setSelectedBucketIndex(null)}
          onInspect={onInspect}
        />

        {tableOpen && result && buckets.length > 0 && (
          <FormulaBucketTable
            label={label}
            result={result}
            buckets={buckets}
            dependencies={resolvedDependencies}
            effectiveBucketIndex={effectiveBucketIndex}
            onToggleBucket={(idx) =>
              setSelectedBucketIndex(effectiveBucketIndex === idx ? null : idx)
            }
            onInspect={onInspect}
          />
        )}
      </Stack>
    </article>
  );
}

/**
 * Full-width workspace rendered directly below the Explore chart toolbar.
 * Composes the authorized built-in starter library and read-only derived
 * formula result charts/tables with dependency record drills.
 */
export function FormulaWorkspace({
  metrics,
  formulas,
  starterId,
  data,
  onStarter,
  onInspect,
  className,
}: FormulaWorkspaceProps) {
  const [startersOpen, setStartersOpen] = useState(false);

  const authorizedStarters = useMemo(
    () => filterAuthorizedPlotStarters({ metrics, domain: "all" }),
    [metrics],
  );

  const activeStarter = useMemo(() => {
    if (!starterId) return null;
    const starter = PLOT_FORMULA_STARTER_BY_ID.get(starterId) ?? null;
    if (!starter) return null;
    return authorizedStarters.some((s) => s.id === starter.id) ? starter : null;
  }, [starterId, authorizedStarters]);

  const formulaResultById = useMemo(() => {
    const map = new Map<string, PlotFormulaSeriesOut>();
    for (const out of data?.formulas ?? []) {
      map.set(out.formula.id, out);
      map.set(out.requestId, out);
    }
    return map;
  }, [data?.formulas]);

  const mergedResults = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{
      readonly key: string;
      readonly request?: PlotFormulaRequest;
      readonly result?: PlotFormulaSeriesOut;
    }> = [];

    for (const req of formulas) {
      seen.add(req.id);
      items.push({
        key: req.id,
        request: req,
        result: formulaResultById.get(req.id),
      });
    }

    for (const out of data?.formulas ?? []) {
      if (!seen.has(out.formula.id) && !seen.has(out.requestId)) {
        items.push({
          key: out.id,
          result: out,
        });
      }
    }

    return items;
  }, [formulas, formulaResultById, data?.formulas]);

  const handleSelectStarter = (starter: PlotFormulaStarter) => {
    onStarter(starter);
    setStartersOpen(false);
  };

  const hasBody = startersOpen || mergedResults.length > 0;

  return (
    <section
      aria-label="Built-in starters"
      className={cn(
        "w-full rounded-sheet border border-border bg-sheet text-foreground",
        className,
      )}
    >
      {/* Compact full-width workspace rail */}
      <div className={cn("px-3 py-2", hasBody && "border-b border-border")}>
        <Row justify="between" gap="sm" wrap align="center">
          <Row gap="xs" wrap align="center">
            <span className="text-xs font-medium text-foreground">
              Built-in starters
            </span>
            {activeStarter && (
              <Badge variant="plum" size="xs">
                {activeStarter.title}
              </Badge>
            )}
            {formulas.length > 0 && (
              <Badge
                variant="secondary"
                size="xs"
                className="font-mono tabular-nums"
              >
                {formatCount(formulas.length)} active
              </Badge>
            )}
          </Row>

          <Row gap="xs" wrap align="center">
            <Button
              type="button"
              variant={startersOpen ? "secondary" : "outline"}
              size="xs"
              aria-expanded={startersOpen}
              onClick={() => setStartersOpen((open) => !open)}
            >
              Starters ({formatCount(authorizedStarters.length)})
              {startersOpen ? (
                <ChevronUpIcon className="size-3" />
              ) : (
                <ChevronDownIcon className="size-3" />
              )}
            </Button>
          </Row>
        </Row>
      </div>

      {/* Authorized starter library */}
      {startersOpen && (
        <div className="border-b border-border p-3 last:border-b-0">
          <FormulaStartersPanel
            activeStarterId={starterId}
            metrics={metrics}
            onSelectStarter={handleSelectStarter}
            className="border-0 bg-transparent p-0"
          />
        </div>
      )}

      {/* Active built-in formula results (distinct from regular data.series) */}
      {mergedResults.length > 0 && (
        <div className="divide-y divide-border">
          {mergedResults.map((item) => (
            <FormulaResultItem
              key={item.key}
              request={item.request}
              result={item.result}
              buckets={data?.buckets ?? []}
              regularSeries={data?.series ?? []}
              defaultTableOpen={mergedResults.length === 1}
              onInspect={onInspect}
            />
          ))}
        </div>
      )}
    </section>
  );
}
