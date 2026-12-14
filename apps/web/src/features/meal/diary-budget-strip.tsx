import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { cn } from "cn";
import { useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";
import {
  compactEstimateText,
  estimateStatusText,
} from "~/lib/nutrition-format";
import { draftNumber, numberDraft, NumberInput } from "~/ui/forms/number-input";
import { AdjustIcon } from "~/ui/icons/adjust.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Label } from "~/ui/primitives/label";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";
import { SunroomSheet, Well } from "~/ui/surfaces/sunroom";

import {
  DIARY_MACRO_META,
  type DiaryDayCompleteness,
  type DiaryMacroBudgetRow,
  type DiaryMacroKey,
  type DiaryPersonBudget,
  type DiaryTargets,
} from "./diary-model";
import { MealNutritionEstimates } from "./meal-nutrition";

const MACRO_BAR_TONES: Record<
  DiaryMacroKey,
  { actual: string; projected: string }
> = {
  kcal: { actual: "bg-primary", projected: "bg-primary/35" },
  protein: { actual: "bg-chart-1", projected: "bg-chart-1/35" },
  carbs: { actual: "bg-chart-3", projected: "bg-chart-3/35" },
  fat: { actual: "bg-chart-5", projected: "bg-chart-5/35" },
  fiber: { actual: "bg-chart-2", projected: "bg-chart-2/35" },
};

const COMPLETENESS_COPY: Record<
  DiaryDayCompleteness,
  { label: string; variant: "secondary" | "info" | "warning" | "positive" }
> = {
  empty: { label: "Nothing logged yet", variant: "secondary" },
  planned_only: { label: "Planned only", variant: "info" },
  in_progress: { label: "Meals planned ahead", variant: "info" },
  partial_nutrients: { label: "Partial nutrient coverage", variant: "warning" },
  complete: { label: "Nutrients covered", variant: "positive" },
};

function formatMacroNum(value: number, key: DiaryMacroKey): string {
  return formatCount(Math.round(value), 0) + (key === "kcal" ? "" : " g");
}

function formatRemainingCopy(
  value: number | null,
  key: DiaryMacroKey,
  partial: boolean,
): { text: string; over: boolean } {
  if (value == null) return { text: "—", over: false };
  const rounded = Math.round(value);
  const unit = key === "kcal" ? " kcal" : " g";
  const prefix = partial ? "≤ " : "";
  if (rounded < 0) {
    return {
      text: `${formatCount(Math.abs(rounded), 0)}${unit} over`,
      over: true,
    };
  }
  return {
    text: `${prefix}${formatCount(rounded, 0)}${unit} left`,
    over: false,
  };
}

function DualLayerTrack({
  row,
  compact = false,
}: {
  row: DiaryMacroBudgetRow;
  compact?: boolean;
}) {
  if (row.target == null || row.target <= 0) return null;
  const actual = row.actualValue ?? 0;
  const projected = row.projectedValue ?? actual;
  const max = Math.max(row.target, projected);
  const actualPct = Math.min(100, (actual / max) * 100);
  const plannedDeltaPct = Math.min(
    100 - actualPct,
    (Math.max(0, projected - actual) / max) * 100,
  );
  const targetMarkerPct =
    projected > row.target ? (row.target / max) * 100 : null;
  const overActual = actual > row.target;
  const tone = MACRO_BAR_TONES[row.key];

  return (
    <div
      className={cn(
        "relative w-full overflow-hidden rounded-full bg-well",
        compact ? "h-1.5" : "h-2",
      )}
    >
      <progress
        aria-label={`${row.label} progress`}
        max={Math.round(row.target)}
        value={Math.min(Math.round(row.target), Math.round(actual))}
        className="sr-only"
      />
      <div aria-hidden="true" className="flex h-full w-full">
        {actualPct > 0 ? (
          <span
            className={cn(
              "h-full transition-[width] duration-(--brand-motion-standard) ease-move",
              overActual ? "bg-warning" : tone.actual,
            )}
            style={{ width: `${actualPct}%` }}
          />
        ) : null}
        {plannedDeltaPct > 0 ? (
          <span
            className={cn(
              "h-full transition-[width] duration-(--brand-motion-standard) ease-move",
              tone.projected,
            )}
            style={{ width: `${plannedDeltaPct}%` }}
          />
        ) : null}
      </div>
      {targetMarkerPct != null ? (
        <span
          aria-hidden="true"
          className="absolute inset-y-0 w-0.5 bg-foreground-strong/70"
          style={{ left: `${targetMarkerPct}%` }}
        />
      ) : null}
    </div>
  );
}

function MacroBudgetTile({
  row,
  estimated,
  showProjected,
}: {
  row: DiaryMacroBudgetRow;
  estimated: boolean;
  showProjected: boolean;
}) {
  const estimate = showProjected ? row.projected : row.actual;
  const value = showProjected ? row.projectedValue : row.actualValue;
  const remaining = showProjected ? row.projectedRemaining : row.remaining;
  const compact =
    value === 0 && !row.isMissing
      ? "0"
      : compactEstimateText(estimate, row.key === "kcal" ? "kcal" : "macro");
  const prefix = estimated && compact !== "—" && compact !== "0" ? "~" : "";
  const rem = formatRemainingCopy(remaining, row.key, row.isPartial);

  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-well border border-hairline-soft bg-sheet px-3 py-2.5">
      <Row align="baseline" justify="between" gap="xs">
        <span className="text-xs font-medium text-foreground-secondary">
          {row.label}
        </span>
        {row.target != null ? (
          <span
            className={cn(
              "font-mono text-2xs tabular-nums",
              rem.over
                ? "font-medium text-warning-ink"
                : "text-muted-foreground",
            )}
          >
            {rem.text}
          </span>
        ) : (
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {row.unit}
          </span>
        )}
      </Row>

      <div
        className="flex items-baseline gap-1 font-mono text-lg font-semibold tracking-[-0.02em] text-foreground-strong tabular-nums"
        title={estimateStatusText(estimate) ?? undefined}
      >
        <span>
          {prefix}
          {compact}
        </span>
        {row.target != null ? (
          <span className="text-xs font-normal text-muted-foreground">
            / {formatCount(Math.round(row.target), 0)}
            {row.key === "kcal" ? "" : " g"}
          </span>
        ) : (
          <span className="text-xs font-normal text-muted-foreground">
            {row.unit}
          </span>
        )}
      </div>

      <DualLayerTrack row={row} compact />

      {row.projectedValue != null &&
      row.actualValue != null &&
      Math.abs(row.projectedValue - row.actualValue) >= 1 ? (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {showProjected
            ? `Logged ${formatMacroNum(row.actualValue, row.key)}`
            : `Projected ${formatMacroNum(row.projectedValue, row.key)}`}
        </span>
      ) : row.isMissing ? (
        <span className="text-2xs text-warning-ink">Missing data</span>
      ) : null}
    </div>
  );
}

