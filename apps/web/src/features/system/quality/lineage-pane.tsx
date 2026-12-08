import { cn } from "cn";

import { formatCount } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  CodeLink,
  Count,
  entityLabels,
  MONO,
  NUM_CELL,
  NUM_HEAD,
  Pct,
  type QualityData,
  share,
} from "./shared";

type Provenance = QualityData["provenanceMix"][number];
type ProvenanceState = Exclude<keyof Provenance, "entityType">;

/** Sourced states take the categorical ramp; gaps read as hollow and warning. */
const PROVENANCE = [
  ["own", "Own", "bg-chart-1"],
  ["inherited", "Inherited", "bg-chart-2"],
  ["defaulted", "Defaulted", "bg-chart-3"],
  ["allocated", "Allocated", "bg-chart-4"],
  ["computed", "Computed", "bg-chart-5"],
  ["missing", "Missing", "bg-transparent ring-1 ring-queued ring-inset"],
  ["ambiguous", "Ambiguous", "bg-stalled-mark"],
] as const satisfies readonly (readonly [ProvenanceState, string, string])[];

const provenanceTotal = (row: Provenance) =>
  PROVENANCE.reduce((sum, [state]) => sum + row[state], 0);

function ProvenanceBar({ row }: { row: Provenance }) {
  const total = provenanceTotal(row);
  return (
    <span
      // The counts read in the columns beside it.
      aria-hidden
      className="flex h-2 w-full min-w-32 gap-px overflow-hidden rounded-[1.5px] bg-progress-track"
    >
      {total > 0
        ? PROVENANCE.filter(([state]) => row[state] > 0).map(
            ([state, , fill]) => (
              <span
                key={state}
                className={cn("h-full shrink-0", fill)}
                style={{ width: `${(100 * row[state]) / total}%` }}
              />
            ),
          )
        : null}
    </span>
  );
}

function ProvenanceMix({
  rows,
  labelFor,
}: {
  rows: readonly Provenance[];
  labelFor: (entityType: string) => string;
}) {
  return (
    <Section
      headingAs="h2"
      title="Provenance mix"
      count={rows.length}
      caption="Where each field envelope's value comes from, by entity."
      empty={rows.length === 0}
    >
      <Stack gap="sm">
        <ul
          aria-label="Provenance legend"
          className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground"
        >
          {PROVENANCE.map(([state, label, fill]) => (
            <li key={state} className="flex items-center gap-1">
              <span aria-hidden className={cn("size-2 rounded-[1px]", fill)} />
              {label}
            </li>
          ))}
        </ul>
        <StaticTable
          rows={rows.toSorted(
            (a, b) => provenanceTotal(b) - provenanceTotal(a),
          )}
          rowKey={(row) => row.entityType}
          className="min-w-4xl"
          emptyMessage="No field envelopes recorded."
          columns={[
            {
              id: "entity",
              header: "Entity",
              rowHeader: true,
              cellClassName: "font-medium whitespace-nowrap",
              cell: (row) => labelFor(row.entityType),
            },
            {
              id: "mix",
              header: "Mix",
              cellClassName: "w-1/4",
              cell: (row) => <ProvenanceBar row={row} />,
            },
            ...PROVENANCE.map(([state, label]) => ({
              id: state,
              header: label,
              headClassName: NUM_HEAD,
              cellClassName: NUM_CELL,
              cell: (row: Provenance) => (
                <Count
                  value={row[state]}
                  tone={
                    state === "missing" || state === "ambiguous"
                      ? "warning"
                      : undefined
                  }
                />
              ),
            })),
          ]}
        />
      </Stack>
    </Section>
  );
}

type StandingAnswer = QualityData["standingAnswerImpact"][number];

