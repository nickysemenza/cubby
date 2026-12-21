import {
  dataChecksByEntity,
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckKind,
  dataCheckLabel,
  dataCheckWeight,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import type { qualityComparison } from "@cubby/schemas/observability";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";

import { WhyValue } from "~/entity/fields/explanation/why-value";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatInstant } from "~/lib/date-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  type ScoreSegment,
  SegmentedScoreBar,
} from "~/ui/machinery/score-contribution";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";

import { CodeLink } from "./shared";

type Row = z.infer<typeof qualityComparison>["rows"][number];
const states = {
  pass: "Present",
  gap: "Missing",
  waived: "Exempt",
  not_applicable: "Not applicable",
};

function comparisonLabel(row: Row) {
  if (!row.computedAt) return "Not assessed";
  if (row.score === null) {
    if (row.unassessed) return "Incomplete assessment";
    return row.exempt ? "All exempt" : "No applicable checks";
  }
  const score = `${row.score}/100 · ${row.passed} of ${row.passed + row.missing}`;
  return row.unassessed ? `Partial · ${score}` : score;
}

/** One published record's checks as the shared per-check bar. */
function comparisonSegments(entity: ScoredEntity, row: Row): ScoreSegment[] {
  return dataChecksByEntity[entity].options.flatMap((key): ScoreSegment[] => {
    const state = row.checks[key];
    const defect = dataCheckKind[key] === "defect";
    if (!state || state === "not_applicable") return [];
    if (!dataCheckAssessed[key] && !(defect && state === "gap")) return [];
    return [
      {
        key,
        label: dataCheckLabel[key],
        weight: dataCheckWeight[key] || 2,
        state:
          state === "pass"
            ? "pass"
            : state === "waived"
              ? "exempt"
              : defect
                ? "defect"
                : dataCheckEssential[key]
                  ? "essential_gap"
                  : "gap",
      },
    ];
  });
}

export function QualityComparison({
  entity,
  onBack,
}: {
  entity: ScoredEntity;
  onBack: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const [openOnly, setOpenOnly] = useState(true);
  const result = useQuery(
    observability.qualityComparison.queryOptions({ entity, openOnly, offset }),
  );
  const label = entityKernelFacts[entity].singular;
  return (
    <section className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={onBack}>
          Back to scorecard
        </Button>
        <h3 className="font-medium">{label} checks</h3>
        <Button
          size="sm"
          variant={openOnly ? "secondary" : "outline"}
          aria-pressed={openOnly}
          onClick={() => {
            setOffset(0);
            setOpenOnly(!openOnly);
          }}
        >
          With open checks
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Published checks by record. Select a score or check for current evidence
        and exceptions. Diagnostics appear outside the score.
      </p>
      {result.isError ? (
        <ErrorDisplay
          title="quality comparison"
          error={result.error}
          onRetry={() => void result.refetch()}
        />
      ) : !result.data ? (
        <output>Loading checks…</output>
      ) : (
        <>
          <StaticTable<Row>
            aria-label={label + " comparison"}
            rows={result.data.rows}
            rowKey={(row) => row.shortcode}
            emptyMessage="No matching records."
            columns={[
              {
                id: "record",
                header: "Record",
                rowHeader: true,
                cell: (row) => <CodeLink code={row.shortcode} />,
              },
              {
                id: "score",
                header: "Completeness",
                cell: (row) => (
                  <div className="grid min-w-32 gap-1">
                    <WhyValue
                      entity={entity}
                      id={row.shortcode}
                      label="Completeness"
                      field="dataQuality"
                      surface="list"
                      trigger={comparisonLabel(row)}
                    />
                    <SegmentedScoreBar
                      variant="mini"
                      segments={comparisonSegments(entity, row)}
                      label={`${row.shortcode} checks`}
                    />
                  </div>
                ),
              },
              ...dataChecksByEntity[entity].options.map((key) => ({
                id: key,
                header: (
                  <span>
                    {dataCheckLabel[key]}
                    {dataCheckKind[key] === "defect"
                      ? " (defect gate)"
                      : !dataCheckAssessed[key]
                        ? " (diagnostic)"
                        : ""}
                  </span>
                ),
                cell: (row: Row) => {
                  const state = row.checks[key];
                  if (!state)
                    return (
                      <span className="text-muted-foreground">
                        Not assessed
                      </span>
                    );
                  if (state === "not_applicable")
                    return (
                      <span
                        className="text-muted-foreground"
                        title="Not applicable"
                      >
                        —
                      </span>
                    );
                  return (
                    <WhyValue
                      entity={entity}
                      id={row.shortcode}
                      field="dataQuality"
                      label={dataCheckLabel[key] + " · " + states[state]}
                      surface="list"
                      focusCheck={key}
                      trigger={
                        <span
                          className={
                            state === "pass"
                              ? "text-positive"
                              : state === "gap"
                                ? "text-warning-ink"
                                : "text-muted-foreground"
                          }
                        >
                          {states[state]}
                        </span>
                      }
                    />
                  );
                },
              })),
              {
                id: "time",
                header: "Published",
                cell: (row) =>
                  row.computedAt
                    ? formatInstant(row.computedAt, "timestampExact")
                    : "Unavailable",
              },
            ]}
          />
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="xs"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - 20))}
            >
              Previous
            </Button>
            <span className="text-xs">Page {1 + offset / 20}</span>
            <Button
              variant="outline"
              size="xs"
              disabled={!result.data.hasMore}
              onClick={() => setOffset(offset + 20)}
            >
              Next
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
