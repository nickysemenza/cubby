import type { PlotGranularity } from "@cubby/schemas/plot";
import {
  PLOT_FORMULA_MAX_DEPTH,
  PLOT_FORMULA_MAX_NODES,
  evaluatePlotFormula,
  validateFormulaRequest,
  type PlotFormulaDependency,
  type PlotFormulaRatioMode,
  type PlotFormulaRequest,
  type PlotFormulaSeriesDescriptor,
  type PlotFormulaSeriesOut,
  type PlotFormulaSourceSeries,
} from "@cubby/schemas/plot";
import { cn } from "cn";
import { useMemo, useRef, useState } from "react";

import { formatCount, formatPercent } from "~/lib/number-format";
import { AddIcon } from "~/ui/icons/add.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import { Switch } from "~/ui/primitives/switch";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildFormulaTokenCatalog,
  compileTokensToExpression,
  expressionToTokens,
  formatFormulaTokenLabel,
  type FormulaEditorToken,
  type FormulaTokenCatalogItem,
} from "./formula-tokens";
import { formatPlotValue, plotUnitLabel } from "./plot-format";

export interface FormulaEditorProps {
  /** Available series in the current Explore query (for searchable ref tokens & unit checks). */
  readonly series: readonly PlotFormulaSeriesDescriptor[];
  /** Optional aligned query series for live evaluated value & coverage preview. */
  readonly alignedSeries?: readonly PlotFormulaSourceSeries[];
  /** Bucket count of `alignedSeries` when live preview data is present. */
  readonly bucketCount?: number;
  readonly granularity: PlotGranularity;
  /** Denied request IDs so live preview propagates authorization errors accurately. */
  readonly deniedRequestIds?: ReadonlyMap<string, string> | ReadonlySet<string>;
  /** Initial formula when editing an existing formula or starter copy. */
  readonly initialFormula?: PlotFormulaRequest | null;
  readonly onApply: (formula: PlotFormulaRequest) => void;
  readonly onCancel?: () => void;
  readonly onCopyLink?: (formula: PlotFormulaRequest) => void;
  /** Separate numerator/denominator/operand drill callback. */
  readonly onDrillDependency?: (dependency: PlotFormulaDependency) => void;
  readonly className?: string;
}

const CATEGORY_LABELS: Record<FormulaTokenCatalogItem["category"], string> = {
  series: "Series",
  operator: "Operators",
  transform: "Transforms",
  constant: "Constants",
};

const ROLE_LABELS: Record<PlotFormulaDependency["role"], string> = {
  numerator: "Numerator",
  denominator: "Denominator",
  operand: "Input",
};

function sanitizeFormulaId(label: string, fallback = "custom-formula"): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : fallback;
}

