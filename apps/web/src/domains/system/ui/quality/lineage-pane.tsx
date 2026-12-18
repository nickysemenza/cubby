import type { RecipeCoveragePage } from "@cubby/schemas/observability";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { useState } from "react";

import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { quietHoursEnd } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ErrorDisplay } from "~/ui/primitives/error-display";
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
  keyof RecipeCoveragePage["counts"],
  string,
])[];

function RecipeResolutionCoverage({
  waterfall,
}: {
  waterfall: RecipeCoveragePage["counts"];
}) {
  const total = waterfall.totalLines;
  const steps = RECIPE_STEPS.map(([key, label]) => ({
    key,
    label,
    count: waterfall[key],
  }));
  return (
    <Section
      headingAs="h3"
      compact
      title="Recipe resolution coverage"
      caption="Independent coverage of each recipe line across ingredient linking, product linking, nutrition, unit conversion, and pricing."
      empty={total === 0}
    >
      <StaticTable
        rows={steps}
        rowKey={(step) => step.key}
        columns={[
          {
            id: "step",
            header: "Coverage dimension",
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
        ]}
      />
    </Section>
  );
}

function RecipeCoverage({
  revision,
  quietHours,
}: {
  revision: string | null;
  quietHours: boolean;
}) {
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  const clientQuiet = quietHours || Boolean(quietHoursEnd(new Date(now)));
  const read = useQuery({
    queryKey: [...observability.recipeCoverage.queryKey({}), revision],
    enabled: !clientQuiet,
    queryFn: async ({ signal }) => {
      if (quietHoursEnd(new Date())) {
        return { skippedQuietHours: true as const, counts: null };
      }
      const result = await observability.recipeCoverage.call({});
      if (result.skippedQuietHours) {
        return { skippedQuietHours: true as const, counts: null };
      }
      const totals = { ...result.counts };
      let after = result.nextAfter;
      while (after) {
        signal.throwIfAborted();
        if (quietHoursEnd(new Date())) {
          return { skippedQuietHours: true as const, counts: null };
        }
        const page = await observability.recipeCoverage.call({ after });
        if (page.skippedQuietHours) {
          return { skippedQuietHours: true as const, counts: null };
        }
        for (const [key] of RECIPE_STEPS) totals[key] += page.counts[key];
        if (page.nextAfter === after)
          throw new Error("Recipe coverage did not advance");
        after = page.nextAfter;
      }
      return { skippedQuietHours: false as const, counts: totals };
    },
    retry: false,
  });
  if (clientQuiet || read.data?.skippedQuietHours) {
    return (
      <p className="text-xs text-muted-foreground">
        Live recipe coverage scan paused during quiet hours to keep Neon asleep.
      </p>
    );
  }
  if (read.isError)
    return (
      <ErrorDisplay
        title="recipe coverage"
        error={read.error}
        onRetry={() => void read.refetch()}
      />
    );
  return read.data?.counts ? (
    <RecipeResolutionCoverage waterfall={read.data.counts} />
  ) : (
    <output>Checking recipe lines…</output>
  );
}

/** Where values come from: field provenance, standing answers, and recipe-line resolution. */
export function LineagePane({
  data,
  revision,
  quietHours = false,
}: {
  data: QualityData;
  revision: string | null;
  quietHours?: boolean;
}) {
  return (
    <Stack gap="lg">
      <ProvenanceMix rows={data.provenanceMix} labelFor={entityLabels(data)} />
      <StandingAnswers rows={data.standingAnswerImpact} />
      <RecipeCoverage revision={revision} quietHours={quietHours} />
    </Stack>
  );
}