function StandingAnswers({ rows }: { rows: readonly StandingAnswer[] }) {
  const ranked = rows.toSorted((a, b) => b.affectedCount - a.affectedCount);
  const peak = ranked[0]?.affectedCount ?? 0;
  return (
    <Section
      headingAs="h3"
      compact
      title="Standing-answer impact"
      count={ranked.length}
      caption="Rules that answer a question once for every matching record."
      empty={ranked.length === 0}
    >
      <StaticTable
        rows={ranked}
        rowKey={(row) => row.shortcode}
        className="min-w-xl"
        emptyMessage="No standing answers apply yet."
        columns={[
          {
            id: "rule",
            header: "Rule",
            rowHeader: true,
            cell: (row) => <CodeLink code={row.shortcode} name={row.label} />,
          },
          {
            id: "affected",
            header: "Records",
            headClassName: NUM_HEAD,
            cellClassName: "w-1/3",
            cell: (row) => (
              <span className="flex items-center gap-2">
                <MeterBar value={row.affectedCount} max={peak} />
                <span className={cn(MONO, "w-12 text-right")}>
                  {formatCount(row.affectedCount)}
                </span>
              </span>
            ),
          },
        ]}
      />
    </Section>
  );
}

const RECIPE_STEPS = [
  ["totalLines", "Recipe lines"],
  ["linkedIngredient", "Linked ingredient"],
  ["linkedProduct", "Linked product"],
  ["hasNutrition", "Has nutrition"],
  ["hasUnitConversion", "Has unit conversion"],
  ["hasUsablePrice", "Has usable price"],
] as const satisfies readonly (readonly [
  keyof QualityData["recipeWaterfall"],
  string,
])[];

function RecipeWaterfall({
  waterfall,
}: {
  waterfall: QualityData["recipeWaterfall"];
}) {
  const total = waterfall.totalLines;
  const steps = RECIPE_STEPS.map(([key, label], index) => {
    const previous = index === 0 ? null : RECIPE_STEPS[index - 1];
    const count = waterfall[key];
    return {
      key,
      label,
      count,
      dropped: previous ? waterfall[previous[0]] - count : null,
    };
  });
  return (
    <Section
      headingAs="h3"
      compact
      title="Recipe resolution waterfall"
      caption="How far each recipe line resolves toward a priced, nutritioned product."
      empty={total === 0}
    >
      <StaticTable
        rows={steps}
        rowKey={(step) => step.key}
        className="min-w-xl"
        columns={[
          {
            id: "step",
            header: "Step",
            rowHeader: true,
            cellClassName: "w-44 whitespace-nowrap",
            cell: (step) => step.label,
          },
          {
            id: "bar",
            header: <span className="sr-only">Share of lines</span>,
            cell: (step) => <MeterBar value={step.count} max={total} />,
          },
          {
            id: "count",
            header: "Lines",
            headClassName: NUM_HEAD,
            cellClassName: `${NUM_CELL} w-20`,
            cell: (step) => formatCount(step.count),
          },
          {
            id: "share",
            header: "Of total",
            headClassName: NUM_HEAD,
            cellClassName: `${NUM_CELL} w-20`,
            cell: (step) => <Pct value={share(step.count, total)} />,
          },
          {
            id: "dropped",
            header: "Drop-off",
            headClassName: NUM_HEAD,
            cellClassName: `${NUM_CELL} w-20`,
            cell: (step) =>
              step.dropped === null ? (
                <span className="text-muted-foreground">—</span>
              ) : (
                <Count value={step.dropped} tone="warning" />
              ),
          },
        ]}
      />
    </Section>
  );
}

/** Where values come from: field provenance, standing answers, and recipe-line resolution. */
export function LineagePane({ data }: { data: QualityData }) {
  return (
    <Stack gap="lg">
      <ProvenanceMix rows={data.provenanceMix} labelFor={entityLabels(data)} />
      <StandingAnswers rows={data.standingAnswerImpact} />
      <RecipeWaterfall waterfall={data.recipeWaterfall} />
    </Stack>
  );
}
