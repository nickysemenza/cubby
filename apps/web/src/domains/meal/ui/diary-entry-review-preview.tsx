import {
  diaryMacroKeys,
  type CompactNutrientEstimate,
} from "@cubby/schemas/diary";
import {
  diaryEntryRefKey,
  type EntryChangeOut,
} from "@cubby/schemas/meal-entry-change";
import type { MealEntryEvidenceOut } from "@cubby/schemas/meal-fields";
import {
  TIER1_NUTRIENT_KEYS,
  TIER1_NUTRIENTS,
  type NutrientKey,
} from "@cubby/schemas/usda-food";
import { isEqual } from "es-toolkit";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { formatFoodAmount } from "./food-amount-editor";

const ACTION_LABELS = { relink: "Link", keep: "Keep", remove: "Remove" };
const SOURCE_LABELS = {
  manual: "manual food",
  product: "product",
  ingredient: "ingredient",
  recipe: "recipe",
};
const ESTIMATE_LABELS = {
  eyeballed: "Visual estimate",
  photo: "Estimated from a photo",
  menu: "Estimated from a menu",
  similar_food: "Estimated from a similar food",
  model: "Model estimate",
  import: "Imported estimate",
};
const UNITS = { KCAL: "kcal", G: "g", MG: "mg", UG: "µg" };

export function reviewNutrient(
  value: CompactNutrientEstimate | undefined,
  nutrient: NutrientKey,
): string {
  if (value == null) return "Unknown";
  if (value === "pending") return "Pending";
  const unit = UNITS[TIER1_NUTRIENTS[nutrient].unit];
  const quantity = (amount: number) => formatCount(amount, 2);
  if (typeof value === "number") return `${quantity(value)} ${unit}`;
  const range =
    value.upper == null
      ? quantity(value.lower)
      : `${quantity(value.lower)}–${quantity(value.upper)}`;
  const coverage =
    value.alternativesCovered != null && value.alternativesTotal != null
      ? ` · ${value.alternativesCovered} of ${value.alternativesTotal} alternatives`
      : "";
  return `${range} ${unit}${value.partial ? " known · partial" : ""}${coverage}`;
}

export function OriginalEntryEvidence({
  evidence,
}: {
  evidence: MealEntryEvidenceOut;
}) {
  const nutrients = evidence.nutrients;
  const recorded = TIER1_NUTRIENT_KEYS.flatMap((key) =>
    nutrients?.[key] == null
      ? []
      : [
          `${TIER1_NUTRIENTS[key].displayName} ${reviewNutrient(nutrients[key], key)}`,
        ],
  );
  return (
    <Disclosure
      summary="Original evidence"
      className="text-xs text-muted-foreground"
      keepFolded
    >
      <div className="space-y-1 pb-1 break-words">
        {evidence.name ? <p className="m-0">{evidence.name}</p> : null}
        <p className="m-0 flex flex-wrap gap-x-2 empty:hidden">
          {evidence.serving ? (
            <span>{formatFoodAmount(evidence.serving)}</span>
          ) : null}
          {evidence.grams != null ? (
            <span>
              {formatFoodAmount({ value: evidence.grams, unit: "g" })} recorded
            </span>
          ) : null}
          {evidence.localTime ? (
            <span>Logged for {evidence.localTime}</span>
          ) : null}
        </p>
        {recorded.length > 0 ? (
          <p className="m-0">{recorded.join(" · ")}</p>
        ) : null}
        {evidence.estimate ? (
          <p className="m-0">
            {ESTIMATE_LABELS[evidence.estimate.method]}
            {evidence.estimate.note ? (
              <>
                {" "}
                · <ShortcodeProse>{evidence.estimate.note}</ShortcodeProse>
              </>
            ) : null}
          </p>
        ) : null}
        {evidence.usda ? (
          <a
            className="text-link underline"
            href={`https://fdc.nal.usda.gov/food-details/${evidence.usda.fdcId}/nutrients`}
            target="_blank"
            rel="noopener noreferrer"
          >
            FoodData Central · {evidence.usda.description}
            <ExternalLinkIcon className="ml-0.5 inline size-3" aria-hidden />
          </a>
        ) : null}
      </div>
    </Disclosure>
  );
}

type Totals = EntryChangeOut["impact"][number]["actual"];