export function DiaryBudgetStrip({
  budget,
  allBudgets,
  onSaveLocalTarget,
  onClearLocalTarget,
  onOpenBothComparison,
}: {
  budget: DiaryPersonBudget;
  allBudgets: readonly DiaryPersonBudget[];
  onSaveLocalTarget: (
    partyId: LedgerPartyShortcode,
    values: Omit<DiaryTargets, "source">,
  ) => void;
  onClearLocalTarget: (partyId: LedgerPartyShortcode) => void;
  onOpenBothComparison?: () => void;
}) {
  const [basis, setBasis] = useState<"actual" | "projected">("actual");
  const [editingTargets, setEditingTargets] = useState(false);

  const hasPlannedAhead = budget.counts.planned > 0;
  const effectiveBasis = hasPlannedAhead ? basis : "actual";
  const showProjected = effectiveBasis === "projected";

  const kcal = budget.macros.kcal;
  const headlineValue = showProjected ? kcal.projectedValue : kcal.actualValue;
  const headlineRemaining = showProjected
    ? kcal.projectedRemaining
    : kcal.remaining;
  const remainingCopy = formatRemainingCopy(
    headlineRemaining,
    "kcal",
    kcal.isPartial,
  );
  const completenessMeta = COMPLETENESS_COPY[budget.completeness];
  const hasMultipleMembers = allBudgets.length > 1;

  return (
    <>
      <SunroomSheet className="p-4">
        <Stack gap="md">
          <Row align="start" justify="between" gap="md" wrap>
            <div className="min-w-0">
              <Row align="center" gap="xs" wrap>
                <h2 className="text-base font-semibold text-foreground-strong">
                  <EntityRefLink
                    entity="ledgerParty"
                    id={budget.eater.id}
                    name={budget.eater.name}
                    bare
                  />
                </h2>
                <Badge variant={completenessMeta.variant} size="sm">
                  {completenessMeta.label}
                </Badge>
                {budget.hasEstimates ? (
                  <Badge variant="secondary" size="sm">
                    ~ Includes estimates
                  </Badge>
                ) : null}
                {budget.targetSource === "local" ? (
                  <Badge variant="outline" size="sm">
                    Local targets
                  </Badge>
                ) : budget.targetSource === "program" ? (
                  <Badge variant="info" size="sm">
                    Program targets
                  </Badge>
                ) : null}
              </Row>

              <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
                {kcal.target != null ? (
                  <>
                    <div className="flex items-baseline gap-1.5">
                      <span
                        className={cn(
                          "font-display text-hero font-[650] tracking-[-0.03em] tabular-nums",
                          remainingCopy.over
                            ? "text-warning-ink"
                            : "text-foreground-strong",
                        )}
                      >
                        {headlineRemaining != null
                          ? formatCount(
                              Math.round(Math.abs(headlineRemaining)),
                              0,
                            )
                          : "—"}
                      </span>
                      <span className="text-sm text-foreground-secondary">
                        {remainingCopy.over
                          ? "kcal over target"
                          : showProjected
                            ? "kcal left after planned"
                            : "kcal remaining"}
                      </span>
                    </div>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {budget.hasEstimates && headlineValue ? "~" : ""}
                      {headlineValue != null
                        ? `${formatCount(Math.round(headlineValue), 0)}${kcal.isPartial ? "+" : ""}`
                        : "—"}
                      {" / "}
                      {formatCount(Math.round(kcal.target), 0)} kcal
                    </span>
                  </>
                ) : (
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-display text-hero font-[650] tracking-[-0.03em] text-foreground-strong tabular-nums">
                      {budget.hasEstimates && headlineValue ? "~" : ""}
                      {headlineValue != null
                        ? `${formatCount(Math.round(headlineValue), 0)}${kcal.isPartial ? "+" : ""}`
                        : "—"}
                    </span>
                    <span className="text-sm text-foreground-secondary">
                      {showProjected ? "kcal projected" : "kcal logged"}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <Row align="center" gap="xs" wrap>
              {hasPlannedAhead ? (
                <fieldset
                  aria-label="Totals view"
                  className="m-0 inline-flex rounded-control border border-border bg-well p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={effectiveBasis === "actual"}
                    onClick={() => setBasis("actual")}
                    className={cn(
                      "rounded-[calc(var(--brand-radius-control)-2px)] px-2.5 py-1 text-xs font-medium transition-colors",
                      effectiveBasis === "actual"
                        ? "bg-sheet text-foreground-strong shadow-[var(--shadow-sheet)]"
                        : "text-foreground-secondary hover:text-foreground",
                    )}
                  >
                    Logged ({budget.counts.logged + budget.counts.assumed})
                  </button>
                  <button
                    type="button"
                    aria-pressed={effectiveBasis === "projected"}
                    onClick={() => setBasis("projected")}
                    className={cn(
                      "rounded-[calc(var(--brand-radius-control)-2px)] px-2.5 py-1 text-xs font-medium transition-colors",
                      effectiveBasis === "projected"
                        ? "bg-sheet text-foreground-strong shadow-[var(--shadow-sheet)]"
                        : "text-foreground-secondary hover:text-foreground",
                    )}
                  >
                    Projected (+{budget.counts.planned})
                  </button>
                </fieldset>
              ) : null}

              {hasMultipleMembers && onOpenBothComparison ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onOpenBothComparison}
                >
                  <PeopleIcon className="size-3.5" />
                  Both budgets
                </Button>
              ) : null}

              {budget.targetSource !== "program" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setEditingTargets(true)}
                >
                  <AdjustIcon className="size-3.5" />
                  {budget.targetSource ? "Targets" : "Set targets"}
                </Button>
              ) : null}
            </Row>
          </Row>

          <DualLayerTrack row={kcal} />

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(["protein", "carbs", "fat", "fiber"] as const).map((key) => (
              <MacroBudgetTile
                key={key}
                row={budget.macros[key]}
                estimated={budget.hasEstimates}
                showProjected={showProjected}
              />
            ))}
          </div>

          <Row align="center" justify="between" gap="sm" wrap>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {budget.counts.planned > 0 ? (
                <span>
                  Projected includes {budget.counts.planned} planned{" "}
                  {budget.counts.planned === 1 ? "item" : "items"} ahead of
                  mealtime.
                </span>
              ) : null}
              {budget.missingNutrientFoods > 0 ? (
                <span className="inline-flex items-center gap-1 text-warning-ink">
                  <InfoIcon className="size-3.5" />
                  {budget.missingNutrientFoods}{" "}
                  {budget.missingNutrientFoods === 1 ? "food is" : "foods are"}{" "}
                  missing nutrition data (+ marks known subtotals; missing is
                  never counted as 0).
                </span>
              ) : null}
            </div>

            <Disclosure summary="Micronutrients" keepFolded className="text-xs">
              <div className="mt-2 border-t pt-3">
                <MealNutritionEstimates
                  totals={
                    showProjected ? budget.projectedTotals : budget.actualTotals
                  }
                />
              </div>
            </Disclosure>
          </Row>
        </Stack>
      </SunroomSheet>

      {editingTargets ? (
        <TargetsEditorOverlay
          eaterName={budget.eater.name}
          current={budget.macros}
          onClose={() => setEditingTargets(false)}
          onSave={(values) => {
            onSaveLocalTarget(budget.eater.id, values);
            setEditingTargets(false);
          }}
          onClear={() => {
            onClearLocalTarget(budget.eater.id);
            setEditingTargets(false);
          }}
        />
      ) : null}
    </>
  );
}