function FormulaTokenConfigBar({
  token,
  onUpdate,
}: {
  token: FormulaEditorToken;
  onUpdate: (
    id: string,
    updater: (tok: FormulaEditorToken) => FormulaEditorToken,
  ) => void;
}) {
  if (token.kind === "ratio") {
    return (
      <div className="rounded-well border border-border bg-fill-1 p-2.5">
        <Row justify="between" gap="sm" wrap>
          <span className="text-xs font-medium text-foreground">
            Ratio aggregation &amp; scale
          </span>
          <Row gap="xs" wrap>
            {(
              [
                ["ratio_of_sums", "Ratio of sums"],
                ["average_of_ratios", "Average of ratios"],
              ] as const satisfies readonly [PlotFormulaRatioMode, string][]
            ).map(([mode, text]) => (
              <Button
                key={mode}
                type="button"
                size="xs"
                variant={token.mode === mode ? "secondary" : "outline"}
                onClick={() =>
                  onUpdate(token.id, (t) =>
                    t.kind === "ratio" ? { ...t, mode } : t,
                  )
                }
              >
                {text}
              </Button>
            ))}
            <Button
              type="button"
              size="xs"
              variant={token.scale === "percent" ? "secondary" : "outline"}
              onClick={() =>
                onUpdate(token.id, (t) =>
                  t.kind === "ratio"
                    ? {
                        ...t,
                        scale: t.scale === "percent" ? "unit" : "percent",
                      }
                    : t,
                )
              }
            >
              {token.scale === "percent" ? "Scale: %" : "Scale: Unit"}
            </Button>
          </Row>
        </Row>
      </div>
    );
  }

  if (
    token.kind === "fn" &&
    (token.op === "rolling_mean" || token.op === "rolling_sum")
  ) {
    return (
      <div className="rounded-well border border-border bg-fill-1 p-2.5">
        <Row justify="between" gap="sm" wrap>
          <Row gap="xs" wrap>
            <span className="text-xs font-medium text-foreground">Window</span>
            {[4, 7, 14, 28].map((w) => (
              <Button
                key={w}
                type="button"
                size="xs"
                variant={token.window === w ? "secondary" : "outline"}
                onClick={() =>
                  onUpdate(token.id, (t) =>
                    t.kind === "fn" ? { ...t, window: w } : t,
                  )
                }
              >
                {formatCount(w)}
              </Button>
            ))}
          </Row>
          <div className="inline-flex items-center gap-2 text-xs text-foreground-secondary">
            <Switch
              id="formula-require-current"
              size="sm"
              checked={token.requireCurrent ?? true}
              onCheckedChange={(checked) =>
                onUpdate(token.id, (t) =>
                  t.kind === "fn" ? { ...t, requireCurrent: checked } : t,
                )
              }
            />
            <label htmlFor="formula-require-current">
              Require current observation
            </label>
          </div>
        </Row>
      </div>
    );
  }

  if (token.kind === "fn" && (token.op === "lag" || token.op === "change")) {
    return (
      <div className="rounded-well border border-border bg-fill-1 p-2.5">
        <Row justify="between" gap="sm" wrap>
          <Row gap="xs" wrap>
            <span className="text-xs font-medium text-foreground">Offset</span>
            {[1, 7, 14, 28].map((offset) => (
              <Button
                key={offset}
                type="button"
                size="xs"
                variant={
                  (token.offset ?? 1) === offset ? "secondary" : "outline"
                }
                onClick={() =>
                  onUpdate(token.id, (t) =>
                    t.kind === "fn" ? { ...t, offset } : t,
                  )
                }
              >
                {formatCount(offset)}
              </Button>
            ))}
          </Row>
          {token.op === "change" && (
            <Row gap="xs">
              <Button
                type="button"
                size="xs"
                variant={
                  (token.mode ?? "absolute") === "absolute"
                    ? "secondary"
                    : "outline"
                }
                onClick={() =>
                  onUpdate(token.id, (t) =>
                    t.kind === "fn" ? { ...t, mode: "absolute" } : t,
                  )
                }
              >
                Absolute
              </Button>
              <Button
                type="button"
                size="xs"
                variant={token.mode === "percent" ? "secondary" : "outline"}
                onClick={() =>
                  onUpdate(token.id, (t) =>
                    t.kind === "fn" ? { ...t, mode: "percent" } : t,
                  )
                }
              >
                Percent
              </Button>
            </Row>
          )}
        </Row>
      </div>
    );
  }

  return null;
}