function DayTotals({ label, totals }: { label: string; totals: Totals }) {
  const changed = TIER1_NUTRIENT_KEYS.filter(
    (key) => !isEqual(totals.before?.[key], totals.after?.[key]),
  );
  const measures = [...new Set<NutrientKey>([...diaryMacroKeys, ...changed])];
  return (
    <div className="min-w-0 space-y-1">
      <h5 className="m-0 text-xs font-medium">{label}</h5>
      {totals.before === null && totals.after === null ? (
        <p className="m-0 text-xs text-muted-foreground">No counted intake</p>
      ) : (
        <StaticTable
          rows={measures}
          rowKey={(key) => key}
          aria-label={label}
          className="text-left tabular-nums"
          columns={(col) => [
            col.text("Nutrient", (key) => TIER1_NUTRIENTS[key].displayName, {
              rowHeader: true,
              headClassName: "w-1/3 px-2",
              cellClassName:
                "px-2 py-1 align-top break-words whitespace-normal",
            }),
            {
              id: "before",
              header: "Before",
              headClassName: "px-2",
              cellClassName:
                "px-2 py-1 align-top break-words whitespace-normal",
              cell: (key) =>
                totals.before === null
                  ? "No intake"
                  : reviewNutrient(totals.before[key], key),
            },
            {
              id: "after",
              header: "After",
              headClassName: "px-2",
              cellClassName:
                "px-2 py-1 align-top break-words whitespace-normal",
              cell: (key) =>
                totals.after === null
                  ? "No intake"
                  : reviewNutrient(totals.after[key], key),
            },
          ]}
        />
      )}
    </div>
  );
}

function EntryValue({
  value,
}: {
  value: EntryChangeOut["rows"][number]["before"];
}) {
  const grams = value.grams;
  return (
    <span>
      <span className="font-medium">{value.name}</span>
      {" · "}
      {SOURCE_LABELS[value.sourceKind]}
      {" · "}
      {value.amount ? formatFoodAmount(value.amount) : "Amount missing"}
      {grams != null && value.amount?.unit !== "g" ? (
        <> · {formatFoodAmount({ value: grams, unit: "g" })} calculated</>
      ) : null}
      {" · "}
      {reviewNutrient(value.nutrition.kcal, "kcal")}
    </span>
  );
}

export function EntryChangePreview({ result }: { result: EntryChangeOut }) {
  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <h3 className="m-0 text-sm font-semibold">Entry changes</h3>
        <ul className="m-0 list-none divide-y divide-border border-y border-border p-0">
          {result.rows.map((row) => (
            <li
              key={diaryEntryRefKey(row.entry)}
              className="space-y-1 py-2 text-xs break-words"
            >
              <p className="m-0 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <strong>{ACTION_LABELS[row.action]}</strong>
                <span>
                  {row.eater.name} · {formatCalendarDay(row.date, "dateShort")}
                </span>
                <EntityRefLink
                  entity="meal"
                  id={row.entry.mealId}
                  name="Meal"
                />
              </p>
              <p className="m-0">
                <EntryValue value={row.before} />
              </p>
              {row.action === "relink" && row.after ? (
                <p className="m-0">
                  After linking · <EntryValue value={row.after} />
                </p>
              ) : null}
              {row.action === "remove" ? (
                <>
                  <p className="m-0 text-destructive">
                    This row and its recorded nutrition will be removed.
                  </p>
                  <Disclosure summary="Nutrition in this row" keepFolded>
                    <p className="m-0">
                      {TIER1_NUTRIENT_KEYS.filter(
                        (key) => row.before.nutrition[key] != null,
                      )
                        .map(
                          (key) =>
                            `${TIER1_NUTRIENTS[key].displayName} ${reviewNutrient(row.before.nutrition[key], key)}`,
                        )
                        .join(" · ") || "No recorded nutrients"}
                    </p>
                  </Disclosure>
                </>
              ) : null}
              {row.blocked ? (
                <p className="m-0 text-destructive">
                  {row.blocked === "amount_missing"
                    ? "Enter a verified amount before linking this entry."
                    : "This entry already points to the selected catalog food."}
                </p>
              ) : null}
              {row.warnings.includes("amount_not_convertible") ? (
                <p className="m-0 text-destructive">
                  The catalog food can’t convert this unit. Check the amount and
                  unit before approving.
                </p>
              ) : row.warnings.includes("nutrition_unknown") ? (
                <p className="m-0 text-destructive">
                  The linked entry has unknown calories.
                </p>
              ) : null}
              {row.becomesUnknown.length > 0 ? (
                <p className="m-0 text-destructive">
                  Becomes unknown ·{" "}
                  {row.becomesUnknown
                    .map(
                      (key) =>
                        `${TIER1_NUTRIENTS[key].displayName} (${reviewNutrient(row.before.nutrition[key], key)})`,
                    )
                    .join(", ")}
                </p>
              ) : null}
              {row.evidence ? (
                <OriginalEntryEvidence evidence={row.evidence} />
              ) : null}
            </li>
          ))}
        </ul>
      </section>
      <section className="space-y-2">
        <h3 className="m-0 text-sm font-semibold">Daily nutrition impact</h3>
        {result.impact.map(({ eater, date, actual, projected }) => (
          <div
            key={`${eater.id}:${date}`}
            className="space-y-2 border-t border-border pt-2"
          >
            <h4 className="m-0 text-sm font-medium">
              {eater.name} · {formatCalendarDay(date, "dateShort")}
            </h4>
            <div className="grid gap-3 sm:grid-cols-2">
              <DayTotals label="Eaten" totals={actual} />
              <DayTotals label="With plans" totals={projected} />
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
