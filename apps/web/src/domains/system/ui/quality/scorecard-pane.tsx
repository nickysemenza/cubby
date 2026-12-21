import { scoredEntities, type ScoredEntity } from "@cubby/schemas/data-quality";
import { cn } from "cn";
import { createContext, useContext, useMemo, useState } from "react";

import RTable from "~/entity/table/table";
import { formatCount } from "~/lib/number-format";
import { MeterBar } from "~/ui/data-ink/meter-bar";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import {
  type ScoreSegment,
  SegmentedScoreBar,
} from "~/ui/machinery/score-contribution";
import { Button } from "~/ui/primitives/button";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { QualityComparison } from "./quality-comparison";
import {
  CodeLink,
  Count,
  entityLabels,
  MONO,
  NUM_CELL,
  NUM_HEAD,
  Pct,
  type QualityData,
} from "./shared";

type ScoreRow = QualityData["entityScorecard"][number];
type Leverage = QualityData["leverageRanking"][number];

/** The cohort's checks as the shared bar: passed, open, exempt and unassessed. */
function checkSegments(row: ScoreRow): ScoreSegment[] {
  return [
    {
      key: "pass",
      state: "pass" as const,
      label: `${formatCount(row.satisfied)} passed`,
      weight: row.satisfied,
    },
    {
      key: "gap",
      state: "gap" as const,
      label: `${formatCount(row.open)} open`,
      weight: row.open,
    },
    {
      key: "exempt",
      state: "exempt" as const,
      label: `${formatCount(row.excepted)} exempt`,
      weight: row.excepted,
    },
    {
      key: "unassessed",
      state: "unassessed" as const,
      label: formatCount(row.unassessed),
      weight: row.unassessed,
    },
  ].filter((segment) => segment.weight > 0);
}

const CompareContext = createContext<((entity: ScoredEntity) => void) | null>(
  null,
);
function CompareLink({ row }: { row: ScoreRow }) {
  const select = useContext(CompareContext);
  const kind = scoredEntities.find((entity) => entity === row.entityType);
  return kind && select ? (
    <button
      type="button"
      className="text-link hover:underline"
      onClick={() => select(kind)}
    >
      {row.label}
    </button>
  ) : (
    <span>{row.label}</span>
  );
}
const scoreHelper = createCubbyColumnHelper<ScoreRow>();