export function FormulaEditor({
  series,
  alignedSeries,
  bucketCount,
  granularity,
  deniedRequestIds,
  initialFormula,
  onApply,
  onCancel,
  onCopyLink,
  onDrillDependency,
  className,
}: FormulaEditorProps) {
  const tokenSeqRef = useRef(100);
  const nextId = () => `ftok-${++tokenSeqRef.current}`;

  const [label, setLabel] = useState(
    initialFormula?.label ?? "Custom calculation",
  );
  const [tokens, setTokens] = useState<FormulaEditorToken[]>(() =>
    initialFormula ? expressionToTokens(initialFormula.expression) : [],
  );
  const [history, setHistory] = useState<FormulaEditorToken[][]>([]);
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [customConstant, setCustomConstant] = useState("");
  const [copied, setCopied] = useState(false);

  const catalog = useMemo(() => buildFormulaTokenCatalog(series), [series]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return catalog;
    return catalog.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.detail.toLowerCase().includes(q) ||
        item.keywords.includes(q),
    );
  }, [catalog, searchQuery]);

  const groupedCatalog = useMemo(() => {
    const groups: Record<
      FormulaTokenCatalogItem["category"],
      FormulaTokenCatalogItem[]
    > = {
      series: [],
      operator: [],
      transform: [],
      constant: [],
    };
    for (const item of filteredCatalog) {
      groups[item.category].push(item);
    }
    return groups;
  }, [filteredCatalog]);

  const commitTokens = (next: FormulaEditorToken[]) => {
    setHistory((prev) => [...prev.slice(-19), tokens]);
    setTokens(next);
  };

  const handleInsertItem = (item: FormulaTokenCatalogItem) => {
    const token = item.createToken(nextId);
    commitTokens([...tokens, token]);
    if (token.kind === "ratio" || token.kind === "fn") {
      setSelectedTokenId(token.id);
    }
  };

  const handleInsertCustomConstant = () => {
    const parsed = Number(customConstant.trim());
    if (!Number.isFinite(parsed) || customConstant.trim().length === 0) return;
    commitTokens([...tokens, { kind: "const", id: nextId(), value: parsed }]);
    setCustomConstant("");
  };

  const handleRemoveToken = (id: string) => {
    commitTokens(tokens.filter((t) => t.id !== id));
    if (selectedTokenId === id) setSelectedTokenId(null);
  };

  const handleUpdateToken = (
    id: string,
    updater: (tok: FormulaEditorToken) => FormulaEditorToken,
  ) => {
    commitTokens(tokens.map((t) => (t.id === id ? updater(t) : t)));
  };

  const handleUndo = () => {
    if (history.length === 0) return;
    const prev = history[history.length - 1]!;
    setHistory((h) => h.slice(0, -1));
    setTokens(prev);
  };

  const handleReset = () => {
    commitTokens(
      initialFormula ? expressionToTokens(initialFormula.expression) : [],
    );
    setLabel(initialFormula?.label ?? "Custom calculation");
    setSelectedTokenId(null);
  };

  const compileResult = useMemo(
    () => compileTokensToExpression(tokens),
    [tokens],
  );

  const formulaRequest = useMemo<PlotFormulaRequest | null>(() => {
    if (!compileResult.ok) return null;
    const trimmedLabel = label.trim() || "Custom calculation";
    return {
      id: initialFormula?.id ?? sanitizeFormulaId(trimmedLabel),
      label: trimmedLabel,
      shortLabel: trimmedLabel.slice(0, 32),
      expression: compileResult.expression,
      semanticTone: initialFormula?.semanticTone ?? null,
    };
  }, [compileResult, initialFormula, label]);

  const validation = useMemo(() => {
    if (!formulaRequest) return null;
    return validateFormulaRequest(formulaRequest, series, granularity);
  }, [formulaRequest, series, granularity]);

  const livePreview = useMemo<PlotFormulaSeriesOut | null>(() => {
    if (!formulaRequest || !alignedSeries || bucketCount === undefined) {
      return null;
    }
    return evaluatePlotFormula(formulaRequest, {
      bucketCount,
      granularity,
      series: alignedSeries,
      deniedRequestIds,
    });
  }, [
    formulaRequest,
    alignedSeries,
    bucketCount,
    granularity,
    deniedRequestIds,
  ]);

  const selectedToken = useMemo(
    () => tokens.find((t) => t.id === selectedTokenId) ?? null,
    [tokens, selectedTokenId],
  );

  const canApply = Boolean(formulaRequest && validation?.valid);

  const handleCopy = () => {
    if (!formulaRequest || !onCopyLink) return;
    onCopyLink(formulaRequest);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const dependencies =
    livePreview?.formula.dependencies ?? validation?.dependencies ?? [];

  return (
    <section
      aria-label="Formula editor"
      className={cn(
        "rounded-sheet border border-border bg-sheet p-4 text-foreground",
        className,
      )}
    >
      <Stack gap="md">
        {/* Header row: name input + history controls */}
        <Row justify="between" gap="sm" wrap>
          <div className="min-w-0 flex-1">
            <label
              htmlFor="formula-label-input"
              className="mb-1 block text-xs font-medium text-foreground-secondary"
            >
              Formula name
            </label>
            <Input
              id="formula-label-input"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. Refund rate or 7-day energy balance"
              aria-label="Formula name"
            />
          </div>
          <Row gap="xs" className="self-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={history.length === 0}
              onClick={handleUndo}
              aria-label="Undo token edit"
            >
              <UndoIcon className="size-3.5" />
              Undo
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleReset}
            >
              <ResetIcon className="size-3.5" />
              Reset
            </Button>
          </Row>
        </Row>

        {/* Active token strip */}
        <div className="rounded-well border border-border bg-well p-2.5">
          {tokens.length === 0 ? (
            <p className="flex min-h-9 items-center text-xs text-foreground-secondary">
              Select series, operators, or transforms below to build a
              unit-checked calculation.
            </p>
          ) : (
            <ul
              aria-label="Formula tokens"
              className="flex min-h-9 flex-wrap items-center gap-1.5"
            >
              {tokens.map((token) => {
                const isConfigurable =
                  token.kind === "ratio" ||
                  (token.kind === "fn" &&
                    (token.op === "rolling_mean" ||
                      token.op === "rolling_sum" ||
                      token.op === "lag" ||
                      token.op === "change"));
                const isSelected = selectedTokenId === token.id;
                const tokenLabel = formatFormulaTokenLabel(token);
                const badgeVariant =
                  token.kind === "ref"
                    ? "info"
                    : token.kind === "ratio" || token.kind === "fn"
                      ? "plum"
                      : token.kind === "const"
                        ? "secondary"
                        : "outline";

                return (
                  <li key={token.id} className="inline-flex items-center">
                    <Badge
                      variant={badgeVariant}
                      className={cn(
                        "gap-1 pr-1 font-mono text-xs tabular-nums",
                        isSelected && "ring-2 ring-ring",
                      )}
                    >
                      {isConfigurable ? (
                        <button
                          type="button"
                          aria-label={`Configure ${tokenLabel}`}
                          aria-pressed={isSelected}
                          onClick={() =>
                            setSelectedTokenId(isSelected ? null : token.id)
                          }
                          className="rounded-chip focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          {tokenLabel}
                        </button>
                      ) : (
                        <span>{tokenLabel}</span>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveToken(token.id)}
                        className="inline-flex size-4 items-center justify-center rounded-chip text-foreground-secondary hover:bg-fill-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        aria-label={`Remove ${tokenLabel}`}
                      >
                        <CloseIcon className="size-2.5" />
                      </button>
                    </Badge>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Inline parameter controls for selected ratio/transform token */}
        {selectedToken && (
          <FormulaTokenConfigBar
            token={selectedToken}
            onUpdate={handleUpdateToken}
          />
        )}

        {/* Searchable token palette */}
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <div className="relative min-w-48 flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-secondary" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search series, operators, rolling mean, ratio…"
                aria-label="Search formula tokens"
                className="pl-8"
              />
            </div>
            <Row gap="xs">
              <Input
                value={customConstant}
                onChange={(e) => setCustomConstant(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleInsertCustomConstant();
                  }
                }}
                inputMode="decimal"
                placeholder="Number"
                aria-label="Custom numeric constant"
                className="w-24 font-mono tabular-nums"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleInsertCustomConstant}
                disabled={
                  customConstant.trim().length === 0 ||
                  !Number.isFinite(Number(customConstant.trim()))
                }
              >
                <AddIcon className="size-3.5" />
                Add value
              </Button>
            </Row>
          </Row>

          <div className="grid gap-3 md:grid-cols-2">
            {(["series", "operator", "transform", "constant"] as const).map(
              (category) => {
                const items = groupedCatalog[category];
                if (items.length === 0) return null;
                return (
                  <div key={category} className="space-y-1.5">
                    <div className="text-xs font-medium text-foreground-secondary">
                      {CATEGORY_LABELS[category]}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {items.map((item) => (
                        <Button
                          key={item.key}
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => handleInsertItem(item)}
                          title={item.detail}
                        >
                          <span>{item.label}</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                );
              },
            )}
          </div>
        </Stack>

        {/* Live unit-checked preview */}
        <div aria-live="polite" className="border-t border-border pt-3">
          <Stack gap="sm">
            <Row justify="between" gap="sm" wrap>
              <span className="text-xs font-medium text-foreground-secondary">
                Live preview
              </span>
              {validation && (
                <Row gap="xs" wrap>
                  {validation.inferredUnit && (
                    <Badge variant="secondary" size="sm">
                      Unit: {plotUnitLabel(validation.inferredUnit)}
                    </Badge>
                  )}
                  {validation.ratioMode && (
                    <Badge variant="outline" size="sm">
                      {validation.ratioMode === "ratio_of_sums"
                        ? "Ratio of sums"
                        : "Average of ratios"}
                    </Badge>
                  )}
                  <Badge
                    variant="outline"
                    size="sm"
                    className="font-mono tabular-nums"
                  >
                    {formatCount(validation.nodeCount)}/
                    {formatCount(PLOT_FORMULA_MAX_NODES)} nodes · depth{" "}
                    {formatCount(validation.depth)}/
                    {formatCount(PLOT_FORMULA_MAX_DEPTH)}
                  </Badge>
                </Row>
              )}
            </Row>

            {!compileResult.ok ? (
              tokens.length > 0 && (
                <Alert variant="destructive">
                  <WarningIcon />
                  <AlertTitle>Incomplete expression</AlertTitle>
                  <AlertDescription>{compileResult.error}</AlertDescription>
                </Alert>
              )
            ) : validation && !validation.valid ? (
              <Alert variant="destructive">
                <WarningIcon />
                <AlertTitle>Cannot compute formula</AlertTitle>
                <AlertDescription>
                  {validation.reason ??
                    "Check units, grain, and referenced series."}
                </AlertDescription>
              </Alert>
            ) : (
              <div className="rounded-well border border-border bg-well px-3 py-2.5">
                <Row justify="between" gap="sm" wrap>
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs text-foreground">
                      {livePreview?.formula.displayFormula ??
                        validation?.displayFormula}
                    </div>
                    {livePreview && (
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-foreground-secondary">
                        <span>
                          Coverage:{" "}
                          <span className="font-mono text-foreground tabular-nums">
                            {formatPercent(livePreview.formula.coverage, {
                              maximumFractionDigits: 0,
                            })}
                          </span>
                        </span>
                        {livePreview.formula.reason && (
                          <span>· {livePreview.formula.reason}</span>
                        )}
                      </div>
                    )}
                  </div>
                  {livePreview && (
                    <div className="text-right font-mono text-base font-medium text-foreground tabular-nums">
                      {livePreview.formula.status === "unavailable"
                        ? "Unavailable"
                        : formatPlotValue(livePreview.total, livePreview.unit)}
                    </div>
                  )}
                </Row>
              </div>
            )}

            {/* Warnings */}
            {((livePreview?.formula.warnings.length ?? 0) > 0 ||
              (validation?.warnings.length ?? 0) > 0) && (
              <Alert variant="warning">
                <InfoIcon />
                <AlertTitle>Calculation note</AlertTitle>
                <AlertDescription>
                  {(
                    livePreview?.formula.warnings ??
                    validation?.warnings ??
                    []
                  ).join(" ")}
                </AlertDescription>
              </Alert>
            )}

            {/* Separate numerator / denominator / operand dependencies for drills */}
            {dependencies.length > 0 && (
              <div className="space-y-1">
                <div className="text-xs font-medium text-foreground-secondary">
                  Dependencies &amp; record drills
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {dependencies.map((dep) => {
                    const statusVariant =
                      dep.status === "ok"
                        ? "outline"
                        : dep.status === "denied"
                          ? "destructive"
                          : "warning";
                    return (
                      <Button
                        key={`${dep.requestId}:${dep.role}:${dep.breakdownKey ?? ""}`}
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={dep.status !== "ok" || !onDrillDependency}
                        onClick={() => onDrillDependency?.(dep)}
                      >
                        <Badge variant={statusVariant} size="xs">
                          {ROLE_LABELS[dep.role]}
                        </Badge>
                        <span>{dep.label ?? dep.requestId}</span>
                        {dep.breakdownKey && (
                          <span className="text-foreground-secondary">
                            [{dep.breakdownKey}]
                          </span>
                        )}
                        {dep.status !== "ok" && (
                          <span className="text-destructive">
                            ({dep.status})
                          </span>
                        )}
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}
          </Stack>
        </div>

        {/* Footer actions */}
        <Row
          justify="between"
          gap="sm"
          className="border-t border-border pt-3"
          wrap
        >
          <Row gap="xs">
            {onCopyLink && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canApply}
                onClick={handleCopy}
              >
                {copied ? (
                  <CheckIcon className="size-3.5" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
                {copied ? "Copied link" : "Copy link"}
              </Button>
            )}
          </Row>
          <Row gap="xs">
            {onCancel && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onCancel}
              >
                Cancel
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!canApply}
              onClick={() => {
                if (formulaRequest && validation?.valid) {
                  onApply(formulaRequest);
                }
              }}
            >
              Apply formula
            </Button>
          </Row>
        </Row>
      </Stack>
    </section>
  );
}