/** Side-by-side comparison of both household members' daily budgets. */
export function BothBudgetsOverview({
  budgets,
  onSelectMember,
  onEditTargets,
}: {
  budgets: readonly DiaryPersonBudget[];
  onSelectMember?: (partyId: LedgerPartyShortcode) => void;
  onEditTargets?: (partyId: LedgerPartyShortcode) => void;
}) {
  if (budgets.length === 0) return null;
  return (
    <SunroomSheet className="p-4">
      <Stack gap="sm">
        <Row align="center" justify="between" gap="sm" wrap>
          <h2 className="text-sm font-semibold text-foreground-strong">
            Both household budgets
          </h2>
          <Description size="xs">
            Compare remaining macros across both members before portioning
            shared dishes.
          </Description>
        </Row>
        <div className="grid gap-3 md:grid-cols-2">
          {budgets.map((budget) => {
            const kcal = budget.macros.kcal;
            const protein = budget.macros.protein;
            const kcalRem = formatRemainingCopy(
              kcal.projectedRemaining,
              "kcal",
              kcal.isPartial,
            );
            const proteinRem = formatRemainingCopy(
              protein.projectedRemaining,
              "protein",
              protein.isPartial,
            );
            return (
              <Well
                key={budget.eater.id}
                className="flex flex-col gap-2.5 border border-hairline-soft p-3"
              >
                <Row align="center" justify="between" gap="xs">
                  <button
                    type="button"
                    className="text-left text-sm font-semibold text-foreground-strong hover:underline"
                    onClick={() => onSelectMember?.(budget.eater.id)}
                  >
                    {budget.eater.name}
                  </button>
                  <Row align="center" gap="xs">
                    {budget.counts.planned > 0 ? (
                      <Badge variant="info" size="xs">
                        +{budget.counts.planned} planned
                      </Badge>
                    ) : null}
                    {budget.targetSource !== "program" && onEditTargets ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => onEditTargets(budget.eater.id)}
                      >
                        {budget.targetSource ? "Targets" : "Set targets"}
                      </Button>
                    ) : null}
                  </Row>
                </Row>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <div className="text-2xs text-muted-foreground">
                      Calories (projected)
                    </div>
                    <div className="font-mono text-sm font-semibold text-foreground-strong tabular-nums">
                      {kcal.projectedValue != null
                        ? `${formatCount(Math.round(kcal.projectedValue), 0)}${kcal.isPartial ? "+" : ""}`
                        : "—"}
                      {kcal.target != null ? (
                        <span className="font-normal text-muted-foreground">
                          {" / "}
                          {formatCount(Math.round(kcal.target), 0)}
                        </span>
                      ) : (
                        <span className="font-normal text-muted-foreground">
                          {" "}
                          kcal
                        </span>
                      )}
                    </div>
                    {kcal.target != null ? (
                      <div
                        className={cn(
                          "font-mono text-2xs tabular-nums",
                          kcalRem.over
                            ? "text-warning-ink"
                            : "text-muted-foreground",
                        )}
                      >
                        {kcalRem.text}
                      </div>
                    ) : null}
                  </div>
                  <div>
                    <div className="text-2xs text-muted-foreground">
                      Protein (projected)
                    </div>
                    <div className="font-mono text-sm font-semibold text-foreground-strong tabular-nums">
                      {protein.projectedValue != null
                        ? `${formatCount(Math.round(protein.projectedValue), 0)} g`
                        : "—"}
                      {protein.target != null ? (
                        <span className="font-normal text-muted-foreground">
                          {" / "}
                          {formatCount(Math.round(protein.target), 0)} g
                        </span>
                      ) : null}
                    </div>
                    {protein.target != null ? (
                      <div
                        className={cn(
                          "font-mono text-2xs tabular-nums",
                          proteinRem.over
                            ? "text-warning-ink"
                            : "text-muted-foreground",
                        )}
                      >
                        {proteinRem.text}
                      </div>
                    ) : null}
                  </div>
                </div>

                <DualLayerTrack row={kcal} compact />

                <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
                  <span>
                    C{" "}
                    {budget.macros.carbs.projectedValue != null
                      ? `${formatCount(Math.round(budget.macros.carbs.projectedValue), 0)} g`
                      : "—"}
                  </span>
                  <span>
                    F{" "}
                    {budget.macros.fat.projectedValue != null
                      ? `${formatCount(Math.round(budget.macros.fat.projectedValue), 0)} g`
                      : "—"}
                  </span>
                  <span>
                    Fib{" "}
                    {budget.macros.fiber.projectedValue != null
                      ? `${formatCount(Math.round(budget.macros.fiber.projectedValue), 0)} g`
                      : "—"}
                  </span>
                </div>
              </Well>
            );
          })}
        </div>
      </Stack>
    </SunroomSheet>
  );
}

