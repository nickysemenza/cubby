import type { RecipeShortcode } from "@cubby/schemas/identifiers";
import type { RowDiagnosticOut } from "@cubby/schemas/recipe-shared";
import { useQuery } from "@tanstack/react-query";
import { match } from "ts-pattern";

import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatInstant } from "~/lib/date-format";
import { formatEstimate, formatKcal } from "~/lib/nutrition-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Badge } from "~/ui/primitives/badge";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";

import { CopyJsonButton } from "./copy-debug-button";
import { rowWarningLabels } from "./row-warning-labels";

/**
 * Debug-mode card explaining how this recipe's cost/calorie totals were
 * produced: persisted state vs a live compute (drift highlighted), per-row
 * usage classification + the consumption rule that fired, exact per-measure
 * error strings (the detail the table cells swallow into "—"), and the
 * unit-graph conversion path each measure traversed. Mounted only when the
 * navbar debug toggle is on — same convention as the Raw Details card — so the
 * explain query never fires in normal use.
 */

// Wrapping, top-aligned cells: measure cells stack a source line over the
// value/error string, which must wrap rather than widen the row.
const CELL_CLASS = "py-1 pr-2 pl-0 align-top whitespace-normal";

const sourceLabel = (
  s: RowDiagnosticOut["plan"]["cost"],
  usage?: RowDiagnosticOut["usage"],
): string =>
  match(s)
    .with({ kind: "own-full" }, () => "own amount")
    .with({ kind: "own-fraction" }, (s) => {
      const pct = `${Math.round(s.fraction * 1000) / 10}%`;
      if (usage === "marinade" && Math.abs(s.fraction - 0.15) < 1e-6) {
        return `own ×${s.fraction} (${pct} marinade default)`;
      }
      if (usage === "dredging" && Math.abs(s.fraction - 0.2) < 1e-6) {
        return `own ×${s.fraction} (${pct} dredge default)`;
      }
      return `own ×${s.fraction} (${pct} retained)`;
    })
    .with(
      { kind: "basis-fraction" },
      (s) => `${Math.round(s.fraction * 100)}% of basis`,
    )
    .with({ kind: "flat-grams" }, (s) => `flat ${s.grams} g`)
    .with({ kind: "missing" }, () => "—")
    .exhaustive();

const pathLabel = (
  path: { from_unit: string; to_unit: string; factor: number }[] | null,
): string | null => {
  const first = path?.[0];
  if (!path || !first) return null;
  const fmt = (f: number) => Number.parseFloat(f.toPrecision(4)).toString();
  return [
    first.from_unit,
    ...path.map((s) => `×${fmt(s.factor)}→ ${s.to_unit}`),
  ].join(" ");
};

const MeasureCell: React.FC<{
  diag: RowDiagnosticOut["price"] | RowDiagnosticOut["nutrient"];
  path?: { from_unit: string; to_unit: string; factor: number }[] | null;
}> = ({ diag, path }) => {
  if (!diag.ok) {
    return (
      <StatusText tone="destructive" className="text-xs">
        {diag.error}
      </StatusText>
    );
  }
  const value =
    "value" in diag
      ? `${Number.parseFloat(diag.value.toPrecision(4))} ${diag.unit}`
      : `${diag.kcal != null ? formatKcal(diag.kcal) : "· kcal"} (${diag.nutrientCount} codes)`;
  const route = path !== undefined ? pathLabel(path ?? null) : null;
  return (
    <span className="text-xs">
      {value}
      {route && (
        <span className="block font-mono text-2xs text-muted-foreground">
          {route}
        </span>
      )}
    </span>
  );
};

