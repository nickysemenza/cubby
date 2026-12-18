import {
  PLOT_FORMULA_MAX_FORMULAS,
  PLOT_FORMULA_STARTER_BY_ID,
  formatFormulaExpression,
  type PlotBucket,
  type PlotFormulaDependency,
  type PlotFormulaReasonCode,
  type PlotFormulaRequest,
  type PlotFormulaSeriesDescriptor,
  type PlotFormulaSeriesOut,
  type PlotFormulaStarter,
  type PlotGranularity,
  type PlotMetricDescriptor,
  type PlotQueryOutput,
  type PlotSeriesOut,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { cn } from "cn";
import { useMemo, useRef, useState } from "react";

import { formatCount, formatPercent } from "~/lib/number-format";
import { EChartSparkLine } from "~/ui/data-ink/spark-echarts";
import { AddIcon } from "~/ui/icons/add.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronUpIcon } from "~/ui/icons/chevron-up.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { FormulaEditor } from "./formula-editor";
import {
  FormulaStartersPanel,
  filterAuthorizedPlotStarters,
} from "./formula-starters-panel";
import { formatPlotDelta, formatPlotValue, plotUnitLabel } from "./plot-format";

export interface FormulaWorkspaceProps {
  readonly metrics: readonly PlotMetricDescriptor[];
  readonly series: PlotSeriesRequest[];
  readonly formulas: PlotFormulaRequest[];
  readonly starterId?: string;
  readonly data?: PlotQueryOutput;
  readonly granularity: PlotGranularity;
  readonly onStarter: (starter: PlotFormulaStarter) => void;
  readonly onChange: (formulas: PlotFormulaRequest[]) => void;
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

function sanitizeIdFragment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 56) : "formula";
}

export function createUniqueFormulaId(
  baseId: string,
  usedIds: ReadonlySet<string>,
): string {
  const base = sanitizeIdFragment(baseId);
  if (!usedIds.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!usedIds.has(candidate)) return candidate;
  }
  return `${base.slice(0, 52)}-${Date.now().toString(36)}`;
}

function cloneFormulaRequest(
  formula: PlotFormulaRequest,
  usedIds: ReadonlySet<string>,
): PlotFormulaRequest {
  const baseLabel = formula.label.endsWith(" (copy)")
    ? formula.label
    : `${formula.label} (copy)`;
  const nextLabel = baseLabel.slice(0, 100);
  return {
    ...formula,
    id: createUniqueFormulaId(`${formula.id}-copy`, usedIds),
    label: nextLabel,
    shortLabel: nextLabel.slice(0, 32),
    expression: {
      nodes: formula.expression.nodes.map((node) =>
        node.op === "ref" && node.groupPath
          ? { ...node, groupPath: node.groupPath.map((g) => ({ ...g })) }
          : { ...node },
      ),
      root: formula.expression.root,
    },
  };
}

/**
 * Build formula editor descriptors and denied-request map from the active
 * series requests, authorized metric catalog, and latest query response.
 */