export function TargetsEditorOverlay({
  eaterName,
  current,
  onClose,
  onSave,
  onClear,
}: {
  eaterName: string;
  current: Record<DiaryMacroKey, DiaryMacroBudgetRow>;
  onClose: () => void;
  onSave: (values: Omit<DiaryTargets, "source">) => void;
  onClear: () => void;
}) {
  const idPrefix = useId();
  const [values, setValues] = useState<Record<DiaryMacroKey, string>>({
    kcal: current.kcal.target != null ? String(current.kcal.target) : "",
    protein:
      current.protein.target != null ? String(current.protein.target) : "",
    carbs: current.carbs.target != null ? String(current.carbs.target) : "",
    fat: current.fat.target != null ? String(current.fat.target) : "",
    fiber: current.fiber.target != null ? String(current.fiber.target) : "",
  });

  const parseField = (text: string): number | null => {
    const n = Number(text.trim());
    return text.trim() && Number.isFinite(n) && n > 0 ? n : null;
  };

  const handleSave = () => {
    onSave({
      kcal: parseField(values.kcal),
      protein: parseField(values.protein),
      carbs: parseField(values.carbs),
      fat: parseField(values.fat),
      fiber: parseField(values.fiber),
    });
  };

  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Daily targets for ${eaterName}`}
      description="Stored locally in this browser until server Program targets are connected."
      onCancel={onClose}
      primary={{ label: "Save targets", onClick: handleSave }}
      footer={
        <Button type="button" variant="ghost" size="sm" onClick={onClear}>
          Clear local targets
        </Button>
      }
    >
      <Stack gap="md">
        <div className="grid grid-cols-2 gap-3">
          {DIARY_MACRO_META.map(({ key, label, unit }) => {
            const fieldId = `${idPrefix}-${key}`;
            return (
              <div
                key={key}
                className={cn("grid gap-1.5", key === "kcal" && "col-span-2")}
              >
                <Label htmlFor={fieldId}>
                  {label} ({unit})
                </Label>
                <NumberInput
                  id={fieldId}
                  min={0}
                  step="any"
                  placeholder="Optional"
                  value={draftNumber(values[key])}
                  onValueChange={(next) =>
                    setValues((prev) => ({
                      ...prev,
                      [key]: numberDraft(next),
                    }))
                  }
                />
              </div>
            );
          })}
        </div>
      </Stack>
    </Overlay>
  );
}