const DIAGNOSTIC_COLUMNS: StaticTableColumn<RowDiagnosticOut>[] = [
  {
    id: "row",
    header: "Row",
    cell: (d) => (
      <>
        {d.name}
        {d.sectionName && (
          <span className="block text-2xs text-muted-foreground">
            {d.sectionName}
          </span>
        )}
        {d.warnings?.map((warning) => (
          <StatusText
            key={warning.code}
            as="div"
            tone="warning"
            className="text-2xs"
            title={rowWarningLabels[warning.code].explanation}
          >
            {rowWarningLabels[warning.code].label}
            <span className="block text-muted-foreground">
              {warning.message}
            </span>
          </StatusText>
        ))}
      </>
    ),
  },
  {
    id: "usage",
    header: "Usage",
    cell: (d) => (
      <>
        <Badge variant="outline">{d.usage}</Badge>
        {!d.measured && (
          <span className="block text-2xs text-muted-foreground">
            unmeasured
            {d.basisGrams != null && ` · basis ${Math.round(d.basisGrams)} g`}
          </span>
        )}
      </>
    ),
  },
  ...(
    [
      ["cost", "Cost", "cost", "price", "money"],
      ["weight", "Weight", "weight", "gram", "weight"],
      ["nutrients", "Nutrients", "nutrients", "nutrient", "calories"],
    ] as const
  ).map(
    ([
      id,
      header,
      plan,
      measure,
      path,
    ]): StaticTableColumn<RowDiagnosticOut> => ({
      id,
      header,
      cell: (d) => (
        <>
          <span className="block text-2xs text-muted-foreground">
            {sourceLabel(d.plan[plan], d.usage)}
            {plan === "nutrients" &&
              d.nutritionSource &&
              ` · ${d.nutritionSource}`}
          </span>
          <MeasureCell diag={d[measure]} path={d.paths?.[path]} />
        </>
      ),
    }),
  ),
];

export const RecipeCostingDebugCard: React.FC<{
  recipeId: RecipeShortcode;
}> = ({ recipeId }) => {
  const { data, error, refetch } = useQuery(
    recipe.explainCosting.queryOptions({ id: recipeId }),
  );

  if (error) {
    return (
      <Section headingAs="h2" title="Costing debug">
        <InlineLoadFailure
          title="Couldn't explain the costing"
          error={error}
          onRetry={() => void refetch()}
        />
      </Section>
    );
  }
  if (!data) return null;

  const { persisted, computed, drift } = data;
  // When the live compute is known-degraded (USDA misses), drift against it is
  // expected and meaningless — don't shout about it.
  const showDrift =
    computed.complete &&
    (drift.cost || Object.values(drift.nutrition).some(Boolean));

  return (
    <Section
      headingAs="h2"
      title="Costing debug"
      actions={
        <CopyJsonButton
          value={data}
          title="Copy the full explain payload"
          label="copy explain"
        />
      }
    >
      {/* Persistence panel: stored vs live, staleness, completeness. */}
      <Row wrap align="center" gap="sm" className="text-xs">
        <Badge variant={persisted.stale ? "destructive" : "secondary"}>
          {persisted.stale ? "stale" : "fresh"}
        </Badge>
        {!computed.complete && (
          <Badge variant="destructive">USDA incomplete</Badge>
        )}
        <span className="text-muted-foreground">
          persisted{" "}
          {persisted.totals
            ? `${formatEstimate(persisted.totals.cost, "cost")} · ${formatEstimate(persisted.totals.nutrition.kcal, "kcal", "kcal")}`
            : "—"}
          {persisted.totalsComputedAt &&
            ` @ ${formatInstant(persisted.totalsComputedAt, "dateTime")}`}
        </span>
        <span className={showDrift ? "font-medium" : ""}>
          live {formatEstimate(computed.totals.cost, "cost")} ·{" "}
          {formatEstimate(computed.totals.nutrition.kcal, "kcal", "kcal")}
          {showDrift && (
            <Badge className="ml-1" variant="destructive">
              drift
            </Badge>
          )}
        </span>
      </Row>

      {computed.usdaMisses.length > 0 && (
        <StatusText as="div" tone="destructive" className="text-xs">
          USDA misses:{" "}
          {computed.usdaMisses
            .map((m) => `${m.ingredientName} (${m.productName} fdc ${m.fdcId})`)
            .join(", ")}
        </StatusText>
      )}

      {/* Per-row trace: usage, fired rule per measure, value-or-error + path. */}
      <StaticTable
        className="table-auto"
        rows={computed.diagnostics}
        columns={DIAGNOSTIC_COLUMNS}
        rowKey={(row) => row.id}
        headClassName="h-auto py-1 pr-2 pl-0"
        cellClassName={CELL_CLASS}
        rowClassName="align-top"
      />
    </Section>
  );
};