const scorecardColumns = createCubbyColumnCollection<ScoreRow>((add) => {
  add(
    scoreHelper.accessor("label", {
      id: "label",
      header: "Entity",
      size: 155,
      meta: attachCubbyColumnMeta<ScoreRow>({
        entityColumnRole: "identity",
      }),
      cell: ({ row }) => <CompareLink row={row.original} />,
    }),
  );
  add(
    scoreHelper.accessor("totalRecords", {
      id: "totalRecords",
      header: "Records",
      size: 82,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => {
        const item = row.original;
        const details = [
          `${formatCount(item.completeRecords)} complete`,
          item.unavailableRecords > 0
            ? `${formatCount(item.unavailableRecords)} unavailable`
            : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <span title={details}>
            <Count value={item.totalRecords} />
          </span>
        );
      },
    }),
  );
  add(
    scoreHelper.accessor((row) => row.completenessPct ?? -1, {
      id: "checks",
      header: "Checks",
      size: 160,
      minSize: 130,
      enableSorting: false,
      meta: attachCubbyColumnMeta<ScoreRow>({ widthKind: "progress" }),
      cell: ({ row }) => {
        const item = row.original;
        const summary = `${formatCount(item.satisfied)} passed, ${formatCount(item.open)} open, ${formatCount(item.excepted)} exempt, ${formatCount(item.unassessed)} unassessed, ${formatCount(item.notApplicable)} not applicable`;
        return (
          <div className="flex w-full min-w-0 items-center" title={summary}>
            <SegmentedScoreBar
              segments={checkSegments(item)}
              label={summary}
              className="w-full"
            />
          </div>
        );
      },
    }),
  );
  add(
    scoreHelper.accessor((row) => row.completenessPct ?? -1, {
      id: "completenessPct",
      header: "Passed",
      size: 92,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row: { original: item } }) => (
        <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
          <Pct value={item.completenessPct} />
          {item.unassessed > 0 && (
            <span className="font-sans text-2xs text-muted-foreground">
              {item.completenessPct === null ? "Unassessed" : "Partial"}
            </span>
          )}
        </span>
      ),
    }),
  );
  add(
    scoreHelper.accessor("open", {
      id: "open",
      header: "Scored gaps",
      size: 112,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row: { original: item } }) => (
        <Count value={item.open} tone="warning" />
      ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.diagnosticGaps, {
      id: "diagnosticGaps",
      header: "Diagnostics",
      size: 96,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) =>
        row.original.blockers.diagnosticGaps === undefined ? (
          "—"
        ) : (
          <Count value={row.original.blockers.diagnosticGaps} tone="warning" />
        ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.researchGaps, {
      id: "researchGaps",
      header: "Research",
      size: 76,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => <Count value={row.original.blockers.researchGaps} />,
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.needsYou, {
      id: "needsYou",
      header: "Questions",
      size: 84,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => (
        <Count value={row.original.blockers.needsYou} tone="warning" />
      ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.waitingEvidence, {
      id: "waitingEvidence",
      header: "Waiting",
      size: 76,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => (
        <Count value={row.original.blockers.waitingEvidence} />
      ),
    }),
  );
  add(
    scoreHelper.accessor((row) => row.blockers.terminalExempt, {
      id: "terminalExempt",
      header: "Exempt",
      size: 74,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<ScoreRow>({ numeric: true }),
      cell: ({ row }) => <Count value={row.original.blockers.terminalExempt} />,
    }),
  );
});

const scorecardSearch = {
  text: (row: ScoreRow) => `${row.label} ${row.entityType}`,
  placeholder: "Filter entities…",
};

function Scorecard({ rows }: { rows: readonly ScoreRow[] }) {
  const [openOnly, setOpenOnly] = useState(false);
  const [selected, select] = useState<ScoredEntity>();
  const filtered = useMemo(
    () =>
      openOnly
        ? rows.filter(
            (row) => row.open > 0 || (row.blockers.diagnosticGaps ?? 0) > 0,
          )
        : rows,
    [rows, openOnly],
  );
  const table = useLocalTable({
    rows: filtered,
    columns: scorecardColumns,
    getRowId: (row) => row.entityType,
    initialSorting: [{ id: "open", desc: true }],
    search: scorecardSearch,
  });

  return (
    <Stack gap="sm">
      {selected && (
        <QualityComparison
          entity={selected}
          key={selected}
          onBack={() => select(undefined)}
        />
      )}
      <CompareContext value={select}>
        <div hidden={!!selected}>
          <RTable
            table={table}
            embedded
            ariaLabel="Entity scorecard"
            withoutImages="Scorecard rows summarize entity types, not household records."
            additionalToolbarContent={
              <Button
                type="button"
                size="sm"
                variant={openOnly ? "secondary" : "outline"}
                aria-pressed={openOnly}
                onClick={() => setOpenOnly((prev) => !prev)}
              >
                With open checks
              </Button>
            }
          />
        </div>
      </CompareContext>
    </Stack>
  );
}

/** KPI strip summarizing current open and satisfied quality checks. */
function BurnDownStrip({ scorecard }: { scorecard: readonly ScoreRow[] }) {
  const totals = useMemo(
    () =>
      scorecard.reduce(
        (acc, row) => ({
          open: acc.open + row.open,
          satisfied: acc.satisfied + row.satisfied,
          excepted: acc.excepted + row.excepted,
          needsYou: acc.needsYou + row.blockers.needsYou,
        }),
        { open: 0, satisfied: 0, excepted: 0, needsYou: 0 },
      ),
    [scorecard],
  );

  return (
    <KeyNumbers
      layout="strip"
      label="Quality overview"
      items={[
        {
          id: "open",
          label: "Open checks",
          value: formatCount(totals.open),
          tone: totals.open > 0 ? "warning" : "positive",
          context: "Current snapshot",
        },
        {
          id: "satisfied",
          label: "Satisfied",
          value: formatCount(totals.satisfied),
          tone: "positive",
        },
        {
          id: "needs-you",
          label: "Needs you",
          value: formatCount(totals.needsYou),
          tone: totals.needsYou > 0 ? "warning" : undefined,
          context: "Open questions",
        },
        {
          id: "excepted",
          label: "Exempt",
          value: formatCount(totals.excepted),
        },
      ]}
    />
  );
}

type GroupedLeverage = {
  shortcode: string;
  label: string;
  entityType: string;
  gapKinds: string[];
  affectedCount: number;
  impactSummaries: string[];
};

function humanizeGapKind(kind: string): string {
  const words = kind.replaceAll("_", " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : kind;
}

function groupLeverageRows(rows: readonly Leverage[]): GroupedLeverage[] {
  const byCode = new Map<string, GroupedLeverage>();
  for (const row of rows) {
    const existing = byCode.get(row.shortcode);
    if (!existing) {
      byCode.set(row.shortcode, {
        shortcode: row.shortcode,
        label: row.label,
        entityType: row.entityType,
        gapKinds: [row.gapKind],
        affectedCount: row.affectedCount,
        impactSummaries: row.impactSummary ? [row.impactSummary] : [],
      });
      continue;
    }
    if (!existing.gapKinds.includes(row.gapKind)) {
      existing.gapKinds.push(row.gapKind);
    }
    if (row.affectedCount > existing.affectedCount) {
      existing.affectedCount = row.affectedCount;
    }
    if (
      row.impactSummary &&
      !existing.impactSummaries.includes(row.impactSummary)
    ) {
      existing.impactSummaries.push(row.impactSummary);
    }
  }
  return [...byCode.values()]
    .toSorted(
      (a, b) =>
        b.affectedCount - a.affectedCount ||
        b.gapKinds.length - a.gapKinds.length ||
        a.label.localeCompare(b.label),
    )
    .slice(0, 15);
}

function LeverageRanking({
  rows,
  labelFor,
}: {
  rows: readonly Leverage[];
  labelFor: (entityType: string) => string;
}) {
  const ranked = useMemo(() => groupLeverageRows(rows), [rows]);
  const peak = ranked[0]?.affectedCount ?? 0;
  const minAffected = ranked.at(-1)?.affectedCount ?? 0;
  const showMeter = !(ranked.length > 1 && minAffected === peak);
  return (
    <Section
      headingAs="h3"
      compact
      title="Fix once, show impact"
      count={ranked.length}
      caption="Shared-cause gaps ranked by the records one fix would clear."
      empty={ranked.length === 0}
    >
      <StaticTable
        rows={ranked}
        rowKey={(row) => row.shortcode}
        emptyMessage="No shared-cause gaps."
        columns={[
          {
            id: "rank",
            header: "#",
            headClassName: NUM_HEAD,
            cellClassName: `${NUM_CELL} w-6 text-muted-foreground`,
            cell: (_, index) => index + 1,
          },
          {
            id: "record",
            header: "Record",
            rowHeader: true,
            cell: (row) => <CodeLink code={row.shortcode} name={row.label} />,
          },
          {
            id: "entity",
            header: "Entity",
            cellClassName: "whitespace-nowrap text-muted-foreground",
            cell: (row) => labelFor(row.entityType),
          },
          {
            id: "gap",
            header: "Gap",
            cellClassName: "text-xs whitespace-nowrap",
            cell: (row) => (
              <span title={row.gapKinds.join(", ")}>
                {row.gapKinds.map(humanizeGapKind).join(" · ")}
              </span>
            ),
          },
          {
            id: "affected",
            header: "Affected",
            headClassName: NUM_HEAD,
            cell: (row) => (
              <span className="flex items-center justify-end gap-2">
                {showMeter ? (
                  <MeterBar value={row.affectedCount} max={peak} />
                ) : null}
                <span className={cn(MONO, "w-10 text-right")}>
                  {formatCount(row.affectedCount)}
                </span>
              </span>
            ),
          },
          {
            id: "impact",
            header: "Impact",
            cellClassName: "text-muted-foreground",
            cell: (row) => row.impactSummaries.join(" · "),
          },
        ]}
      />
    </Section>
  );
}

/** Every scored entity's checks and the highest-leverage fixes. */
export function ScorecardPane({ data }: { data: QualityData }) {
  return (
    <Stack gap="lg">
      <BurnDownStrip scorecard={data.entityScorecard} />
      <Section
        headingAs="h2"
        title="Entity scorecard"
        count={data.entityScorecard.length}
      >
        <Scorecard rows={data.entityScorecard} />
      </Section>
      <LeverageRanking
        rows={data.leverageRanking}
        labelFor={entityLabels(data)}
      />
    </Stack>
  );
}