export function buildFormulaSeriesDescriptors(
  series: readonly PlotSeriesRequest[],
  metrics: readonly PlotMetricDescriptor[],
  data?: PlotQueryOutput,
): {
  readonly descriptors: PlotFormulaSeriesDescriptor[];
  readonly deniedRequestIds: ReadonlyMap<string, string>;
} {
  const metricById = new Map(metrics.map((m) => [m.id, m]));
  const deniedRequestIds = new Map<string, string>();
  const descriptors: PlotFormulaSeriesDescriptor[] = [];

  const dataSeriesByRequestId = new Map<string, PlotSeriesOut[]>();
  for (const s of data?.series ?? []) {
    const list = dataSeriesByRequestId.get(s.requestId);
    if (list) {
      list.push(s);
    } else {
      dataSeriesByRequestId.set(s.requestId, [s]);
    }
  }

  series.forEach((req, index) => {
    const requestId = req.seriesKey ?? `s${index}`;
    const metricDesc = metricById.get(req.metric);
    if (!metricDesc) {
      deniedRequestIds.set(
        requestId,
        `Metric "${req.metric}" is not authorized in the current catalog.`,
      );
      descriptors.push({
        requestId,
        metric: req.metric,
        label: req.seriesKey ?? req.metric,
        unit: "count",
        missingPolicy: "gap",
        aggregation: "sum",
        additive: false,
        authorized: false,
      });
      return;
    }

    const slices = dataSeriesByRequestId.get(requestId);
    if (slices && slices.length > 0) {
      for (const slice of slices) {
        descriptors.push({
          requestId: slice.requestId,
          metric: slice.metric,
          label: slice.label,
          unit: slice.unit,
          missingPolicy: slice.missingPolicy,
          aggregation: slice.aggregation,
          additive: slice.additive,
          breakdownKey: slice.breakdownKey,
          path: slice.path?.map((p) => ({
            dimension: p.dimension,
            key: p.key,
          })),
          supportedGranularities: metricDesc.supportedGranularities,
          authorized: true,
        });
      }
      return;
    }

    descriptors.push({
      requestId,
      metric: metricDesc.id,
      label: metricDesc.label,
      unit: metricDesc.unit,
      missingPolicy: metricDesc.missingPolicy,
      aggregation: metricDesc.defaultAggregation,
      additive: metricDesc.additive,
      supportedGranularities: metricDesc.supportedGranularities,
      authorized: true,
    });
  });

  return { descriptors, deniedRequestIds };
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

interface EditorDraft {
  readonly key: string;
  readonly mode: "create" | "edit" | "copy";
  readonly editingId?: string;
  readonly initialFormula: PlotFormulaRequest | null;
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
  return (
    <div className="max-h-56 overflow-y-auto rounded-well border border-border">
      <Table aria-label={`${label} period values`}>
        <TableHeader>
          <TableRow>
            <TableHead>Period</TableHead>
            <TableHead className="text-right">Value</TableHead>
            <TableHead>Status</TableHead>
            {dependencies.length > 0 && (
              <TableHead className="text-right">Inspect records</TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {buckets.map((bucket, idx) => {
            const value = result.values[idx] ?? null;
            const bucketReason = result.formula.bucketReasons[idx] ?? null;
            const quality = result.meta?.quality?.[idx];
            const isSelected = effectiveBucketIndex === idx;
            const statusText = bucketReason
              ? formulaReasonLabel(bucketReason)
              : quality && quality !== "observed"
                ? quality
                : value === null
                  ? "No observation"
                  : "Observed";
            return (
              <TableRow
                key={bucket.key}
                data-state={isSelected ? "selected" : undefined}
              >
                <TableCell>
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
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {value === null ? "—" : formatPlotValue(value, result.unit)}
                </TableCell>
                <TableCell className="text-foreground-secondary">
                  {statusText}
                </TableCell>
                {dependencies.length > 0 && (
                  <TableCell className="text-right">
                    <div className="inline-flex flex-wrap justify-end gap-1">
                      {dependencies.map(({ dep, target }) => {
                        const roleLabel = DEPENDENCY_ROLE_LABELS[dep.role];
                        const depLabel =
                          dep.label ?? target?.label ?? dep.requestId;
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
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

interface FormulaResultItemProps {
  readonly request?: PlotFormulaRequest;
  readonly result?: PlotFormulaSeriesOut;
  readonly buckets: readonly PlotBucket[];
  readonly regularSeries: readonly PlotSeriesOut[];
  readonly canCopy: boolean;
  readonly defaultTableOpen: boolean;
  readonly onEdit?: (formula: PlotFormulaRequest) => void;
  readonly onCopy?: (formula: PlotFormulaRequest) => void;
  readonly onRemove?: (formulaId: string) => void;
  readonly onInspect: (
    series: PlotSeriesOut,
    bucketIndex: number | null,
  ) => void;
}

function FormulaResultHeader({
  label,
  displayFormula,
  request,
  result,
  hasBuckets,
  tableOpen,
  canCopy,
  onToggleTable,
  onEdit,
  onCopy,
  onRemove,
}: {
  readonly label: string;
  readonly displayFormula: string;
  readonly request?: PlotFormulaRequest;
  readonly result?: PlotFormulaSeriesOut;
  readonly hasBuckets: boolean;
  readonly tableOpen: boolean;
  readonly canCopy: boolean;
  readonly onToggleTable: () => void;
  readonly onEdit?: (formula: PlotFormulaRequest) => void;
  readonly onCopy?: (formula: PlotFormulaRequest) => void;
  readonly onRemove?: (formulaId: string) => void;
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
          {request && onEdit && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => onEdit(request)}
              aria-label={`Edit ${label}`}
            >
              <EditIcon className="size-3" />
              Edit
            </Button>
          )}
          {request && onCopy && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!canCopy}
              onClick={() => onCopy(request)}
              aria-label={`Copy ${label}`}
              title={
                canCopy
                  ? "Duplicate this formula"
                  : `Maximum of ${PLOT_FORMULA_MAX_FORMULAS} formulas reached`
              }
            >
              <CopyIcon className="size-3" />
              Copy
            </Button>
          )}
          {request && onRemove && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => onRemove(request.id)}
              aria-label={`Remove ${label}`}
            >
              <CloseIcon className="size-3" />
              Remove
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
  canCopy,
  defaultTableOpen,
  onEdit,
  onCopy,
  onRemove,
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
          request={request}
          result={result}
          hasBuckets={buckets.length > 0}
          tableOpen={tableOpen}
          canCopy={canCopy}
          onToggleTable={() => setTableOpen((open) => !open)}
          onEdit={onEdit}
          onCopy={onCopy}
          onRemove={onRemove}
        />

        {result && <FormulaResultReasons result={result} />}

        {/* Compact trend chart */}
        {result && hasObservedValues && buckets.length > 0 && (
          <div className="rounded-well border border-border bg-well px-2.5 py-2">
            <EChartSparkLine
              values={result.values}
              periods={bucketPeriods}
              label={`${label} trend`}
              width="100%"
              height={52}
              partialIndex={partialBucketIndex}
              formatValue={(v) => formatPlotValue(v, result.unit)}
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
 * Full-width formula workspace rendered directly below the Explore chart
 * toolbar. Composes the authorized starter library, searchable token formula
 * editor, and compact formula result charts/tables with dependency record
 * drills.
 */
export function FormulaWorkspace({
  metrics,
  series,
  formulas,
  starterId,
  data,
  granularity,
  onStarter,
  onChange,
  onInspect,
  className,
}: FormulaWorkspaceProps) {
  const [panelMode, setPanelMode] = useState<"idle" | "starters" | "editor">(
    "idle",
  );
  const [editorDraft, setEditorDraft] = useState<EditorDraft | null>(null);
  const draftSeqRef = useRef(0);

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

  const { descriptors, deniedRequestIds } = useMemo(
    () => buildFormulaSeriesDescriptors(series, metrics, data),
    [series, metrics, data],
  );

  const usedIds = useMemo(() => {
    const ids = new Set<string>();
    series.forEach((req, index) => {
      ids.add(req.seriesKey ?? `s${index}`);
    });
    for (const f of formulas) {
      ids.add(f.id);
    }
    return ids;
  }, [series, formulas]);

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

  const canAddFormula =
    formulas.length < PLOT_FORMULA_MAX_FORMULAS && series.length > 0;

  const openNewFormula = () => {
    draftSeqRef.current += 1;
    setEditorDraft({
      key: `new-${draftSeqRef.current}`,
      mode: "create",
      initialFormula: null,
    });
    setPanelMode("editor");
  };

  const openEditFormula = (formula: PlotFormulaRequest) => {
    draftSeqRef.current += 1;
    setEditorDraft({
      key: `edit-${formula.id}-${draftSeqRef.current}`,
      mode: "edit",
      editingId: formula.id,
      initialFormula: formula,
    });
    setPanelMode("editor");
  };

  const handleCopyFormula = (formula: PlotFormulaRequest) => {
    if (formulas.length >= PLOT_FORMULA_MAX_FORMULAS) return;
    const cloned = cloneFormulaRequest(formula, usedIds);
    onChange([...formulas, cloned]);
  };

  const handleRemoveFormula = (formulaId: string) => {
    onChange(formulas.filter((f) => f.id !== formulaId));
    if (panelMode === "editor" && editorDraft?.editingId === formulaId) {
      setPanelMode("idle");
      setEditorDraft(null);
    }
  };

  const handleSelectStarter = (starter: PlotFormulaStarter) => {
    onStarter(starter);
    setPanelMode("idle");
    setEditorDraft(null);
  };

  const handleEditStarterCopy = (starter: PlotFormulaStarter) => {
    onStarter(starter);
    draftSeqRef.current += 1;
    const baseFormula = starter.formulas[0] ?? null;
    const starterUsedIds = new Set<string>(usedIds);
    starter.series.forEach((s, i) => {
      starterUsedIds.add(s.seriesKey ?? `s${i}`);
    });
    for (const f of starter.formulas) {
      starterUsedIds.add(f.id);
    }
    const copyDraft = baseFormula
      ? cloneFormulaRequest(baseFormula, starterUsedIds)
      : null;
    setEditorDraft({
      key: `starter-copy-${starter.id}-${draftSeqRef.current}`,
      mode: "copy",
      initialFormula: copyDraft,
    });
    setPanelMode("editor");
  };

  const handleApplyFormula = (applied: PlotFormulaRequest) => {
    if (editorDraft?.mode === "edit" && editorDraft.editingId) {
      const otherIds = new Set<string>(usedIds);
      otherIds.delete(editorDraft.editingId);
      const safeId = otherIds.has(applied.id)
        ? createUniqueFormulaId(applied.id, otherIds)
        : applied.id;
      const next = formulas.map((f) =>
        f.id === editorDraft.editingId ? { ...applied, id: safeId } : f,
      );
      onChange(next);
    } else {
      if (formulas.length >= PLOT_FORMULA_MAX_FORMULAS) return;
      const safeId = usedIds.has(applied.id)
        ? createUniqueFormulaId(applied.id, usedIds)
        : applied.id;
      onChange([...formulas, { ...applied, id: safeId }]);
    }
    setPanelMode("idle");
    setEditorDraft(null);
  };

  const handleEditorDrill = (dependency: PlotFormulaDependency) => {
    const target = resolveFormulaDependencySeries(
      dependency,
      data?.series ?? [],
    );
    if (target) {
      onInspect(target, null);
    }
  };

  const hasBody = panelMode !== "idle" || mergedResults.length > 0;

  return (
    <section
      aria-label="Formula workspace"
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
              Formulas &amp; starters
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
              variant={panelMode === "starters" ? "secondary" : "outline"}
              size="xs"
              aria-expanded={panelMode === "starters"}
              onClick={() =>
                setPanelMode((mode) =>
                  mode === "starters" ? "idle" : "starters",
                )
              }
            >
              Starters ({formatCount(authorizedStarters.length)})
              {panelMode === "starters" ? (
                <ChevronUpIcon className="size-3" />
              ) : (
                <ChevronDownIcon className="size-3" />
              )}
            </Button>
            <Button
              type="button"
              variant={panelMode === "editor" ? "secondary" : "outline"}
              size="xs"
              disabled={!canAddFormula && panelMode !== "editor"}
              onClick={() => {
                if (panelMode === "editor") {
                  setPanelMode("idle");
                  setEditorDraft(null);
                } else {
                  openNewFormula();
                }
              }}
              title={
                series.length === 0
                  ? "Add at least one measure to build a formula"
                  : formulas.length >= PLOT_FORMULA_MAX_FORMULAS
                    ? `Maximum of ${PLOT_FORMULA_MAX_FORMULAS} formulas reached`
                    : "Build a custom formula from active measures"
              }
            >
              <AddIcon className="size-3" />
              {panelMode === "editor" ? "Close editor" : "New formula"}
            </Button>
          </Row>
        </Row>
      </div>

      {/* Authorized starter library */}
      {panelMode === "starters" && (
        <div className="border-b border-border p-3 last:border-b-0">
          <FormulaStartersPanel
            activeStarterId={starterId}
            metrics={metrics}
            onSelectStarter={handleSelectStarter}
            onEditCopy={handleEditStarterCopy}
            className="border-0 bg-transparent p-0"
          />
        </div>
      )}

      {/* Searchable token formula editor */}
      {panelMode === "editor" && editorDraft && (
        <div className="border-b border-border p-3 last:border-b-0">
          <FormulaEditor
            key={editorDraft.key}
            series={descriptors}
            alignedSeries={data?.series}
            bucketCount={data?.buckets.length}
            granularity={granularity}
            deniedRequestIds={deniedRequestIds}
            initialFormula={editorDraft.initialFormula}
            onApply={handleApplyFormula}
            onCancel={() => {
              setPanelMode("idle");
              setEditorDraft(null);
            }}
            onDrillDependency={handleEditorDrill}
            className="border-0 bg-transparent p-0"
          />
        </div>
      )}

      {/* Active formula results (distinct from regular data.series) */}
      {mergedResults.length > 0 && (
        <div className="divide-y divide-border">
          {mergedResults.map((item) => (
            <FormulaResultItem
              key={item.key}
              request={item.request}
              result={item.result}
              buckets={data?.buckets ?? []}
              regularSeries={data?.series ?? []}
              canCopy={formulas.length < PLOT_FORMULA_MAX_FORMULAS}
              defaultTableOpen={mergedResults.length === 1}
              onEdit={item.request ? openEditFormula : undefined}
              onCopy={item.request ? handleCopyFormula : undefined}
              onRemove={item.request ? handleRemoveFormula : undefined}
              onInspect={onInspect}
            />
          ))}
        </div>
      )}
    </section>
  );
}
